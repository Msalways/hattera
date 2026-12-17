// Daily workspace upkeep on durable timers (P2-10): the janitor's report
// (P2-21) and evidence blob retention (P2-22). One timer of each kind is
// pending at any time; each handler sets the next one, also when it fails.
//
// - `workspace_janitor`: reads the janitor's report and, when workspaces
//   can be removed (merged and clean) or are stale, tells the owner once
//   that day through the outbox. It removes nothing: removal is the owner's
//   Clean up (`apply`).
// - `evidence_prune`: removes blob files past retention, never one a live
//   run's evidence names.
import type { Outbox } from "../routing/outbox.ts";
import type { TimerService } from "../routing/timers.ts";
import type { BlobStore } from "./blobs.ts";
import type { Janitor } from "./janitor.ts";
import { outboxNotices } from "./notices.ts";

export const UPKEEP_PERIOD_MS = 24 * 60 * 60 * 1000;
export const JANITOR_REF = "daily";
export const PRUNE_REF = "daily";

/** The local day of `at`, YYYY-MM-DD: one janitor notice per day. */
function localDay(at: number): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export interface UpkeepDeps {
  timers: Pick<TimerService, "handle" | "schedule" | "pending">;
  janitor: Pick<Janitor, "report">;
  blobs: Pick<BlobStore, "prune">;
  outbox: Pick<Outbox, "enqueue">;
  /** Whether a run is still going (its evidence's blobs are kept). */
  liveRun(runId: string): boolean;
  now: () => number;
  report?: (message: string) => void;
}

/** The janitor's daily notice: what the owner can clean up, or nothing. */
export async function janitorNotice(deps: Pick<UpkeepDeps, "janitor" | "outbox" | "now">): Promise<{ remove: number; stale: number }> {
  const { entries } = await deps.janitor.report();
  const remove = entries.filter((entry) => entry.class === "remove").length;
  const stale = entries.filter((entry) => entry.class === "stale").length;
  if (remove + stale === 0) return { remove, stale };
  const parts = [
    ...(remove ? [`${remove} merged workspace${remove === 1 ? "" : "s"} can be removed`] : []),
    ...(stale ? [`${stale} unmerged workspace${stale === 1 ? " is" : "s are"} stale`] : []),
  ];
  outboxNotices(deps.outbox)(`janitor:${localDay(deps.now())}`, { topic: "janitor", workspaceId: null, message: `${parts.join("; ")}. Open workspace cleanup to review them.` });
  return { remove, stale };
}

export function scheduleWorkspaceUpkeep(deps: UpkeepDeps): void {
  const report = deps.report ?? ((message: string) => console.error(`[workspaces] ${message}`));
  deps.timers.handle("workspace_janitor", async (timer) => {
    try {
      await janitorNotice(deps);
    } catch (error) {
      report(`the daily workspace report failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      deps.timers.schedule("workspace_janitor", JANITOR_REF, Math.max(timer.dueAt, deps.now()) + UPKEEP_PERIOD_MS);
    }
  });
  deps.timers.handle("evidence_prune", (timer) => {
    try {
      const pruned = deps.blobs.prune({ liveRun: deps.liveRun });
      if (pruned.length) console.log(`[workspaces] ${pruned.length} evidence blob(s) past retention removed`);
    } catch (error) {
      report(`evidence pruning failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      deps.timers.schedule("evidence_prune", PRUNE_REF, Math.max(timer.dueAt, deps.now()) + UPKEEP_PERIOD_MS);
    }
  });
  if (!deps.timers.pending({ kind: "workspace_janitor", ref: JANITOR_REF }).length) deps.timers.schedule("workspace_janitor", JANITOR_REF, deps.now() + UPKEEP_PERIOD_MS);
  if (!deps.timers.pending({ kind: "evidence_prune", ref: PRUNE_REF }).length) deps.timers.schedule("evidence_prune", PRUNE_REF, deps.now() + UPKEEP_PERIOD_MS);
}
