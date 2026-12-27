// Reading one MCP message, for every place that judges a bot's message and
// then relays it.
//
// What such a place relays is exactly what it judged: the message rebuilt
// here from the fields it read. The bytes that arrived are never passed on,
// so the far end cannot read something in them that the judge did not: a key
// spelled in another letter case, a key given twice, a field nobody checks.
//
// Rebuilding never changes a value. JavaScript rounds an integer above 2^53
// when it parses one, so each message is read twice: `judged` holds ordinary
// values to check, and `exact` is the same message with every number JavaScript
// would write differently kept as the text it came in. Only `exact` is sent on.
// Both reads need Node 21 or later; Hattera requires 24.
import type { JsonObject, JsonValue } from "../shared/json.ts";

export type McpRequest = JsonObject & { jsonrpc: "2.0"; method: string };

/** What a tools/call may carry in `params`: the tool, its arguments, and the
 * protocol's own metadata (progress token, related task). */
export const TOOL_CALL_FIELDS: readonly string[] = ["name", "arguments", "_meta"];

/** The same for a server that negotiates its capabilities with the engine
 * itself: a call may also ask to run as a task (2025-11-25), or answer what
 * the server asked before it would finish (2026-07-28). */
export const NEGOTIATED_TOOL_CALL_FIELDS: readonly string[] = [...TOOL_CALL_FIELDS, "task", "inputResponses", "requestState"];

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);

function pick(source: JsonObject, fields: readonly string[]): JsonObject {
  const kept: [string, JsonValue][] = [];
  for (const field of fields) {
    if (Object.hasOwn(source, field) && source[field] !== undefined) kept.push([field, source[field]]);
  }
  return Object.fromEntries(kept);
}

/** JSON.parse and JSON.rawJSON as the runtime has them; TypeScript's library
 * does not describe either yet. */
const exactJson = JSON as unknown as {
  parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown;
  rawJSON(text: string): object;
  isRawJSON(value: unknown): value is { rawJSON: string };
};

/** Text that may hold a number JavaScript would write differently: sixteen
 * digits, a fraction, an exponent or a negative zero. */
const MAY_CHANGE = /\d{16}|\d[.eE]|-0/;

/** JSON.parse, except that a number JavaScript would write differently stays
 * its own source text. JSON.stringify writes such a value back unchanged. */
export function parseExact(text: string): unknown {
  if (!MAY_CHANGE.test(text)) return JSON.parse(text);
  return exactJson.parse(text, (_key, value, context) =>
    typeof value === "number" && context.source !== undefined && JSON.stringify(value) !== context.source
      ? exactJson.rawJSON(context.source) : value);
}

/** The ordinary value of an id read by parseExact, to compare ids by. */
export function idValue(id: unknown): unknown {
  return exactJson.isRawJSON(id) ? Number(id.rawJSON) : id;
}

/** An id as text, digit for digit; null for what is not an id. */
function idText(id: unknown): string | null {
  if (exactJson.isRawJSON(id)) return id.rawJSON;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
}

/** Whether a message can be the answer to a call: it has no method. One with
 * a method is the sender's own request or notification, and its id comes from
 * the sender's own numbering, so it may well equal the id of a call. */
export function isAnswer(message: { method?: unknown } | null | undefined): boolean {
  return (message?.method ?? undefined) === undefined;
}

/** Every message in a response body: one JSON message, a list of them, or an
 * event stream. An event's data may run over several lines and is read as one
 * text; a stream that leaves out the blank line between its events is read
 * line by line. */
function bodyMessages(body: string): unknown[] {
  const messages = (json: string): unknown[] => {
    const value = parseExact(json);
    return Array.isArray(value) ? value : [value];
  };
  const text = body.trim();
  if (text.startsWith("{") || text.startsWith("[")) return messages(text);
  return text.replace(/\r\n?/g, "\n").split(/\n{2,}/).flatMap((event) => {
    const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5));
    try {
      return messages(data.join("\n"));
    } catch {
      return data.flatMap((line) => {
        try {
          return messages(line);
        } catch {
          return [];
        }
      });
    }
  });
}

