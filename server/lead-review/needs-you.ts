// Needs you for lead review (SV-12): an approval card a lead reviewed and was
// unsure about, listed as its own kind, `lead_review`, through the UI-07 source
// seam. Its text, owner-only like every needs-you text, is the lead's
// recommendation and reason; a teammate's stream gets the item without it
// (needsYouForPeer). The card itself is answered with one tap in its thread,
// as any approval is; once answered, dismissed or expired it leaves the list.
// A card still open when the server started is the card source's
// `closed_by_restart` item instead: its live request did not survive.
import type { OptionCardData, WireMessage } from "../../shared/wire.ts";
import type { NeedsYouOpen, NeedsYouSource } from "../needs-you/index.ts";
import { NEEDS_YOU_TEXT_CHARS, type Places } from "../needs-you/sources.ts";

interface Unsure {
  threadId: string;
  messageId: string;
  requestId: string;
  at: number;
  fromBotId?: string;
  text: string;
}

const open = (card: OptionCardData | undefined): card is OptionCardData & { leadReview: { outcome: "unsure" } } =>
  Boolean(card?.requestId && card.requestType === "permission" && !card.answered && !card.dismissed && !card.expired &&
    card.leadReview?.outcome === "unsure");

/** The line Needs you shows the owner for one card. */
export function leadReviewText(card: OptionCardData): string {
  const note = card.leadReview;
  if (note?.outcome !== "unsure") return "";
  const text = `${note.leadName} is unsure and recommends ${note.recommendation === "allow" ? "allowing" : "denying"} it: ${note.reason}`;
  return text.length > NEEDS_YOU_TEXT_CHARS ? `${text.slice(0, NEEDS_YOU_TEXT_CHARS - 1)}…` : text;
}

export function createLeadReviewSource(deps: { places: Places }): NeedsYouSource & {
  /** A message was added or changed. Returns whether the list may have. */
  message(threadId: string, message: WireMessage): boolean;
  threadDeleted(threadId: string): boolean;
} {
  const cards = new Map<string, Unsure>();
  return {
    name: "lead_review",
    items() {
      const items: NeedsYouOpen[] = [];
      for (const [id, card] of cards) {
        const place = deps.places.place(card.threadId);
        const botId = card.fromBotId ?? place?.botId;
        if (!place || !botId || !deps.places.botExists(botId)) continue;
        items.push({
          id, kind: "lead_review", botId, where: place.where, link: place.link, createdAt: card.at,
          mode: deps.places.mode(botId, place.where.roomId), blocking: true, durable: false, requestId: card.requestId, text: card.text,
        });
      }
      return items;
    },
    message(threadId, message) {
      const id = `lead_review:${threadId}:${message.id}`;
      if (message.kind !== "options" || !open(message.card)) return cards.delete(id);
      cards.set(id, { threadId, messageId: message.id, requestId: message.card.requestId!, at: message.at, fromBotId: message.from?.botId, text: leadReviewText(message.card) });
      return true;
    },
    threadDeleted(threadId) {
      let changed = false;
      for (const [id, card] of cards) {
        if (card.threadId !== threadId) continue;
        cards.delete(id);
        changed = true;
      }
      return changed;
    },
  };
}
