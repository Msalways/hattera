// "Apply all in this turn" and "Skip all" (SV-06): which of the cards the
// owner named may be answered together. The route in runtime.ts answers each
// card this picks through the same path as a single answer, one at a time.
//
// The client sends the request ids of the edit cards it showed when the owner
// clicked. Only those are ever answered, so a card the turn raises after the
// click waits for its own answer. Each named card must still be open, be a
// file-edit approval and belong to the named turn; anything else is reported
// back as skipped, with why, and left alone.
import { isFileEditTool } from "../shared/approval-mode.ts";
import { TURN_ANSWER_MAX_CARDS, type TurnAnswerRequest, type TurnAnswerSkip } from "../shared/api/approvals.ts";
import type { OptionCardData } from "../shared/wire.ts";

/** What the selection reads of a transcript message. */
export interface TurnCardMessage {
  id: string;
  turnId?: string;
  card?: OptionCardData;
}

export interface TurnCardSelection {
  /** Cards to answer, in the order the client named them. */
  answer: Array<{ requestId: string; messageId: string }>;
  skipped: Array<{ requestId: string; reason: TurnAnswerSkip }>;
}

const invalid = (message: string): Error => Object.assign(new Error(message), { status: 400 });

/** Read the body of POST /api/threads/:threadId/answer-turn. Throws a 400
 * error for anything else. */
export function readTurnAnswerRequest(body: unknown): TurnAnswerRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("The body must be a JSON object.");
  const { turnId, behavior, requestIds } = body as Record<string, unknown>;
  if (typeof turnId !== "string" || !turnId || turnId.length > 200) throw invalid("A turn id is required.");
  if (behavior !== "allow" && behavior !== "deny") throw invalid("behavior must be allow or deny.");
  if (!Array.isArray(requestIds) || !requestIds.length || requestIds.length > TURN_ANSWER_MAX_CARDS ||
    requestIds.some((id) => typeof id !== "string" || !id || id.length > 200)) {
    throw invalid(`Name between 1 and ${TURN_ANSWER_MAX_CARDS} request ids.`);
  }
  return { turnId, behavior, requestIds: [...new Set(requestIds as string[])] };
}

/** An open file-edit approval: one the owner can still apply or skip. */
export function isOpenEditCard(card: OptionCardData | undefined): boolean {
  return Boolean(
    card?.requestId && card.requestType === "permission" && !card.questionRequest &&
    !card.answered && !card.dismissed && !card.expired && isFileEditTool(card.tool),
  );
}

/** Pick, from `messages`, the cards of `turnId` among `requestIds` that may
 * be answered together. Never returns a card the client did not name. */
export function selectTurnEditCards(
  messages: readonly TurnCardMessage[],
  turnId: string,
  requestIds: readonly string[],
): TurnCardSelection {
  const byRequest = new Map<string, TurnCardMessage>();
  for (const message of messages) {
    const requestId = message.card?.requestId;
    if (requestId && !byRequest.has(requestId)) byRequest.set(requestId, message);
  }
  const selection: TurnCardSelection = { answer: [], skipped: [] };
  for (const requestId of requestIds) {
    const message = byRequest.get(requestId);
    const card = message?.card;
    const reason: TurnAnswerSkip | null = !message || !card ? "missing"
      : card.answered || card.dismissed || card.expired ? "settled"
        : !isOpenEditCard(card) ? "not-edit"
          : message.turnId !== turnId ? "other-turn"
            : null;
    if (reason) selection.skipped.push({ requestId, reason });
    else selection.answer.push({ requestId, messageId: message!.id });
  }
  return selection;
}
