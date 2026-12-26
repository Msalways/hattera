// Needs you for runs (UI-07 over P2-07 and P2-11): work that ran out of the
// owner's sight, a delegation and not a chat or room turn (those end in
// their own conversation), ended in the last RUNS_WINDOW_MS.
//
// - result: the run ended done (succeeded, or done with some output held)
//   with its worker's result kept on it (P2-11's durable results).
// - run_failed: the run failed, or was interrupted (a crash, a restore),
//   and no later run redoes it (its previous_run_id). A retry by the lead,
//   the owner or recovery is the answer: the item leaves on its own.
//
// - A reviewed result (0082) carries where its review stands: while its
//   review chain goes it reads "in review", not done; a run a rework
//   replaced is left out once that rework is done (the rework's own item
//   stands for the work). A slice whose review was deferred to its review
//   group (0083) reads unreviewed until a group review covers it.
// - A high-risk review that ended blocked or unreviewed waits on the owner
//   (assurance routing D5), as does one at any risk with an open finding
//   that breaks the run's brief (A1, decision L6): the item is blocking, links to the run in
//   Settings, Model routing, Runs, and offers Accept with a reason. It stops
//   blocking once the owner accepts it; a redo replaces it as above.
//
// - Work held because it changed the checks it started with waits on the owner
//   in the same way (review-chain.ts heldForChecks), whatever its age.
//
// Only a run with no parent, or one so held: a helper run's end goes to the run
// that asked for it, which reports in turn. Both kinds inform (not blocking) and leave
// once seen. Each links to the run's conversation, else the one that asked
// for it, else the run in Settings, Model routing, Runs; it names the run so
// the tray can say which. The owner-only text is the result's summary, or
// the failure. The runtime marks the source changed on every run write
// (routing/spine.ts onRunChanged).
import type { ModelMention } from "../../shared/routing.ts";
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { NeedsYouChangedChecks, NeedsYouReviewWait } from "../../shared/api/needs-you.ts";
import type { Run, RunStatus } from "../routing/runs.ts";
import { boundText } from "../live/tool-events.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { NEEDS_YOU_TEXT_CHARS, type Places } from "./sources.ts";

export const RUN_SOURCE = "run";

/** How long an ended run stays in the list unless seen first. */
export const RUNS_WINDOW_MS = 7 * 24 * 60 * 60_000;

const DONE: readonly RunStatus[] = ["succeeded", "completed_with_held"];
const FAILED: readonly RunStatus[] = ["failed", "interrupted"];
/** Kinds that end in a conversation the owner is in. */
const IN_SIGHT: ReadonlySet<Run["kind"]> = new Set(["room_turn", "lead_turn"]);

export interface RunReader {
  endedRoots(statuses: readonly RunStatus[], since: number): Array<{ run: Run; redoneBy: string | null; redoneByStatus?: RunStatus | null }>;
  /** Finished runs whose work changed its own checks, nested ones too. */
  withChangedChecks(): ReturnType<RunReader["endedRoots"]>;
}

const summaryOf = (result: unknown): string | undefined => {
  const summary = result && typeof result === "object" ? (result as { summary?: unknown }).summary : undefined;
  return typeof summary === "string" ? summary : undefined;
};

function failureOf(run: Run, reason: string | null): string | undefined {
  if (run.status === "interrupted") return run.interruptReason ?? reason ?? undefined;
  return [run.failureClass, reason].filter(Boolean).join(": ") || undefined;
}

/** The items for these ended runs (newest first, as endedRoots gives them). */
/** Whether the owner's Accept is due for a run, and what it shows
 * (review-chain.ts OwnerAcceptState). */
export interface RunAcceptState {
  due: boolean;
  breaks: string[];
  awaits: "new_head" | "review" | null;
  /** Nothing independent could review the work, and why. */
  unreviewedFor?: NeedsYouReviewWait | null;
  /** The work changed the checks it started with (risk.ts changedChecks). */
  changedChecks?: NeedsYouChangedChecks | null;
  /** Its review passed, and is not known to be independent. */
  reviewerUnknown?: boolean;
}
const NO_ACCEPT: RunAcceptState = { due: false, breaks: [], awaits: null };

