// Reading a few fields of a large JSON object without parsing the rest.
//
// A call to an app may be 32 MB, and so may its answer. Parsing one on the
// server's main thread holds up every chat: up to three seconds with
// JSON.parse, nine with every number kept as written. The gateway needs a
// name, an id and a token of it, so this walks over the text once, builds
// nothing of it, and leaves every value as the text it came in.
//
// It does not check what lies inside a value: a bracket closed by the wrong
// kind passes here. The connection's helper checks the whole text by the grammar
// of JSON (mcp-message-text.ts) before anything is sent. In valid JSON this finds the
// fields JSON.parse does: a name written with escapes is the name it spells,
// and of a name given twice the last one counts.

export interface JsonField {
  /** Where the value stands in the text. */
  start: number;
  end: number;
  /** The value's own fields, where they were asked for and it is an object. */
  fields?: JsonFields;
}
export type JsonFields = Map<string, JsonField>;

/** Which fields to read the fields of, by name. */
export interface Within { readonly [name: string]: Within }

/** More fields than any message of the protocol has at one level. Without a
 * limit, millions of names would each be read. */
const MAX_FIELDS = 10_000;

const QUOTE = 34, BACKSLASH = 92, COMMA = 44, COLON = 58, OPEN = 123, CLOSE = 125;

function pastSpace(text: string, at: number): number {
  for (;; at += 1) {
    const code = text.charCodeAt(at);
    if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return at;
  }
}

/** Where the value that starts at `at` ends, or -1. One loop with no calls in
 * it: it runs once per character of up to 32 MB. */
function pastValue(text: string, at: number): number {
  const first = text.charCodeAt(at);
  if (first !== QUOTE && (first | 32) !== OPEN) {
    // a number, true, false or null
    const word = /[\w.+-]*/y;
    word.lastIndex = at;
    word.test(text);
    return word.lastIndex > at ? word.lastIndex : -1;
  }
  let depth = 0;
  let inString = false;
  for (let index = at; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) {
      inString = !inString;
      if (!inString && depth === 0) return index + 1;
    } else if (inString) {
      if (code === BACKSLASH) index += 1;
    } else if ((code | 32) === OPEN) depth += 1; // { or [
    else if ((code | 32) === CLOSE && --depth === 0) return index + 1; // } or ]
  }
  return -1;
}

function objectAt(text: string, from: number, within: Within): { fields: JsonFields; end: number } | undefined {
  const fields: JsonFields = new Map();
  if (text.charCodeAt(from) !== OPEN) return undefined;
  let at = pastSpace(text, from + 1);
  if (text.charCodeAt(at) === CLOSE) return { fields, end: at + 1 };
  for (let count = 0; count < MAX_FIELDS; count += 1) {
    if (text.charCodeAt(at) !== QUOTE) return undefined;
    const nameEnd = pastValue(text, at);
    const name = nameEnd < 0 ? undefined : jsonValue(text.slice(at, nameEnd));
    if (typeof name !== "string") return undefined;
    at = pastSpace(text, nameEnd);
    if (text.charCodeAt(at) !== COLON) return undefined;
    const start = pastSpace(text, at + 1);
    const deeper = Object.hasOwn(within, name) && text.charCodeAt(start) === OPEN ? within[name] : undefined;
    const inner = deeper && objectAt(text, start, deeper);
    if (deeper && !inner) return undefined;
    const end = inner?.end ?? pastValue(text, start);
    if (end < 0) return undefined;
    fields.set(name, { start, end, ...(inner ? { fields: inner.fields } : {}) });
    at = pastSpace(text, end);
    const after = text.charCodeAt(at);
    if (after === CLOSE) return { fields, end: at + 1 };
    if (after !== COMMA) return undefined;
    at = pastSpace(text, at + 1);
  }
  return undefined;
}

/** The fields of the JSON object that `text` is, or undefined when it is not
 * one or cannot be read. */
export function jsonFields(text: string, within: Within = {}): JsonFields | undefined {
  const read = objectAt(text, pastSpace(text, 0), within);
  return read && pastSpace(text, read.end) === text.length ? read.fields : undefined;
}

/** Whether the text starts as a JSON object does. */
export const opensObject = (text: string) => text.charCodeAt(pastSpace(text, 0)) === OPEN;

/** The value a short text holds, or undefined when it is not JSON. */
export function jsonValue(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
