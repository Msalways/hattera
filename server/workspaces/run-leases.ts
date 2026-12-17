// Runs and the workspace writer lease (P2-18): the part of the lease that
// moves run statuses. workspaces.ts keeps the record and the lease; this
// module parks, pauses and hands on runs. Still no git here.
//
// - `begin`: a writer run takes its workspace's lease before its engine
//   starts. When another writer holds it, the run waits as
//   `waiting(lease)`, which holds no capacity slot (runningSessions counts
//   only running runs, P1-22).
// - A run's move to a final status releases its lease in the same
//   transaction (`runEnded`, wired as the run store's `ended` hook). The
//   next waiter gets the lease, and `granted` is told once the change has
//   committed.
// - The owner taking the lease pauses the holder: at once when it is between
//   turns, else after its current turn (`afterTurn`, which the turn loop
//   calls when a turn ends). The owner releasing it hands it back to the
//   paused run first.
// - Expiry: `expireDue` releases run leases past their expiry. DURABLE
//   EXPIRY TIMER SEAM (P2-10, lane R, in progress): nothing arms a timer for
//   it yet. When P2-10's timer service lands, register a `lease_expiry`
//   timer kind that fires at `nextExpiry()` and calls `expireDue`, then
//   re-arms. Until then an expired lease is still reclaimed when its run
//   ends, at boot (`reconcile`), and whenever anyone asks for the lease.
import type { DatabaseSync } from "node:sqlite";

import type { Run, RunStore } from "../routing/runs.ts";
import { inTransaction } from "../routing/transaction.ts";
import { WorkspaceError, type LeaseHolder, type LeaseOutcome, type WorkspaceStore } from "./workspaces.ts";

export interface RunLeasesDeps {
  db: DatabaseSync;
  runs: Pick<RunStore, "get" | "transition">;
  workspaces: WorkspaceStore;
  /** A run now holds its workspace's lease and may start or go on (it
   * waited for the lease, or the owner paused it). Called after the change
   * has committed, and only while the run still holds the lease. The
   * caller moves it to running and dispatches its turn. */
  granted(runId: string): void;
  /** Told after commit when a run starts or stops holding a workspace's
   * lease (the git kind writes the run's start and end refs, P2-19). */
  observer?: LeaseObserver;
}

export interface LeaseObserver {
  taken(workspaceId: string, runId: string): void;
  released(workspaceId: string, runId: string): void;
}

export type BeginResult =
  | { granted: true }
  | { granted: false; heldBy: LeaseHolder; position: number };

/** What a run does after a turn: go on, or stop because it no longer holds
 * the lease (the owner paused it, or it waits again after an expiry). */
export type AfterTurn = "go_on" | "paused" | "waiting";

export interface RunLeases {
  /** Before a writer run's engine starts. The run must be queued and name
   * its workspace (`NewRun.workspaceId`). */
  begin(runId: string): BeginResult;
  /** The run store's `ended` hook: frees the ended run's lease or its place
   * in line, inside the run's final transition. */
  runEnded(run: Run): void;
  /** The turn loop calls this when a run's turn ends, before the next. */
  afterTurn(runId: string): AfterTurn;
  /** The owner takes the lease. `paused` is the run that held it;
   * `afterTurn` is true when that run is mid-turn and stops at its end. */
  ownerTake(workspaceId: string, reason?: string): { paused: string | null; afterTurn: boolean };
  /** The owner hands the lease back: to the run they paused, else the
   * oldest waiter. */
  ownerRelease(workspaceId: string, reason?: string): { handedTo: string | null };
  /** Releases run leases past their expiry (the P2-10 timer seam above). */
  expireDue(): { workspaceId: string; expiredRunId: string; handedTo: string | null }[];
  /** When the next run lease runs out, or null. */
  nextExpiry(): number | null;
}

const PAUSED_BY_OWNER = "the owner took the workspace lease";

