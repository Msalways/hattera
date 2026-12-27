// What one message from an engine asks of a connection (the app gateway).
// It names the message for the log, and later for the permission check, and
// refuses only what cannot be named: a list of messages, or a call that does
// not say what it calls. A method nobody here knows is passed on, and says so
// by its kind.
import type { JsonObject, JsonValue } from "../../shared/json.ts";
import { NEGOTIATED_TOOL_CALL_FIELDS, readMcpMessage } from "../mcp-frame.ts";

export type ConnectionAct =
  /** `name` is the tool, the resource's address or the prompt, as the engine wrote it. */
  | { kind: "tool" | "resource" | "prompt"; name: string }
  | { kind: "listing" | "handshake" | "notification" | "other" };

export type ConnectionMessage =
  | {
      ok: true;
      act: ConnectionAct;
      method: string;
      /** Undefined for a notification, which nobody answers. */
      id: JsonValue | undefined;
      /** To read. */
      params: JsonValue | undefined;
      /** To send on: the same, with every number as it was written. */
      exactParams: JsonValue | undefined;
    }
  /** `id` is null when there is no request to answer. */
  | { ok: false; id: JsonValue; code: number; message: string };

/** The methods that name what they use, and the field that names it. Their
 * params keep only the fields the protocol gives them, so a server that also
 * reads `Name` or `URI` cannot run something other than what is named here.
 * The last three fields belong to an answer the server asked for first. */
const ASKED_FOR = ["_meta", "inputResponses", "requestState"];
const NAMING: Readonly<Record<string, { kind: "tool" | "resource" | "prompt"; field: string; keeps: readonly string[] }>> = {
  "tools/call": { kind: "tool", field: "name", keeps: NEGOTIATED_TOOL_CALL_FIELDS },
  "resources/read": { kind: "resource", field: "uri", keeps: ["uri", ...ASKED_FOR] },
  "prompts/get": { kind: "prompt", field: "name", keeps: ["name", "arguments", ...ASKED_FOR] },
};
const LISTINGS: ReadonlySet<string> = new Set(["tools/list", "resources/list", "resources/templates/list", "prompts/list"]);
/** Opening a connection and keeping it: nothing of the app is read or changed. */
const HANDSHAKE: ReadonlySet<string> = new Set(["initialize", "server/discover", "ping"]);

export const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);

const only = (params: JsonObject, fields: readonly string[]): JsonObject =>
  Object.fromEntries(Object.entries(params).filter(([field]) => fields.includes(field)));

export function readConnectionMessage(text: string): ConnectionMessage {
  const read = readMcpMessage(text);
  if (read.kind === "unreadable") return { ok: false, id: null, code: -32700, message: "This is not JSON. Nothing was performed." };
  if (read.kind !== "request") {
    return { ok: false, id: null, code: -32600, message: "Not one JSON-RPC request. Hattera takes one request at a time, so nothing in this message was performed. Send each request on its own." };
  }
  const { method } = read.judged;
  let { params } = read.judged;
  let exactParams = read.exact.params;
  const id = read.exact.id ?? undefined;
  if (id === undefined) {
    if (method.startsWith("notifications/")) return { ok: true, act: { kind: "notification" }, method, id, params, exactParams };
    // Without an id nobody hears that a call failed or was refused.
    return { ok: false, id: null, code: -32600, message: "This request has no id, so it was not performed. Send it again with one." };
  }
  const naming = Object.hasOwn(NAMING, method) ? NAMING[method] : undefined;
  if (!naming) {
    const kind = LISTINGS.has(method) ? "listing" : HANDSHAKE.has(method) ? "handshake" : "other";
    return { ok: true, act: { kind }, method, id, params, exactParams };
  }
  const name = isObject(params) ? params[naming.field] : undefined;
  if (typeof name !== "string" || !name.trim()) {
    return { ok: false, id, code: -32602, message: `This request does not say which ${naming.kind} it is for, so it was not performed.` };
  }
  params = only(params as JsonObject, naming.keeps);
  exactParams = only(exactParams as JsonObject, naming.keeps);
  return { ok: true, act: { kind: naming.kind, name }, method, id, params, exactParams };
}
