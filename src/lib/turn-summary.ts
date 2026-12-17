// Where each kept turn's "Changes in this turn" row goes (UI-15): after the
// last message on screen that the turn wrote. A turn none of whose messages
// is on screen (scrolled out of the window, another branch) gets no row.
import type { ChangesTurn } from "../../shared/api/changes";

export function turnSummaryAnchors<T extends ChangesTurn>(messages: readonly { id: string; turnId?: string }[], turns: readonly T[]): Map<string, T> {
  const byTurn = new Map(turns.map((turn) => [turn.turnId, turn]));
  const last = new Map<string, string>();
  for (const message of messages) {
    if (message.turnId && byTurn.has(message.turnId)) last.set(message.turnId, message.id);
  }
  const out = new Map<string, T>();
  for (const [turnId, messageId] of last) out.set(messageId, byTurn.get(turnId)!);
  return out;
}
