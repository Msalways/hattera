// Reading one MCP message, for every place that judges a bot's message and
// then relays it.
//
// What such a place relays is exactly what it judged: the message rebuilt
// here from the fields it read. The bytes that arrived are never passed on,
// so the far end cannot read something in them that the judge did not: a key
// spelled in another letter case, a key given twice, a field nobody checks.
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

/** The one request or notification in a parsed body, rebuilt from the fields
 * JSON-RPC defines, or null when the body is anything else: a list (even of
 * one), a bare value, a response, an object that is no request. */
export function mcpRequestFrom(body: unknown, callFields: readonly string[] = NEGOTIATED_TOOL_CALL_FIELDS): McpRequest | null {
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return null;
  const { id } = body;
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") return null;
  const request = pick(body, ["jsonrpc", "id", "method", "params"]);
  if (body.method === "tools/call" && isObject(request.params)) request.params = pick(request.params, callFields);
  return request as McpRequest;
}

/** A client's answer to something the server asked, rebuilt the same way, or
 * null when the body is not one. */
export function mcpResponseFrom(body: unknown): JsonObject | null {
  if (!isObject(body) || body.jsonrpc !== "2.0" || body.method !== undefined) return null;
  if (typeof body.id !== "string" && typeof body.id !== "number") return null;
  if (!Object.hasOwn(body, "result") && !Object.hasOwn(body, "error")) return null;
  return pick(body, ["jsonrpc", "id", "result", "error"]);
}

/** A method that is not tools/call or tools/list but reads as one once letter
 * case, spacing and punctuation are ignored. A gate that lets methods it does
 * not know through refuses these, so no spelling of a call goes unjudged. */
export function misspellsToolMethod(method: string): boolean {
  if (method === "tools/call" || method === "tools/list") return false;
  const letters = method.normalize("NFKC").toLowerCase().replace(/[^a-z]/g, "");
  return letters === "toolscall" || letters === "toolslist";
}
