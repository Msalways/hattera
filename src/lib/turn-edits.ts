// The Ask-mode edit card (UI-14): the open file-edit approvals of one turn,
// gathered into one card with Apply all in this turn and Skip all (SV-06).
// A turn with a single open edit keeps the ordinary approval; two or more
// read as one card, drawn where the first of them was asked.
import { isFileEditTool } from "../../shared/approval-mode";
import type { Message } from "@/state/store";

/** Open edits of one turn, oldest first. */
export interface TurnEdits {
  turnId: string;
  cards: Message[];
}

/** An open file-edit approval the owner can still apply or skip. */
export function isOpenEditApproval(message: Message): boolean {
  const card = message.card;
  return Boolean(
    message.kind === "options" && card?.requestId && card.requestType !== "question" && !card.questionRequest &&
    !card.answered && !card.dismissed && !card.expired && isFileEditTool(card.tool) &&
    // applied one by one only: this engine takes no one-time yes for it
    card.allowOnce !== false,
  );
}

/** Each message id that belongs to a turn with two or more open edits, with
 * that turn's group. The first card of a group draws the card; the rest
 * draw nothing. */
export function openTurnEdits(messages: readonly Message[]): Map<string, TurnEdits> {
  const byTurn = new Map<string, Message[]>();
  for (const message of messages) {
    if (!message.turnId || !isOpenEditApproval(message)) continue;
    const cards = byTurn.get(message.turnId) ?? [];
    cards.push(message);
    byTurn.set(message.turnId, cards);
  }
  const byMessage = new Map<string, TurnEdits>();
  for (const [turnId, cards] of byTurn) {
    if (cards.length < 2) continue;
    const group = { turnId, cards };
    for (const card of cards) byMessage.set(card.id, group);
  }
  return byMessage;
}

/** The file an edit card is about. Claude's summary is the tool input as
 * JSON (possibly cut short), so its path field is read with a pattern
 * rather than a parse; another engine's plain summary is shown as it is. */
export function editTarget(message: Message): string {
  const subtitle = message.card?.subtitle?.trim() ?? "";
  const field = /"(?:file_path|notebook_path|path)"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(subtitle)?.[1];
  if (field) return field.replace(/\\(.)/g, "$1");
  return subtitle.split("\n")[0] || message.card?.tool || "";
}