export function createRunLeases(deps: RunLeasesDeps): RunLeases {
  const { db, runs, workspaces } = deps;

  /** Tells the caller about a run that now holds the lease, once the
   * current transaction has committed (a microtask runs after the
   * synchronous transaction ends), and only if it still holds it then. */
  function handOn(workspaceId: string, outcome: LeaseOutcome): string | null {
    const runId = outcome.start;
    if (runId === null) return null;
    queueMicrotask(() => {
      if (workspaces.lease(workspaceId)?.holder === `run:${runId}`) deps.granted(runId);
    });
    return runId;
  }

  const holderRun = (workspaceId: string): string | null => {
    const holder = workspaces.lease(workspaceId)?.holder;
    return holder?.startsWith("run:") ? holder.slice("run:".length) : null;
  };

  /** Runs `work` and tells the observer, after commit, which run stopped
   * and which started holding the workspace's lease. */
  function watched<T>(workspaceId: string, work: () => T): T {
    const before = holderRun(workspaceId);
    const result = work();
    const after = holderRun(workspaceId);
    const observer = deps.observer;
    if (observer && before !== after) {
      queueMicrotask(() => {
        const now = holderRun(workspaceId);
        if (before !== null && now !== before) observer.released(workspaceId, before);
        if (after !== null && now === after) observer.taken(workspaceId, after);
      });
    }
    return result;
  }

  function mustRun(runId: string): Run {
    const run = runs.get(runId);
    if (!run) throw new WorkspaceError(404, `there is no run ${runId}`);
    return run;
  }

  /** A role whose definition says it does not write takes no lease (a
   * reviewer gets a read-only checkout instead, P2-20). */
  function checkWriter(run: Run): void {
    if (run.roleId === null || run.roleVersion === null) return;
    const found = db.prepare("SELECT writer_class FROM role_definitions WHERE role_id = ? AND version = ?").get(run.roleId, run.roleVersion) as
      { writer_class: string } | undefined;
    if (found && found.writer_class !== "writer") {
      throw new WorkspaceError(409, `run ${run.id} is a ${found.writer_class}-class run of role ${run.roleId}; only writer runs take a workspace lease`);
    }
  }

  /** Pause a live run now, where its status allows it. */
  function pauseNow(run: Run): boolean {
    if (run.status !== "queued" && run.status !== "waiting") return false;
    runs.transition(run.id, "paused_by_human", { reason: PAUSED_BY_OWNER });
    return true;
  }

  return {
    begin(runId) {
      return inTransaction(db, (): BeginResult => {
        const run = mustRun(runId);
        if (run.workspaceId === null) throw new WorkspaceError(400, `run ${runId} names no workspace`);
        if (run.status !== "queued") throw new WorkspaceError(409, `run ${runId} is ${run.status}; a run takes its lease before its engine starts`);
        checkWriter(run);
        const taken = watched(run.workspaceId, () => workspaces.takeForRun(run.workspaceId!, runId));
        if (taken.granted) return { granted: true };
        runs.transition(runId, "waiting", { waitKind: "lease", reason: `workspace ${run.workspaceId} is held by ${taken.heldBy}; place ${taken.position} in line` });
        return { granted: false, heldBy: taken.heldBy, position: taken.position };
      });
    },
    runEnded(run) {
      if (run.workspaceId === null) return;
      const workspaceId = run.workspaceId;
      watched(workspaceId, () => handOn(workspaceId, workspaces.release(workspaceId, run.id, `its run ended (${run.status})`)));
    },
    afterTurn(runId) {
      return inTransaction(db, (): AfterTurn => {
        const run = mustRun(runId);
        if (run.workspaceId === null || run.status !== "running") return "go_on";
        const lease = workspaces.lease(run.workspaceId);
        if (lease?.holder === `run:${runId}`) return "go_on";
        if (lease?.holder === "owner" && lease.pausedRunId === runId) {
          runs.transition(runId, "paused_by_human", { reason: PAUSED_BY_OWNER });
          return "paused";
        }
        // Its lease expired during the turn: it asks again, and waits in
        // line when someone else has it now.
        const taken = watched(run.workspaceId, () => workspaces.takeForRun(run.workspaceId!, runId));
        if (taken.granted) return "go_on";
        runs.transition(runId, "waiting", { waitKind: "lease", reason: `its lease expired; workspace ${run.workspaceId} is held by ${taken.heldBy}` });
        return "waiting";
      });
    },
    ownerTake(workspaceId, reason) {
      return inTransaction(db, () => {
        const outcome = watched(workspaceId, () => workspaces.ownerTake(workspaceId, reason));
        if (outcome.pause === null) return { paused: null, afterTurn: false };
        const run = mustRun(outcome.pause);
        return { paused: run.id, afterTurn: !pauseNow(run) && run.status === "running" };
      });
    },
    ownerRelease(workspaceId, reason) {
      return inTransaction(db, () => {
        const outcome = watched(workspaceId, () => workspaces.ownerRelease(workspaceId, reason));
        if (outcome.start === null) return { handedTo: null };
        // A run whose turn has not ended yet was never paused: it just goes
        // on holding the lease.
        if (mustRun(outcome.start).status === "running") return { handedTo: outcome.start };
        return { handedTo: handOn(workspaceId, outcome) };
      });
    },
    expireDue() {
      return inTransaction(db, () => workspaces.expireDue().map(({ workspaceId, expiredRunId, outcome }) => {
        // The expiry already happened inside the store: the observer hears
        // it as a release by this run, then of whoever holds the lease now.
        if (deps.observer) {
          const observer = deps.observer;
          queueMicrotask(() => {
            const now = holderRun(workspaceId);
            if (now !== expiredRunId) observer.released(workspaceId, expiredRunId);
            if (now !== null) observer.taken(workspaceId, now);
          });
        }
        // A run that is between turns asks again and waits in line; a run
        // mid-turn finds out in afterTurn.
        const expired = runs.get(expiredRunId);
        if (expired?.status === "queued") {
          const taken = workspaces.takeForRun(workspaceId, expiredRunId);
          if (!taken.granted) runs.transition(expiredRunId, "waiting", { waitKind: "lease", reason: `its lease expired; workspace ${workspaceId} is held by ${taken.heldBy}` });
        }
        return { workspaceId, expiredRunId, handedTo: handOn(workspaceId, outcome) };
      }));
    },
    nextExpiry: () => workspaces.nextExpiry(),
  };
}