/** The answer to call `id` in the body a server sent back for it, under the
 * call's own id; null when there is none.
 *
 * Some servers write an id back as text, or a text id as a number. The body
 * belongs to this one call, so "7" is the answer to 7 when nothing answers
 * the id as it was sent.
 *
 * A server that could not read a call's id answers with an error that has no
 * id (JSON-RPC 2.0, section 5). The body belongs to this one call, so such an
 * error is its answer. No other message without the call's id is. */
export function readAnswer(body: string, id: unknown): JsonObject | null {
  if (id === undefined) return null;
  const sent = idText(id);
  const answers = bodyMessages(body).filter((message): message is JsonObject => isObject(message) && isAnswer(message));
  const answer = answers.findLast((message) => idValue(message.id) === idValue(id))
    ?? (sent === null ? undefined : answers.findLast((message) => idText(message.id) === sent))
    ?? answers.findLast((message) => (message.id ?? null) === null && isObject(message.error));
  return answer ? { ...answer, id: id as JsonValue } : null;
}

/** One message as one line of text. Some line readers also split on U+2028
 * and U+2029, which JSON.stringify leaves as they are, so both are escaped. */
export function mcpLine(message: unknown): string {
  return JSON.stringify(message).replace(/[\u2028\u2029]/g, (mark) => (mark === "\u2028" ? "\\u2028" : "\\u2029"));
}

export type McpMessage =
  | { kind: "request"; judged: McpRequest; exact: JsonObject }
  /** A client's answer to something the server asked. */
  | { kind: "response"; judged: JsonObject; exact: JsonObject }
  /** JSON, but not one message: a list (even of one), a bare value, an object
   * that is neither a request nor a response. */
  | { kind: "other"; received: unknown }
  | { kind: "unreadable" };

/** Read one message, rebuilt from the fields JSON-RPC defines. `callFields`
 * are the fields of a tools/call's params to keep; null keeps them all, for a
 * place that judges nothing about the call. */
export function readMcpMessage(text: string, callFields: readonly string[] | null = NEGOTIATED_TOOL_CALL_FIELDS): McpMessage {
  let received: unknown;
  let exact: unknown;
  try {
    received = JSON.parse(text);
    exact = parseExact(text);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isObject(received) || received.jsonrpc !== "2.0") return { kind: "other", received };
  const { id, method, params } = received;
  if (typeof method === "string") {
    if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") return { kind: "other", received };
    const rebuild = (source: JsonObject): JsonObject => {
      const request = pick(source, ["jsonrpc", "id", "method", "params"]);
      if (callFields && method === "tools/call" && isObject(params)) request.params = pick(source.params as JsonObject, callFields);
      return request;
    };
    return { kind: "request", judged: rebuild(received) as McpRequest, exact: rebuild(exact as JsonObject) };
  }
  if (method === undefined && (typeof id === "string" || typeof id === "number")
    && (Object.hasOwn(received, "result") || Object.hasOwn(received, "error"))) {
    const fields = ["jsonrpc", "id", "result", "error"];
    return { kind: "response", judged: pick(received, fields), exact: pick(exact as JsonObject, fields) };
  }
  return { kind: "other", received };
}

/** A method that is not tools/call or tools/list but reads as one once letter
 * case, spacing and punctuation are ignored. A gate that lets methods it does
 * not know through refuses these, so no spelling of a call goes unjudged. */
export function misspellsToolMethod(method: string): boolean {
  if (method === "tools/call" || method === "tools/list") return false;
  const letters = method.normalize("NFKC").toLowerCase().replace(/[^a-z]/g, "");
  return letters === "toolscall" || letters === "toolslist";
}
