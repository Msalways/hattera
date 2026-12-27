// A bot's change that is saved but not in use: it was not checked, did not
// pass, or is one only the person makes. The old version stays, and the
// person can take the change up from its line in the conversation, or never.

/** Why a change is not in use, in Hattera's words. Each has its sentence
 * below, and on screen under `approval.aside.reason` (the same words). */
export const ASIDE_REASONS = {
  // The check itself.
  unfinished: "It has not been checked.",
  fails: "It did not pass the check.",
  unsure: "The check was not sure about it.",
  "no-answer": "The check gave no answer.",
  unreadable: "The check's answer could not be read.",
  "no-model": "No model was at hand to check it.",
  "spend-limit": "The spending limit is reached, so it was not checked.",
  "too-long": "It is too long to check.",
  "no-request": "Nobody's request for it was found.",
  "other-account": "Checking it would show another bot's instructions to a different account.",
  "turn-over": "The bot's turn was over, or no longer allowed it, before the check was done.",
  // Changes the person makes, whatever a check would say.
  folder: "A new working folder needs your yes.",
  lead: "Who leads a team is for you to say.",
  team: "A new team, or a move to another one, is for you to say.",
  deletion: "Deleting a bot cannot be undone, so it needs your yes.",
  "wider-level": "That bot may do more without asking than the one that wants to change it, so it needs your yes.",
  "wider-member": "A bot in this room may do more without asking than the one that wants the change, so it needs your yes.",
  "room-level": "In this room that bot may do more without asking than elsewhere, so it needs your yes.",
  "pays-per-use": "This model charges for each use, so it needs your yes.",
  suggestion: "Nobody asked for this bot. It is a suggestion.",
  // It passed, but could not be put in use.
  "changed-since": "What it was to replace has changed meanwhile, so it was dropped.",
  refused: "It passed the check but could not be put in use.",
} as const;
export type AsideReason = keyof typeof ASIDE_REASONS;

export interface ChangeAside {
  reason: AsideReason;
  /** What the checking model said, or why the change could not be put in
   * use: shown in quotation marks, never as Hattera's own sentence. */
  note?: string;
}

/** Text a bot wrote, with every character that would not show made visible,
 * so what a person reads is all there is. Line breaks and tabs stay. */
export function visibleText(text: string): string {
  return Array.from(text, (char) => {
    const code = char.codePointAt(0)!;
    const hidden = /\p{Cf}/u.test(char) || (code < 0x20 && char !== "\n" && char !== "\t") || (code >= 0x7f && code <= 0x9f)
      || code === 0x2028 || code === 0x2029 || code === 0x3164 || code === 0x115f || code === 0x1160 || code === 0xffa0;
    return hidden ? `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]` : char;
  }).join("");
}

/** A bot's words inside a text of Hattera's: quoted, in full. */
export const quotedWords = (text: string): string => `“${visibleText(text)}”`;

/** What settling a card clears when the change lay aside: it is a plain
 * settled card from then on. */
export function takenUp(card: { aside?: ChangeAside }): { aside?: undefined; dismissed?: undefined } {
  return card.aside ? { aside: undefined, dismissed: undefined } : {};
}
