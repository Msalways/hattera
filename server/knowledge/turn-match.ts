// How a conversation's memory and the runs it asked for meet (rnd/
// project-scope-plan.md 4.5): both name the engine turn they came from.
//
// - A finished turn becomes episodes keyed by its engine turn id (the
//   turn.completed event's), whatever person's message it answered: the
//   message that started it, one that arrived while it ran, or the request
//   a card continuation went on with (knowledgeTurnOf).
// - A run a person's turn asks for keeps the engine turn the delegate call
//   came in (askingTurnOf): the thread's live turn, which every event that
//   names a turn sets and the turn's end clears.
// So a batch's own runs are found by turn, never by message id or clock.
import type { Message } from "../store.ts";
import { extractTurnImages } from "../turn-images.ts";
import type { KnowledgeTurn } from "./episodes.ts";

/** The engine turn a delegate call came in, for the run it opens (0087):
 * the thread's live engine turn while the calling turn's capability is the
 * live one, else the turn its request was first answered in; null when
 * neither is known or the caller is no longer live (then the run is no
 * batch's, and the batch stays personal). */
export function askingTurnOf(input: { active: boolean; liveTurnId: string | undefined; requestTurnId: string | null | undefined }): string | null {
  if (!input.active) return null;
  return input.liveTurnId ?? input.requestTurnId ?? null;
}

/** A finished turn as knowledge reads it, from the thread's active path:
 * the reply is the turn's last text, the person's line the last person's
 * text before it; null when the reply is not on the path or the line was
 * another bot's ask. */
export function knowledgeTurnOf(path: readonly Message[], botId: string, threadId: string, turnId: string, project: string | null): KnowledgeTurn | null {
  const replyAt = path.findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId);
  if (replyAt < 0) return null;
  const asked = path.slice(0, replyAt).findLast((message) => message.role === "user" && message.kind === "text");
  if (!asked || asked.peerAsk) return null;
  const reply = path[replyAt]!;
  return {
    botId, threadId, turnId,
    person: { messageId: asked.id, text: extractTurnImages(asked.text ?? "").text, at: asked.at, senderId: asked.sender ? asked.sender.id ?? "" : null },
    bot: { messageId: reply.id, text: reply.text ?? "", at: reply.at },
    project,
  };
}
