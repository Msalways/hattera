// How text from outside Hattera is put in front of a bot, and read back for
// the screen: the owner's instruction, then one block that holds everything
// the sender wrote. The block's lines carry a code that is new for each
// delivery, and what is inside is JSON, so no value can end the block, begin
// a line of its own, or pass for a model's own markers.
//
// This keeps a sender from posing as the owner by form. It does not stop a
// model from following what it reads: what such a run can do is bounded by
// server/outside-text.ts, never by this.

export const OWNER_INSTRUCTIONS = "USER-CONFIGURED WEBHOOK INSTRUCTIONS";
export const DEFAULT_INSTRUCTIONS = "DEFAULT WEBHOOK INSTRUCTIONS";
/** Above what a person wrote for a routine that starts from an app. */
export const ROUTINE_INSTRUCTIONS = "USER-CONFIGURED ROUTINE INSTRUCTIONS";
const OUTSIDE_DATA = "OUTSIDE DATA";

/** What a delivery says about itself. The sender writes these too, so they
 * stand inside the block. */
export interface OutsideAbout {
  received?: string;
  delivery?: string;
  event?: string;
  contentType?: string;
  sender?: string;
  /** What of it is not here. */
  cut?: string;
}

/** Characters nobody sees, which can hide text from the person who reads the
 * message: zero-width, direction marks, tags. */
const UNSEEN = /[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udfff]/g;
/** The start of a marker a model family reads as its own (`<|im_start|>`,
 * `</s>`, `[INST]`, `<<SYS>>`, `<start_of_turn>`), or of a line of ours. None
 * of them can stand outside a string in JSON, so escaping is safe there. */
const MODEL_MARKER = /<(?=[|\uff5c<]|\/?(?:s|bos|eos|system|user|assistant|start_of_turn|end_of_turn|start_header_id|end_header_id|eot_id)>)|[|\uff5c](?=>)|\[(?=\/?(?:INST|SYS|AVAILABLE_TOOLS|TOOL_CALLS|TOOL_RESULTS|OUTSIDE|UNTRUSTED|AUTHENTICATED|USER-CONFIGURED|DEFAULT)\b)/gi;

const escaped = (text: string) => [...Array(text.length).keys()].map((at) => `\\u${text.charCodeAt(at).toString(16).padStart(4, "0")}`).join("");

/** A value as JSON whose strings can hold neither a line break nor a marker. */
export function outsideJson(value: unknown, indent?: number): string {
  let text: string | undefined;
  try { text = JSON.stringify(value, null, indent); } catch { /* not JSON: its text below */ }
  return (text ?? JSON.stringify(String(value))).replace(UNSEEN, escaped).replace(MODEL_MARKER, escaped);
}

/** `boundary`: a code nobody outside can know, new for each delivery. */
export function outsideDataBlock(boundary: string, about: OutsideAbout, payload: unknown, maxChars: number): string {
  const body = outsideJson(payload, 2);
  return [
    `[${OUTSIDE_DATA} ${boundary}]`,
    outsideJson(about),
    body.length > maxChars ? `${body.slice(0, maxChars)}\n(cut off here by Hattera: ${body.length - maxChars} more characters)` : body,
    `[/${OUTSIDE_DATA} ${boundary}]`,
  ].join("\n");
}

export interface OutsideMessage {
  /** The owner's instruction, or Hattera's own when none was set. */
  task: string;
  eventName?: string;
  payload?: string;
}

const MARKED = (marker: string) => new RegExp(`\\[${marker}\\]\\n([\\s\\S]*?)\\n\\[\\/${marker}\\]`);
/** Before 2026-12 a payload's own `task` could be the instruction. */
const TASK_MARKERS = ["AUTHENTICATED WEBHOOK TASK", OWNER_INSTRUCTIONS, DEFAULT_INSTRUCTIONS, ROUTINE_INSTRUCTIONS];
const ROUTINE_ALONE = new RegExp(`^${MARKED(ROUTINE_INSTRUCTIONS).source}$`);
const ONE_BLOCK = /\[OUTSIDE DATA ([0-9a-f]{32})\]\n([^\n]*)\n([\s\S]*?)\n\[\/OUTSIDE DATA \1\]/g;
const OLD_BLOCK = "[UNTRUSTED WEBHOOK EVENT DATA]\n";

function taskIn(prefix: string): string {
  for (const marker of TASK_MARKERS) {
    const found = prefix.match(MARKED(marker))?.[1]?.trim();
    if (found) return found;
  }
  return "";
}

/** A payload for reading: a plain text as it was sent, JSON laid out. */
function readablePayload(body: string): string {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch { return body; }
}

/** The blocks a message ends with, one directly after another. */
function blocksAtEnd(text: string): RegExpExecArray[] {
  const found: RegExpExecArray[] = [];
  let end = text.length;
  for (const block of [...text.matchAll(ONE_BLOCK)].reverse()) {
    if (block.index + block[0].length !== end) break;
    found.unshift(block);
    if (text.slice(block.index - 2, block.index) !== "\n\n") break;
    end = block.index - 2;
  }
  return found;
}

/** The parts of a message a webhook or an event in an app wrote, in today's
 * form or the one before it; null for any other message. */
export function readOutsideMessage(text: string): OutsideMessage | null {
  const blocks = blocksAtEnd(text);
  if (blocks.length) {
    const task = taskIn(text.slice(0, blocks[0]!.index));
    if (!task) return null;
    let eventName: string | undefined;
    const parts = blocks.map((block) => {
      let about: OutsideAbout = {};
      try { about = JSON.parse(block[2]!) as OutsideAbout; } catch { /* shown without its name */ }
      const name = typeof about.event === "string" ? about.event.trim() : "";
      const cut = typeof about.cut === "string" ? about.cut.trim() : "";
      if (name) eventName ??= name;
      const body = readablePayload(block[3]!).trim();
      return blocks.length > 1 || cut ? [[name, cut].filter(Boolean).join(", "), body].filter(Boolean).join("\n") : body;
    });
    const payload = parts.join("\n\n");
    return { task, ...(eventName ? { eventName } : {}), ...(payload ? { payload } : {}) };
  }
  // Started by its time, so nothing came with it.
  const alone = text.match(ROUTINE_ALONE)?.[1]?.trim();
  if (alone) return { task: alone };
  const start = text.indexOf(OLD_BLOCK);
  if (start < 0) return null;
  const task = taskIn(text.slice(0, start));
  const data = text.match(/\[UNTRUSTED WEBHOOK EVENT DATA\]\n([\s\S]*?)\n\[\/UNTRUSTED WEBHOOK EVENT DATA\]/)?.[1];
  if (!task || !data) return null;
  const splitAt = data.indexOf("\n\n");
  const about = splitAt >= 0 ? data.slice(0, splitAt) : data;
  const eventName = about.match(/^Event: (.+)$/m)?.[1]?.trim();
  const payload = splitAt >= 0 ? data.slice(splitAt + 2).trim() : "";
  return { task, ...(eventName ? { eventName } : {}), ...(payload ? { payload } : {}) };
}
