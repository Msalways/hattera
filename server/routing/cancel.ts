// The cancel cascade (P2-13, owner default for Q58: cascade, with detach as
// the exception). Stopping a lead's request, or cancelling a run, stops the
// delegated work under it, so a stopped feature stops spending quota and
// writing files.
//
// - `cancelRun(run)`: the run itself is cancelled, then its tree is walked by
//   `parent_run_id`.
// - `cancelRequestedFrom(requester)`: the owner stopped a conversation. The
//   runs its lead asked for from there are the request's children; each is
//   treated by its own `on_parent_cancel`, then its tree is walked.
// - `cancelUnstartedOf(bot)`: the bot that asked was archived by Undo. Only
//   what never ran is cancelled.
// - Per child: `cancel` (the default) is cancelled with reason
//   `parent_cancelled` and its children are walked in turn; `detach` keeps
//   running and its tree becomes its own for reporting; `finish` keeps the
//   turn it is in (a run in no turn stops now), and its run ends with that
//   turn: no recovery starts another (delegate.ts settle).
// - Cancelling a run moves it to `cancelled`, which in the same transaction
//   takes it out of the capacity queue (P2-12) and cancels its resume timer
//   (P2-10); its other pending timers are cancelled here. After commit its
//   processes get SIGTERM, then SIGKILL (P2-09), and the runtime stops its
//   live session and any handoff not yet started (`stopLive`). Leases are
//   released by P2-18's terminal-status rule.
// - The requester is told once, through the outbox (P2-11), what was
//   stopped. A run that already ended is left alone: cancelling it again is
//   a no-op, but the work still going under it is reached (a review chain,
//   0082: its reviews are its children, its reworks follow it in its root).
// - A review chain's run cancelled on its own ends its chain unreviewed or
//   blocked, and the chain's end wakes the lead (review-chain.ts); the
//   cancel's own notice leaves it out (`reportedByChain`), so the lead is
//   woken once. Reached through a stopped request, it is in the notice, and
//   the chain's end is posted without waking.
//
// Only spine runs (delegate, room asks) are reached; v1 delegation tools
// keep today's rule until they are retired (Q32).
import type { Outbox } from "./outbox.ts";
import type { ProcessStore } from "./processes.ts";
import type { Run, RunStore } from "./runs.ts";
import type { TimerService } from "./timers.ts";

/** The reason a run cancelled through its parent carries. */
export const PARENT_CANCELLED = "parent_cancelled";

export interface CancelDeps {
  runs: RunStore;
  outbox: Outbox;
  timers: Pick<TimerService, "pending" | "cancel">;
  processes: Pick<ProcessStore, "stopRun">;
  /** The runtime stops what is live of a cancelled run outside hattera.db:
   * its engine turn and a handoff not yet started. Called after commit. */
  stopLive?(run: Run): void;
  /** SIGTERM to SIGKILL grace for a cancelled run's processes. */
  graceMs?: number;
  /** A review chain reports this run's end itself (review-chain.ts). */
  reportedByChain?(run: Run): boolean;
}

export interface CancelReport {
  /** Runs moved to `cancelled`, in the order they were reached. */
  cancelled: Run[];
  /** Runs that keep running on their own (`detach`). */
  detached: Run[];
  /** Runs that finish the turn they are in, then end (`finish`), or that
   * were left at work (`cancelUnstartedOf`). */
  finishing: Run[];
  /** The one outbox row that tells the requester, if anything was stopped. */
  noticeId: string | null;
}

/** What a `wake_requester` row says about a cancel: the runs it stopped. */
export interface CancelledWake {
  kind: "cancelled";
  /** The run cancelled, or null for a stopped conversation. */
  runId: string | null;
  threadId: string | null;
  stopped: string[];
  by: string;
  reason: string;
  /** Wake the requester: true when only a run was cancelled, false when
   * its own conversation was stopped (waking it would restart work). */
  wake: boolean;
}

const empty = (): CancelReport => ({ cancelled: [], detached: [], finishing: [], noticeId: null });

/** Cancels `runId` and the runs under it. A run that already ended is left
 * alone and nothing is written. */
export function cancelRun(deps: CancelDeps, runId: string, by: string, reason: string): CancelReport {
  const report = empty();
  deps.runs.atomic(() => {
    const run = deps.runs.get(runId);
    if (!run) return;
    if (deps.runs.ended(run)) {
      // An ended run's review chain may still go: its children, and the
      // runs that follow it in its root (a rework has no parent).
      walk(deps, run.id, by, report);
      if (run.rootRunId === run.id) {
        for (const later of deps.runs.list({ rootRunId: run.id })) {
          if (later.id !== run.id && later.parentRunId === null && !deps.runs.ended(later)) reach(deps, later, by, report);
        }
      }
      notify(deps, report, { runId: run.id, threadId: run.requester?.threadId ?? null, requester: run.requester?.botId ?? null, by, reason, wake: true });
      return;
    }
    deps.runs.markCancel(run.id, by);
    end(deps, run, reason, report);
    walk(deps, run.id, by, report);
    // A chain's run cancelled on its own: its chain's end tells the lead.
    const skip = deps.reportedByChain?.(run) ? run.id : null;
    notify(deps, report, { runId: run.id, threadId: run.requester?.threadId ?? null, requester: run.requester?.botId ?? null, by, reason, wake: true }, skip);
  });
  afterCommit(deps, report);
  return report;
}

