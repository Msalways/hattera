// K2: after a reply, one suggested next prompt shows as a ghost in the empty
// message box; Tab or Right arrow puts it in the box, and it never sends by
// itself (the same rule as the empty chat's suggestions, M12).
//
// Where it comes from: the reply itself. A reply that ends on an offer
// ("Want me to add a test for this?") already says what the obvious next
// step is, so the suggestion is that offer turned into a request ("Add a
// test for this"). It is worked out here, from text already on screen: no
// model call, no extra tokens, nothing stored, and it works the same for
// every engine. A reply that does not end on an offer gets no suggestion,
// rather than a generic one. The patterns are English; a reply in another
// language gets none.
import type { Message } from "@/state/store";
import type { ComposerSuggestion } from "./empty-chat";

/** Longer offers make poor one-line prompts; they get no suggestion. */
const MAX_LENGTH = 100;

/** The offer forms a reply ends on, each capturing what is offered. */
const OFFERS: readonly RegExp[] = [
  /^(?:would you like|do you want|did you want|want) me to (.+?)\?$/i,
  /^(?:should|shall) i (.+?)\?$/i,
  /^(?:i can|i could) (?:also )?(.+?),? if you(?:'d| would)? (?:like|want)(?: me to)?[.!?]?$/i,
  /^let me know if you(?:'d| would)? (?:like|want) me to (.+?)[.!]?$/i,
];

/** A word that, after "you", makes "you" the one acting ("you have", "you
 * want"): turning that around needs grammar this does not attempt. */
const YOU_ACTS = new Set([
  "are", "were", "have", "had", "want", "wanted", "need", "needed", "can", "could", "would", "will", "should",
  "do", "did", "don't", "prefer", "like", "mean", "meant", "see", "think", "said",
]);

/** The bot speaking of itself inside the offer ("the fix I described"):
 * swapping it to "you" reads wrongly often enough to leave alone. */
const SELF = /\b(?:i|i'm|i've|i'll|i'd|my|mine|myself)\b/i;

const SWAP: Readonly<Record<string, string>> = { you: "me", your: "my", yours: "mine", yourself: "myself" };

/** The last sentence of a reply's last paragraph, markdown emphasis removed. */
function closingSentence(text: string): string | null {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (!last || last.startsWith("```") || last.startsWith("|")) return null;
  const plain = last.replace(/^[-*>]\s+/, "").replace(/\*\*|__/g, "").replace(/[\u2018\u2019]/g, "'").trim();
  // The last sentence: after the last ". ", "! " or "? " before the end.
  const starts = [...plain.matchAll(/[.!?]\s+(?=\S)/g)];
  const start = starts.length ? starts.at(-1)!.index! + starts.at(-1)![0].length : 0;
  return plain.slice(start).trim() || null;
}

/** "add a test for your parser" as the person would ask it: "Add a test
 * for my parser". null when the words cannot be turned around safely. */
function asRequest(offer: string): string | null {
  // "run the tests, or open a PR": the first choice is the request.
  const first = offer.split(/,\s+or\s+/i)[0]!.trim().replace(/[,;:]+$/, "");
  if (!first || SELF.test(first)) return null;
  const words = first.split(/(\s+)/);
  for (let i = 0; i < words.length; i++) {
    const lower = words[i]!.toLowerCase();
    if (lower === "you" && YOU_ACTS.has(words[i + 2]?.toLowerCase() ?? "")) return null;
    if (lower === "you're" || lower === "you've" || lower === "you'll" || lower === "you'd") return null;
  }
  const request = first.replace(/\b(you|your|yours|yourself)\b/gi, (word) => SWAP[word.toLowerCase()] ?? word);
  const capitalised = request.charAt(0).toUpperCase() + request.slice(1);
  return capitalised.length <= MAX_LENGTH ? capitalised : null;
}

/** The request a reply's closing offer stands for, or null when it ends on
 * anything else. */
export function nextPromptFromReply(text: string): string | null {
  const sentence = closingSentence(text);
  if (!sentence) return null;
  for (const offer of OFFERS) {
    const match = sentence.match(offer);
    if (match?.[1]) return asRequest(match[1]);
  }
  return null;
}

/** The suggestion for a conversation whose newest message (past the turn's
 * receipts: lib/receipts.ts) is a bot's text reply; null for anything else
 * (a user line still waiting, a card, a tool step, an empty thread). */
export function nextPromptSuggestion(last: Pick<Message, "role" | "kind" | "text"> | undefined): ComposerSuggestion | null {
  if (!last || last.role !== "bot" || last.kind !== "text" || !last.text) return null;
  const text = nextPromptFromReply(last.text);
  return text ? { label: text, text } : null;
}
