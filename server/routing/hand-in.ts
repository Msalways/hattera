// A turn ends where its work ends: a delegated worker's with its result, a
// lead's with its last hand-off.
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
//
// A lead that handed out its work has one thing left, to tell the person.
// Asked for it in a step of its own, it reads the whole conversation again to
// write one line. So the last hand-off carries that line (`tell`), and the
// turn ends there the same way. Nothing may be lost by it: a turn in which a
// hand-off was refused goes on, and one refused after the line was taken is
// told to the person with it.
import type { DelegatedResult } from "./delegate.ts";

/** Why the engine's turn ended, for an engine that keeps the reason in its
 * conversation. Claude Code hands it to the model on the next turn, after
 * that turn's request (the fix of this same work, say), so it must be true
 * there too: it may not say that the turn it is read in is over. */
export const ENDED_AT_HAND_IN = "That result was for the earlier request, and only the earlier turn ended with it. Any request after that call is new work: do it now, and hand in a result of its own.";

/** The same, for a turn that ended with the lead's last hand-off. */
export const ENDED_AT_HAND_OFF = "The person was told that the work is handed over, and only the earlier turn ended with it. Any request after that call is new work: do it now."

/** The tools a turn can end with, as an engine names them to its hooks. */
const HAND_IN_TOOL = "mcp__agents__submit_result";
const HAND_OFF_TOOL = "mcp__agents__delegate";

/** The longest line a hand-off can carry to the person. */
export const MAX_TELL = 1_500;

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
  /** The bot's last words before it handed in: any others come after. */
  before: string | undefined;
  /** The tool call the turn ends with, and why, as its engine is told. */
  tool: string;
  reason: string;
  /** The engine said it will end the turn. */
  agreed: boolean;
}

export interface HandIns {
  /** The worker's result was taken. Whether its engine ends the turn now. */
  taken(threadId: string, result: DelegatedResult): Promise<boolean>;
  /** The lead's last hand-off was taken, with what the person is told.
   * Whether its engine ends the turn now; if not, the lead tells them. */
  told(threadId: string, words: string): Promise<boolean>;
  /** A hand-off of this turn was refused: the lead has to read why. */
  refused(threadId: string, what: string): void;
  /** An engine that asks once a tool call is over (a hook): why this turn
   * ends with that call, or null when it goes on. Answered once. */
  endsNow(threadId: string, tool: unknown): string | null;
  /** The turn ended: what stands as the worker's last words, or null when it
   * said some itself after handing in, or the turn did not end well. */
  closing(threadId: string, turnId: string | undefined, ok: boolean): string | null;
}

/** Which running turns end with a result they handed in. In process only: a
 * restart ends the turn itself, and the result is kept on its run. */
export function createHandIns(deps: HandInDeps): HandIns {
  const endings = new Map<string, Ending>();
  /** The running turn of a thread that had a hand-off refused. */
  const refusedIn = new Map<string, string>();
  const end = async (threadId: string, words: string, tool: string, reason: string): Promise<boolean> => {
    const turnId = deps.turnOf(threadId);
    if (!turnId) return false;
    // Before the engine is asked: it may end the turn while it answers.
    const ending: Ending = { turnId, words, before: deps.lastWords(threadId), tool, reason, agreed: false };
    endings.set(threadId, ending);
    try {
      ending.agreed = await deps.finish(threadId);
    } catch (error) {
      // What was handed in is kept; the turn goes on as it would have.
      console.error(`thread ${threadId}: its engine could not end the turn there: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!ending.agreed && endings.get(threadId) === ending) endings.delete(threadId);
    return ending.agreed;
  };
  return {
    taken: (threadId, result) => end(threadId, handedInWords(result), HAND_IN_TOOL, ENDED_AT_HAND_IN),
    async told(threadId, words) {
      if (refusedIn.get(threadId) === deps.turnOf(threadId)) return false;
      return end(threadId, words, HAND_OFF_TOOL, ENDED_AT_HAND_OFF);
    },
    refused(threadId, what) {
      const turnId = deps.turnOf(threadId);
      if (!turnId) return;
      refusedIn.set(threadId, turnId);
      // Calls of one step: the line was taken before this one was refused,
      // and the engine ends the turn when the step is over.
      const ending = endings.get(threadId);
      if (ending?.turnId === turnId && ending.tool === HAND_OFF_TOOL) ending.words += `\n\n${what}`;
    },
    endsNow(threadId, tool) {
      const ending = endings.get(threadId);
      if (!ending?.agreed || ending.tool !== tool || ending.turnId !== deps.turnOf(threadId)) return null;
      ending.agreed = false;
      return ending.reason;
    },
    closing(threadId, turnId, ok) {
      refusedIn.delete(threadId);
      const ending = endings.get(threadId);
      if (!ending) return null;
      endings.delete(threadId);
      return ok && (turnId === undefined || turnId === ending.turnId) && deps.lastWords(threadId) === ending.before ? ending.words : null;
    },
  };
}