/** The owner stopped the conversation `requester.threadId` (of
 * `requester.botId` when given): the live runs asked for from there are
 * stopped by their own rule, and their trees walked. */
export function cancelRequestedFrom(deps: CancelDeps, requester: { botId?: string; threadId: string }, by: string, reason: string): CancelReport {
  const report = empty();
  deps.runs.atomic(() => {
    const children = deps.runs.liveAskedFrom(requester);
    if (!children.length) return;
    for (const child of children) reach(deps, child, by, report);
    const lead = requester.botId ?? children[0]!.requester?.botId ?? null;
    notify(deps, report, { runId: null, threadId: requester.threadId, requester: lead, by, reason, wake: false });
  });
  afterCommit(deps, report);
  return report;
}

/** The bot that asked was archived by Undo: what it asked for and never ran
 * is dropped, detached or not, since nobody is there to use it. What has
 * started goes on, with the reviews that belong to it (`finishing`). One
 * report per conversation it asked from. */
export function cancelUnstartedOf(deps: CancelDeps, botId: string, by: string, reason: string): CancelReport[] {
  const reports = new Map<string | null, CancelReport>();
  const ran = (run: Run) => deps.runs.ended(run) || deps.runs.transitions(run.id).some((step) => step.toStatus === "running");
  const asked = (run: Run | null) => run?.requester?.botId === botId;
  deps.runs.atomic(() => {
    for (const { id } of deps.runs.askedBy(botId).filter(asked)) {
      // Read again: one before it may have taken it along.
      const run = deps.runs.get(id);
      if (!run || deps.runs.ended(run)) continue;
      const threadId = run.requester!.threadId;
      const report = reports.get(threadId) ?? empty();
      reports.set(threadId, report);
      // A review is a child of the work it reads; a rework follows it in its root.
      const above = [run.parentRunId, run.rootRunId].flatMap((other) => other && other !== run.id ? deps.runs.get(other) ?? [] : []);
      if (ran(run) || above.some((other) => asked(other) && ran(other))) {
        report.finishing.push(run);
        continue;
      }
      deps.runs.markCancel(run.id, by);
      end(deps, run, reason, report);
      walk(deps, run.id, by, report);
    }
    for (const [threadId, report] of reports) notify(deps, report, { runId: null, threadId, requester: botId, by, reason, wake: false });
  });
  for (const report of reports.values()) afterCommit(deps, report);
  return [...reports.values()];
}

/** A child of something cancelled, by its own rule. */
function reach(deps: CancelDeps, child: Run, by: string, report: CancelReport): void {
  if (deps.runs.ended(child)) {
    // An ended run's own children may still be live.
    walk(deps, child.id, by, report);
    return;
  }
  if (child.onParentCancel === "detach") {
    deps.runs.reroot(child.id);
    report.detached.push(deps.runs.get(child.id)!);
    return;
  }
  deps.runs.markCancel(child.id, by);
  if (child.onParentCancel === "finish" && child.status === "running") report.finishing.push(deps.runs.get(child.id)!);
  else end(deps, child, PARENT_CANCELLED, report);
  walk(deps, child.id, by, report);
}

function walk(deps: CancelDeps, parentId: string, by: string, report: CancelReport): void {
  for (const child of deps.runs.children(parentId)) reach(deps, child, by, report);
}

function end(deps: CancelDeps, run: Run, reason: string, report: CancelReport): void {
  // Leaving queued or waiting takes the run out of the line and cancels its
  // resume (runs.ts); a rerun's resume after a restart is still pending on a
  // running run, and goes here.
  for (const timer of deps.timers.pending({ ref: run.id })) {
    if (timer.kind === "run_resume") deps.timers.cancel(timer.kind, run.id);
  }
  report.cancelled.push(deps.runs.transition(run.id, "cancelled", { reason }));
}

function notify(deps: CancelDeps, report: CancelReport, at: { runId: string | null; threadId: string | null; requester: string | null; by: string; reason: string; wake: boolean }, skip: string | null = null): void {
  const stopped = report.cancelled.map((run) => run.id).filter((id) => id !== skip);
  if (!stopped.length || !at.requester) return;
  const wake: CancelledWake = { kind: "cancelled", runId: at.runId, threadId: at.threadId, stopped, by: at.by, reason: at.reason, wake: at.wake };
  report.noticeId = deps.outbox.enqueue({ key: `cancel:${stopped[0]}`, kind: "wake_requester", target: at.requester, payload: wake }).id;
}

function afterCommit(deps: CancelDeps, report: CancelReport): void {
  for (const run of report.cancelled) {
    try {
      deps.processes.stopRun(run.id, deps.graceMs === undefined ? {} : { graceMs: deps.graceMs });
    } catch (error) {
      console.error(`[cancel] could not stop the processes of run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      deps.stopLive?.(run);
    } catch (error) {
      console.error(`[cancel] could not stop the live session of run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
