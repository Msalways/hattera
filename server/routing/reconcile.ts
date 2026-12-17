// The boot reconciler (P2-11, run-lifecycle summary 6, Q4 and Q63). It
// replaces "mark every unfinished run interrupted": after the orphan sweep
// and before any timer fires, each run an earlier boot left unfinished is
// decided once.
//
// - running, its cut turn made no tool call (counted, and not marked unsure),
//   not rerun before, and a delegation with a requester: rerun once. The cut
//   segment ends `interrupted`; a `run_resume` timer due now (payload
//   `rerun`) hands the worker's turn back, and that turn opens a segment with
//   reason `rerun_after_restart` before it is dispatched. Q63's default,
//   narrowed to "no tool call at all" until step 5's risk join exists.
// - any other running run: `interrupted`, reason `crash`, or `upgrade` when
//   its boot ended cleanly; its requester is woken through the outbox, once,
//   with the run's result or last message (the runtime reads the latter).
// - waiting: stays waiting while a resume timer is pending (P2-10), else
//   interrupted as above.
// - queued delegations stay queued: those in the capacity queue start when a
//   slot frees (P2-12); the runtime ends the ones whose handoff did not
//   survive and which wait in no queue (endOrphanQueued).
//   Other queued runs are interrupted.
import type { DatabaseSync } from "node:sqlite";

import type { Outbox } from "./outbox.ts";
import type { InterruptReason, Run, RunStore } from "./runs.ts";
import type { TimerService } from "./timers.ts";

export interface ReconcileReport {
  /** Cut turns without a tool call, handed back once. */
  rerun: Run[];
  interrupted: Run[];
  /** Waiting runs a timer resumes, and queued delegations. */
  kept: Run[];
}

/** What a `run_resume` timer for a rerun carries. */
export interface RerunPayload {
  rerun: true;
}

export const isRerun = (payload: unknown): payload is RerunPayload =>
  typeof payload === "object" && payload !== null && (payload as { rerun?: unknown }).rerun === true;

/** The stop reason of a turn a restart cut. */
export const CUT_BY_RESTART = "cut by restart";

/** What a `wake_requester` row says about an interrupted run. */
export interface InterruptedWake {
  kind: "interrupted";
  runId: string;
  threadId: string | null;
  reason: InterruptReason;
}

export interface ReconcileDeps {
  db: DatabaseSync;
  runs: RunStore;
  timers: TimerService;
  outbox: Outbox;
  now: () => number;
}

/** The outbox key of the one wake a run's end gets. */
export const wakeKey = (runId: string) => `wake:${runId}`;

/** Interrupts a run and, when someone asked for it, writes its wake in the
 * same transaction. */
export function interruptRun(deps: Pick<ReconcileDeps, "runs" | "outbox">, run: Run, reason: InterruptReason, why: string): Run {
  return deps.runs.atomic(() => {
    const interrupted = deps.runs.transition(run.id, "interrupted", { reason: why, interruptReason: reason });
    if (run.requester) {
      const wake: InterruptedWake = { kind: "interrupted", runId: run.id, threadId: run.threadId, reason };
      deps.outbox.enqueue({ key: wakeKey(run.id), kind: "wake_requester", target: run.requester.botId, payload: wake });
    }
    return interrupted;
  });
}

export function reconcile(deps: ReconcileDeps): ReconcileReport {
  const report: ReconcileReport = { rerun: [], interrupted: [], kept: [] };
  const cleanBoots = new Map<string, boolean>();
  const reasonFor = (run: Run): InterruptReason => {
    if (!cleanBoots.has(run.bootId)) {
      const row = deps.db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(run.bootId) as { clean_exit: number } | undefined;
      cleanBoots.set(run.bootId, Number(row?.clean_exit ?? 0) === 1);
    }
    return cleanBoots.get(run.bootId) ? "upgrade" : "crash";
  };
  const interrupt = (run: Run) => report.interrupted.push(interruptRun(deps, run, reasonFor(run), "restart"));

  for (const run of deps.runs.leftByEarlierBoots()) {
    if (run.status === "waiting") {
      if (deps.timers.pending({ kind: "run_resume", ref: run.id }).length) report.kept.push(run);
      else interrupt(run);
      continue;
    }
    if (run.status === "queued") {
      if (run.kind === "delegation") report.kept.push(run);
      else interrupt(run);
      continue;
    }
    // running: what did its cut turn do?
    const segments = deps.runs.segments.list(run.id);
    const open = segments.find((segment) => segment.status === "running") ?? null;
    // A rerun handed back but not started before another restart: its cut
    // turn is the last one, already ended by the earlier pass.
    const last = segments.at(-1) ?? null;
    const cut = open ?? (last?.status === "interrupted" && last.stopReason === CUT_BY_RESTART ? last : null);
    const quiet = cut !== null && cut.toolCalls === 0 && !cut.toolCallsUnsure;
    const reruns = segments.filter((segment) => segment.reason === "rerun_after_restart").length;
    if (run.kind === "delegation" && run.requester && run.threadId && quiet && reruns === 0) {
      deps.runs.atomic(() => {
        if (open) deps.runs.segments.end(run.id, "interrupted", CUT_BY_RESTART);
        const payload: RerunPayload = { rerun: true };
        deps.timers.schedule("run_resume", run.id, deps.now(), payload);
      });
      report.rerun.push(deps.runs.get(run.id)!);
      continue;
    }
    interrupt(run);
  }
  return report;
}

/** Queued delegations an earlier boot left whose handoff did not survive the
 * restart (the runtime knows the handoff queue) and which are not in the
 * capacity queue: they cannot start, so they end interrupted and their
 * requester hears it. */
export function endOrphanQueued(deps: Pick<ReconcileDeps, "db" | "runs" | "outbox">, kept: readonly Run[], hasHandoff: (run: Run) => boolean): Run[] {
  const ended: Run[] = [];
  for (const run of kept) {
    const now = deps.runs.get(run.id);
    if (now?.status !== "queued" || hasHandoff(now)) continue;
    // A run waiting in the capacity queue (P2-12) has no handoff yet.
    if (deps.db.prepare("SELECT 1 FROM run_queue WHERE entry_kind = 'run' AND ref = ?").get(now.id)) continue;
    const row = deps.db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(now.bootId) as { clean_exit: number } | undefined;
    ended.push(interruptRun(deps, now, Number(row?.clean_exit ?? 0) === 1 ? "upgrade" : "crash", "its handoff did not survive the restart"));
  }
  return ended;
}