export function runItems(
  places: Places,
  ended: ReturnType<RunReader["endedRoots"]>,
  endReason: (run: Run) => string | null = () => null,
  acceptState: (run: Run) => RunAcceptState = () => NO_ACCEPT,
  mentions: (text: string, run: Run) => ModelMention[] = () => [],
): NeedsYouOpen[] {
  return ended.flatMap(({ run, redoneBy, redoneByStatus }): NeedsYouOpen[] => {
    if (IN_SIGHT.has(run.kind) || !run.botId || !places.botExists(run.botId)) return [];
    const done = DONE.includes(run.status);
    if (done ? run.result === null : redoneBy !== null) return [];
    // A reviewed result a rework replaced: the rework's own item stands for
    // the work once it is done; until then this one reads "in review".
    if (done && run.reviewState !== "none" && redoneByStatus !== undefined && redoneByStatus !== null && DONE.includes(redoneByStatus)) return [];
    const place = (run.threadId ? places.place(run.threadId) : undefined)
      ?? (run.requester?.threadId ? places.place(run.requester.threadId) : undefined);
    const words = done ? summaryOf(run.result) : failureOf(run, endReason(run));
    // Read once per run (review-chain.ts ownerAcceptState).
    const state = done ? acceptState(run) : NO_ACCEPT;
    const accept = state.due;
    // Held for its checks alone: its redo is the work now, reviewed or not.
    if (accept && state.changedChecks && !state.breaks.length && redoneByStatus && DONE.includes(redoneByStatus)) return [];
    const breaks = accept ? state.breaks : [];
    const awaits = breaks.length ? state.awaits : null;
    const text = words?.trim() ? boundText(words.trim(), NEEDS_YOU_TEXT_CHARS) : null;
    const models = text === null ? [] : mentions(text, run);
    return [{
      id: `${RUN_SOURCE}:${run.id}`,
      kind: done ? "result" : "run_failed",
      botId: run.botId,
      where: place?.where ?? null,
      // The owner accepts a run, so the item opens the run itself.
      link: accept ? settingsPath("routing", settingsSpot.run(run.id)) : place?.link ?? settingsPath("routing", settingsSpot.run(run.id)),
      createdAt: run.updatedAt,
      mode: places.mode(run.botId, place?.where.roomId),
      blocking: accept,
      durable: true,
      run: { runId: run.id, ...(done && run.reviewState !== "none" ? { review: run.reviewState } : {}), ...(done && state.reviewerUnknown ? { reviewerUnknown: true as const } : {}), ...(state.unreviewedFor && run.reviewState === "unreviewed" ? { unreviewedFor: state.unreviewedFor } : {}), ...(accept ? { accept: true as const, ...(state.changedChecks ? { changedChecks: state.changedChecks } : {}) } : {}), ...(breaks.length ? { breaks } : {}), ...(awaits ? { awaits } : {}) },
      ...(text === null ? {} : { text }),
      ...(models.length ? { models } : {}),
    }];
  });
}

export function createRunSource(deps: {
  places: Places;
  /** The run store, or null while the routing spine is off. */
  runs(): RunReader | null;
  /** Why the run ended, as its last transition says. */
  endReason?(run: Run): string | null;
  /** Whether the run waits on the owner's acceptance, and what its item
   * shows, read once per run (review-chain.ts ownerAcceptState). */
  acceptState?(run: Run): RunAcceptState;
  /** What the model ids in an item's text stand for (modelMentions). */
  mentions?(text: string, run: Run): ModelMention[];
  now?: () => number;
}): NeedsYouSource {
  return {
    name: RUN_SOURCE,
    items() {
      const runs = deps.runs();
      if (!runs) return null;
      const since = (deps.now ?? Date.now)() - RUNS_WINDOW_MS;
      try {
        const ended = runs.endedRoots([...DONE, ...FAILED], since);
        const listed = new Set(ended.map(({ run }) => run.id));
        const held = runs.withChangedChecks().filter(({ run }) => !listed.has(run.id) && deps.acceptState?.(run).due);
        return runItems(deps.places, [...ended, ...held], deps.endReason, deps.acceptState, deps.mentions);
      } catch (error) {
        // Like a store that is off: its items are left out, their read state kept.
        console.error(`[needs-you] could not read the ended runs: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
  };
}
