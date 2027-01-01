// A delegated worker's turn ends with its result.
//
// Once submit_result is taken, nothing is left for that turn: a second
// result is refused, and the lead reads the kept result, never the worker's
// closing words (delegate.ts settle). An engine left to itself still asks the
// model once more, for a goodbye that reads the whole conversation again.
// So the hand-in asks the engine to end the turn (contracts.ts finishTurn).
// Each engine does it in its own way; one that cannot end a turn cleanly, or
// may still hold words the model has not read, goes on as it would have.
//
// What the worker handed in then stands in its thread as its last message:
// people read it there, and an engine that is given the thread's text back
// on a later turn reads it too.
import type { DelegatedResult } from "./delegate.ts";

/** Why the engine's turn ended, for an engine that keeps the reason in its
 * conversation. Claude Code hands it to the model on the next turn, after
 * that turn's request (the fix of this same work, say), so it must be true
 * there too: it may not say that the turn it is read in is over. */
export const ENDED_AT_HAND_IN = "That result was for the earlier request, and only the earlier turn ended with it. Any request after that call is new work: do it now, and hand in a result of its own.";

/** submit_result as an engine names it to its hooks. */
export const HAND_IN_TOOL = "mcp__agents__submit_result";

/** On the hand-in tool's own result, for an engine whose tool results pass
 * through Hattera's code before its next model call (pi-mcp-extension.ts):
 * its engine agreed to end the turn here. */
export const ENDS_TURN_META = "hattera/ends-turn";

const STATUS_WORDS: Partial<Record<DelegatedResult["status"], string>> = {
  partial: "Partly done.", blocked: "Blocked.", too_big: "Too big for one run.", failed: "Not done.",
};

/** A result as its worker would say it, in its thread. */
export function handedInWords(result: DelegatedResult): string {
  const list = (title: string, items: readonly string[]) => (items.length ? [`${title}\n${items.map((item) => `- ${item}`).join("\n")}`] : []);
  const opening = [result.review ? `Verdict: ${result.review.verdict}.` : "", STATUS_WORDS[result.status] ?? ""].filter(Boolean).join(" ");
  return [
    ...(opening ? [opening] : []),
    `${result.summary}${result.truncated ? " [cut]" : ""}`,
    ...list("Findings:", (result.review?.findings ?? []).map((finding) => `${finding.severity}: ${finding.text}`)),
    ...list("Open questions:", result.openQuestions),
    ...list("Proposed split:", result.proposedSplit.map((slice) => `${slice.title}: ${slice.goal}`)),
  ].join("\n\n");
}

export interface HandInDeps {
  /** The engine turn running in this thread. */
  turnOf(threadId: string): string | undefined;
  /** What the worker last said in this thread's running turn. */
  lastWords(threadId: string): string | undefined;
  /** Ask the engine to end the thread's running turn (finishTurn). */
  finish(threadId: string): Promise<boolean>;
}

interface Ending {
  turnId: string;
  words: string;
  /** The worker's last words before it handed in: any others come after. */
  before: string | undefined;
  /** The engine said it will end the turn. */
  agreed: boolean;
}

export interface HandIns {
  /** The worker's result was taken. Whether its engine ends the turn now. */
  taken(threadId: string, result: DelegatedResult): Promise<boolean>;
  /** An engine that asks once the hand-in's own tool call is over (a hook):
   * whether this turn ends here. Answered yes once. */
  endsNow(threadId: string): boolean;
  /** The turn ended: what stands as the worker's last words, or null when it
   * said some itself after handing in, or the turn did not end well. */
  closing(threadId: string, turnId: string | undefined, ok: boolean): string | null;
}

/** Which running turns end with a result they handed in. In process only: a
 * restart ends the turn itself, and the result is kept on its run. */
export function createHandIns(deps: HandInDeps): HandIns {
  const endings = new Map<string, Ending>();
  return {
    async taken(threadId, result) {
      const turnId = deps.turnOf(threadId);
      if (!turnId) return false;
      // Before the engine is asked: it may end the turn while it answers.
      const ending: Ending = { turnId, words: handedInWords(result), before: deps.lastWords(threadId), agreed: false };
      endings.set(threadId, ending);
      try {
        ending.agreed = await deps.finish(threadId);
      } catch (error) {
        // The result is kept; the turn goes on as it would have.
        console.error(`thread ${threadId}: its engine could not end the turn after its result: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!ending.agreed && endings.get(threadId) === ending) endings.delete(threadId);
      return ending.agreed;
    },
    endsNow(threadId) {
      const ending = endings.get(threadId);
      if (!ending?.agreed || ending.turnId !== deps.turnOf(threadId)) return false;
      ending.agreed = false;
      return true;
    },
    closing(threadId, turnId, ok) {
      const ending = endings.get(threadId);
      if (!ending) return null;
      endings.delete(threadId);
      return ok && (turnId === undefined || turnId === ending.turnId) && deps.lastWords(threadId) === ending.before ? ending.words : null;
    },
  };
}
