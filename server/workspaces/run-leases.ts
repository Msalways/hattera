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
// - Expiry: `expireDue` releases run leases past their expiry. One durable
//   `lease_expiry` timer (P2-10) is kept at `nextExpiry()`: every change
//   here moves it, in the same transaction, and its handler (`expire`)
//   releases what is due and sets it again. A run still running is never
//   expired (its lease is renewed): expiry is for holders that stopped
//   without ending (waiting, paused, lost). An expired lease is also
//   reclaimed when its run ends, at boot (`reconcile`), and whenever anyone
//   asks for the lease.
import type { DatabaseSync } from "node:sqlite";

import type { Run, RunStore } from "../routing/runs.ts";
import type { TimerService } from "../routing/timers.ts";
import { inTransaction } from "../routing/transaction.ts";
import { WorkspaceError, type LeaseHolder, type LeaseOutcome, type MergeTakeResult, type WorkspaceStore } from "./workspaces.ts";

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
  /** The durable timer service (P2-10): the `lease_expiry` timer is kept at
   * the next expiry. Without it nothing expires a lease on time. */
  timers?: Pick<TimerService, "schedule" | "cancel">;
}

/** The ref of the one `lease_expiry` timer. */
export const LEASE_EXPIRY_REF = "workspace-leases";

export interface LeaseObserver {
  taken(workspaceId: string, runId: string): void;
  released(workspaceId: string, runId: string): void;
  /** Who writes there may have changed: a run, the owner or a merge took or
   * let go of the lease, or a run's turn began or ended. */
  changed(workspaceId: string): void;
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
  /** The run store's `turned` hook: a turn of the run began or ended, whether
   * or not it holds the lease. */
  turned(run: Run): void;
  /** The turn loop calls this when a run's turn ends, before the next. */
  afterTurn(runId: string): AfterTurn;
  /** The owner takes the lease. `paused` is the run that held it;
   * `afterTurn` is true when that run is mid-turn and stops at its end. */
  ownerTake(workspaceId: string, reason?: string): { paused: string | null; afterTurn: boolean };
  /** The owner hands the lease back: to the run they paused, else the
   * oldest waiter. */
  ownerRelease(workspaceId: string, reason?: string): { handedTo: string | null };
  /** Releases run leases past their expiry; the `lease_expiry` timer's
   * handler, which then sets the timer at the next expiry. */
  expireDue(): { workspaceId: string; expiredRunId: string; handedTo: string | null }[];
  /** Sets the `lease_expiry` timer at the next expiry, or cancels it when no
   * run lease can expire. Every change here calls it; the spine calls it
   * once at start. */
  armExpiry(): void;
  /** When the next run lease runs out, or null. */
  nextExpiry(): number | null;
  /** Hattera's merge job takes the integration workspace's lease, the
   * merge lock (C8). A waiting run handed the free lease instead is
   * started, as on any release. */
  mergeTake(workspaceId: string, jobId: string, reason?: string): MergeTakeResult;
  /** The merge job hands the lease on: to the oldest waiting run, which
   * starts. */
  mergeRelease(workspaceId: string, jobId: string, reason: string, event?: "released" | "reclaimed"): { handedTo: string | null };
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

  function armExpiry(): void {
    if (!deps.timers) return;
    const next = workspaces.nextExpiry();
    if (next === null) deps.timers.cancel("lease_expiry", LEASE_EXPIRY_REF);
    else deps.timers.schedule("lease_expiry", LEASE_EXPIRY_REF, next);
  }

  /** `work` in one transaction with the expiry timer set after it. */
  function armed<T>(work: () => T): T {
    return inTransaction(db, () => {
      const result = work();
      armExpiry();
      return result;
    });
  }

  const holderRun = (workspaceId: string): string | null => {
    const holder = workspaces.lease(workspaceId)?.holder;
    return holder?.startsWith("run:") ? holder.slice("run:".length) : null;
  };

  /** Told after the marks of the same change, so these are written first. */
  const writerChanged = (workspaceId: string) => queueMicrotask(() => deps.observer?.changed(workspaceId));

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
    writerChanged(workspaceId);
    return result;
  }

  function mustRun(runId: string): Run {
    const run = runs.get(runId);
    if (!run) throw new WorkspaceError(404, `there is no run ${runId}`);
    return run;
  }

  /** A role whose definition says it does not write takes no lease (a
   * reviewer gets a throwaway review checkout instead, P2-20, A4). */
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
      return armed((): BeginResult => {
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
      armed(() => watched(workspaceId, () => handOn(workspaceId, workspaces.release(workspaceId, run.id, `its run ended (${run.status})`))));
    },
    turned(run) {
      if (run.workspaceId === null) return;
      workspaces.noteWriters(run.workspaceId);
      writerChanged(run.workspaceId);
    },
    afterTurn(runId) {
      return armed((): AfterTurn => {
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
      return armed(() => {
        const outcome = watched(workspaceId, () => workspaces.ownerTake(workspaceId, reason));
        if (outcome.pause === null) return { paused: null, afterTurn: false };
        const run = mustRun(outcome.pause);
        return { paused: run.id, afterTurn: !pauseNow(run) && run.status === "running" };
      });
    },
    ownerRelease(workspaceId, reason) {
      return armed(() => {
        const outcome = watched(workspaceId, () => workspaces.ownerRelease(workspaceId, reason));
        if (outcome.start === null) return { handedTo: null };
        // A run whose turn has not ended yet was never paused: it just goes
        // on holding the lease.
        if (mustRun(outcome.start).status === "running") return { handedTo: outcome.start };
        return { handedTo: handOn(workspaceId, outcome) };
      });
    },
    expireDue() {
      return armed(() => {
        // A run whose turn is still going is not lost: its lease is renewed,
        // never handed to a waiter under a writing engine. Expiry frees the
        // leases of runs that stopped without ending.
        for (const due of workspaces.dueLeases()) {
          if (runs.get(due.runId)?.status === "running") workspaces.renew(due.workspaceId, due.runId);
        }
        return workspaces.expireDue().map(({ workspaceId, expiredRunId, outcome }) => {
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
        writerChanged(workspaceId);
        // A run that is between turns asks again and waits in line.
        const expired = runs.get(expiredRunId);
        if (expired?.status === "queued") {
          const taken = workspaces.takeForRun(workspaceId, expiredRunId);
          if (!taken.granted) runs.transition(expiredRunId, "waiting", { waitKind: "lease", reason: `its lease expired; workspace ${workspaceId} is held by ${taken.heldBy}` });
        }
        return { workspaceId, expiredRunId, handedTo: handOn(workspaceId, outcome) };
      });
      });
    },
    mergeTake(workspaceId, jobId, reason) {
      return armed(() => {
        const taken = watched(workspaceId, () => workspaces.mergeTake(workspaceId, jobId, reason));
        if (!taken.granted) handOn(workspaceId, taken.outcome);
        return taken;
      });
    },
    mergeRelease(workspaceId, jobId, reason, event) {
      return armed(() => ({ handedTo: handOn(workspaceId, watched(workspaceId, () => workspaces.mergeRelease(workspaceId, jobId, reason, event))) }));
    },
    nextExpiry: () => workspaces.nextExpiry(),
    armExpiry: () => inTransaction(db, armExpiry),
  };
}
