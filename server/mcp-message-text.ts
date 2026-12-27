// The messages of an app's answer as text, for a process that only passes
// them on.
//
// As JavaScript values an answer of 32 MB can take a hundred times its size
// and hold the process up for seconds, depending on what is in it; as text it
// never takes more than a few times its size. So nothing large is parsed here:
// json-text.ts finds a message's fields, and what stands in them is checked by
// the grammar of JSON and stays the text it came in, every number as written.
import { idValue, parseExact } from "./mcp-frame.ts";
import { jsonFields, jsonValue, type JsonField } from "./connections/json-text.ts";

const QUOTE = 34, BACKSLASH = 92, COMMA = 44, COLON = 58, OPEN_LIST = 91, CLOSE_LIST = 93, OPEN = 123, CLOSE = 125;
/** Deeper than any real message. Many readers of JSON stop at this depth. */
const MAX_DEPTH = 1_000;
/** A number, true, false or null. */
const WORD = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/y;

function pastSpace(text: string, at: number): number {
  for (;; at += 1) {
    const code = text.charCodeAt(at);
    if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return at;
  }
}

function pastString(text: string, at: number): number {
  if (text.charCodeAt(at) !== QUOTE) return -1;
  for (let index = at + 1; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) return index + 1;
    if (code < 32) return -1;
    if (code !== BACKSLASH) continue;
    index += 1;
    const escaped = text[index] ?? "";
    if (escaped === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(index + 1, index + 5))) index += 4;
    else if (!escaped || !'"\\/bfnrt'.includes(escaped)) return -1;
  }
  return -1;
}

/** Past a field's name and its colon: where its value stands. */
function pastName(text: string, at: number): number {
  const end = pastString(text, at);
  const colon = end < 0 ? -1 : pastSpace(text, end);
  return text.charCodeAt(colon) === COLON ? pastSpace(text, colon + 1) : -1;
}

/** Where the JSON value that starts at `at` ends, or -1 when it is not one. */
function pastValue(text: string, at: number): number {
  /** The closing brackets still to come. */
  const open: number[] = [];
  for (;;) {
    const first = text.charCodeAt(at);
    if (first === OPEN || first === OPEN_LIST) {
      const close = first === OPEN ? CLOSE : CLOSE_LIST;
      at = pastSpace(text, at + 1);
      if (text.charCodeAt(at) !== close) {
        if (open.push(close) > MAX_DEPTH) return -1;
        if (close === CLOSE) at = pastName(text, at);
        if (at < 0) return -1;
        continue;
      }
      at += 1;
    } else if (first === QUOTE) at = pastString(text, at);
    else {
      WORD.lastIndex = at;
      at = WORD.test(text) ? WORD.lastIndex : -1;
    }
    if (at < 0) return -1;
    // A value has ended, and perhaps the ones it stands in with it.
    for (;;) {
      const close = open.at(-1);
      if (close === undefined) return at;
      at = pastSpace(text, at);
      const code = text.charCodeAt(at);
      if (code === COMMA) {
        at = pastSpace(text, at + 1);
        if (close === CLOSE) at = pastName(text, at);
        if (at < 0) return -1;
        break;
      }
      if (code !== close) return -1;
      open.pop();
      at += 1;
    }
  }
}

/** Whether the text is one JSON value, whole. */
export function isJson(text: string): boolean {
  const end = pastValue(text, pastSpace(text, 0));
  return end >= 0 && pastSpace(text, end) === text.length;
}

/** JSON text as one line. Outside a string a line end is only space between
 * two parts, and inside one JSON writes it as an escape. */
export function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]/g, (mark) => (mark === "\u2028" ? "\\u2028" : mark === "\u2029" ? "\\u2029" : " "));
}

/** Finished JSON text, to be put into a message as it is. A type of its own,
 * because a string is only a value to be written: nothing that was parsed out
 * of a message can be one of these, whatever it holds. */
export class JsonText {
  readonly #text: string;
  private constructor(text: string) { this.#text = text; }

  /** Undefined when the text is not one JSON value. */
  static of(text: string): JsonText | undefined {
    return isJson(text) ? new JsonText(oneLine(text)) : undefined;
  }

  /** The text of one of these, undefined for any other value. */
  static textOf(value: unknown): string | undefined {
    return typeof value === "object" && value !== null && #text in value ? value.#text : undefined;
  }
}

/** The texts of the objects in `text`: itself, or those in a list. Anything
 * else in a list is passed over, and a broken one holds none. */
function apart(text: string): string[] {
  if (!isJson(text)) return [];
  let at = pastSpace(text, 0);
  if (text.charCodeAt(at) !== OPEN_LIST) return [text];
  const messages: string[] = [];
  at = pastSpace(text, at + 1);
  while (text.charCodeAt(at) !== CLOSE_LIST) {
    const end = pastValue(text, at);
    if (text.charCodeAt(at) === OPEN) messages.push(text.slice(at, end));
    at = pastSpace(text, end);
    if (text.charCodeAt(at) === COMMA) at = pastSpace(text, at + 1);
  }
  return messages;
}

/** One message: what is short in it as values, what may be large as text. */
export interface TextMessage {
  /** The whole message. */
  line?: string;
  id?: unknown;
  method?: unknown;
  result?: string;
  error?: { code?: unknown; message?: unknown };
}

/** The messages `text` holds, none when it is not JSON. */
export function textMessages(text: string): TextMessage[] {
  return apart(text).flatMap((one) => {
    const fields = jsonFields(one, { error: {} });
    if (!fields) return [];
    const raw = (field: JsonField | undefined) => field && one.slice(field.start, field.end);
    // Only a word or a number is built; an object or a list is neither.
    const word = (field: JsonField | undefined) => {
      const value = raw(field);
      return value === undefined ? undefined : /^[[{]/.test(value) ? {} : parseExact(value);
    };
    const [method, result, error] = [word(fields.get("method")), raw(fields.get("result")), fields.get("error")];
    const id = word(fields.get("id"));
    return [{
      ...(id === undefined ? {} : { id }),
      ...(method === undefined ? {} : { method, line: oneLine(one) }),
      ...(result === undefined ? {} : { result: oneLine(result) }),
      ...(error === undefined ? {} : { error: { code: idValue(word(error.fields?.get("code"))), message: word(error.fields?.get("message")) } }),
    }];
  });
}

/** A short text among the fields of the object that `text` is. */
export function textField(text: string, name: string): string | undefined {
  const field = jsonFields(text)?.get(name);
  const value = field && text[field.start] === '"' ? jsonValue(text.slice(field.start, field.end)) : undefined;
  return typeof value === "string" ? value : undefined;
}
