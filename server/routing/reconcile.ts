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
import type { ProcessStore } from "./processes.ts";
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
/** The stop reason of a turn whose engine died while the machine slept
 * (P2-14). */
export const CUT_BY_SLEEP = "engine gone after a sleep";
const CUT_LABELS: readonly string[] = [CUT_BY_RESTART, CUT_BY_SLEEP];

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
export function interruptRun(deps: { runs: Pick<RunStore, "atomic" | "transition">; outbox: Pick<Outbox, "enqueue"> }, run: Run, reason: InterruptReason, why: string): Run {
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
    const decided = decideCutRun(deps, run, reasonFor(run), CUT_BY_RESTART);
    report[decided.rerun ? "rerun" : "interrupted"].push(decided.run);
  }
  return report;
}

/** A running run whose turn was cut (by a restart, or by its engine dying
 * across a sleep, P2-14), decided once by Q63's rule: a delegation whose
 * cut turn made no tool call (counted, not unsure) and never ran again is
 * handed back once through a `run_resume` timer due now; any other is
 * interrupted with `reason` and its requester woken. `label` is the cut
 * segment's stop reason. */
export function decideCutRun(deps: ReconcileDeps, run: Run, reason: InterruptReason, label: string): { rerun: boolean; run: Run } {
  const segments = deps.runs.segments.list(run.id);
  const open = segments.find((segment) => segment.status === "running") ?? null;
  // A rerun handed back but not started before another cut: its cut turn
  // is the last one, already ended by the earlier pass.
  const last = segments.at(-1) ?? null;
  const cut = open ?? (last?.status === "interrupted" && CUT_LABELS.includes(last.stopReason ?? "") ? last : null);
  const quiet = cut !== null && cut.toolCalls === 0 && !cut.toolCallsUnsure;
  const reruns = segments.filter((segment) => segment.reason === "rerun_after_restart").length;
  if (run.kind === "delegation" && run.requester && run.threadId && quiet && reruns === 0) {
    deps.runs.atomic(() => {
      if (open) deps.runs.segments.end(run.id, "interrupted", label);
      const payload: RerunPayload = { rerun: true };
      deps.timers.schedule("run_resume", run.id, deps.now(), payload);
    });
    return { rerun: true, run: deps.runs.get(run.id)! };
  }
  return { rerun: false, run: interruptRun(deps, run, reason, label === CUT_BY_RESTART ? "restart" : label) };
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

/** After a sleep (P2-14): each running run of this boot whose recorded
 * engine processes are all gone had its turn cut while the machine slept.
 * Its processes are marked ended and the run is decided once by the
 * cut-turn rule (decideCutRun): rerun once if the turn made no tool call,
 * else interrupted (`crash`) with its requester woken. A run with no
 * recorded process, or one that may still be there, is left to its turn, and
 * so is one whose turn ended while the system was asked. */
export async function reconcileAfterWake(deps: ReconcileDeps & { bootId: string; processes: Pick<ProcessStore, "liveForRun" | "goneOf" | "exited"> }): Promise<{ rerun: Run[]; interrupted: Run[] }> {
  const decided: { rerun: Run[]; interrupted: Run[] } = { rerun: [], interrupted: [] };
  const liveRows = (runId: string) => deps.processes.liveForRun(runId).filter((row) => row.bootId === deps.bootId);
  const running = deps.runs.list({ status: "running" }).filter((run) => run.bootId === deps.bootId)
    .map((run) => ({ id: run.id, rows: liveRows(run.id) })).filter(({ rows }) => rows.length);
  const gone = await deps.processes.goneOf(running.flatMap(({ rows }) => rows));
  // Stopped meanwhile: the next start decides.
  if (!deps.db.isOpen) return decided;
  for (const { id, rows: before } of running) {
    const run = deps.runs.get(id);
    if (run?.status !== "running") continue;
    // One started meanwhile was not asked about, so it counts as there.
    const rows = liveRows(id);
    if ([...before, ...rows].some((row) => !gone.has(row.id))) continue;
    for (const row of rows) deps.processes.exited(row.id, null);
    const outcome = decideCutRun(deps, run, "crash", CUT_BY_SLEEP);
    decided[outcome.rerun ? "rerun" : "interrupted"].push(outcome.run);
  }
  return decided;
}
