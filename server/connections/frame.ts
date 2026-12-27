// What one message from an engine asks of a connection (the app gateway).
// It names the message for the log, and later for the permission check, and
// refuses only what cannot be named (a list of messages, or a call that does
// not say what it calls) and the question for a newer protocol, which Hattera
// answers itself. A method nobody here knows is passed on, and says so by its
// kind.
//
// Nothing is parsed but the few short values read here (json-text.ts says
// why), so what is sent on is the engine's own text, every number as written.
import { NEGOTIATED_TOOL_CALL_FIELDS } from "../mcp-frame.ts";
import { jsonFields, jsonValue, opensObject, type JsonField } from "./json-text.ts";

export type ConnectionAct =
  /** `name` is the tool, the resource's address or the prompt, as the engine wrote it. */
  | { kind: "tool" | "resource" | "prompt"; name: string }
  | { kind: "listing" | "handshake" | "notification" | "other" };

export interface AcceptedMessage {
  ok: true;
  act: ConnectionAct;
  method: string;
  /** JSON text, to answer with. Undefined for a notification, which nobody answers. */
  id: string | undefined;
  /** JSON text, to send on. */
  params: string | undefined;
  /** For "notifications/cancelled": the id of the request it is about, to compare by. */
  cancels: string | undefined;
  /** The client's own progress token as JSON text, and the params with another in its place. */
  progress: { token: string; paramsWith(token: string): string } | undefined;
}
export type ConnectionMessage =
  | AcceptedMessage
  /** `id` is JSON text, "null" when there is no request to answer. */
  | { ok: false; id: string; code: number; message: string };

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
const HANDSHAKE: ReadonlySet<string> = new Set(["initialize", "ping"]);
/** What a client asks first to learn whether a server speaks the protocol of
 * 2026-07-28. This connection speaks the one before, whatever the app does, so
 * the app's own answer would have the client speak what nobody here can. */
const NEWER_PROTOCOL = "server/discover";

/** Whether JSON text is a string or a number, whole: what a request id and a
 * progress token may be, and so what is put into a message as it came. */
const isId = (text: string) => /^["\d-]/.test(text) && jsonValue(text) !== undefined;

/** A request id to compare by: 1 and "1" are two ids. */
export function requestKey(id: string): string {
  const value = jsonValue(id);
  return `${typeof value}:${String(value)}`;
}

const refused = (id: string, code: number, message: string): ConnectionMessage => ({ ok: false, id, code, message });

export function readConnectionMessage(text: string): ConnectionMessage {
  const whole = jsonFields(text, { params: { _meta: {} } });
  if (!whole && opensObject(text)) return refused("null", -32700, "This is not a message Hattera can read. Nothing was performed.");
  const raw = (field: JsonField | undefined) => field && text.slice(field.start, field.end);
  const string = (field: JsonField | undefined) => {
    if (!field || text[field.start] !== '"') return undefined;
    const value = jsonValue(raw(field)!);
    return typeof value === "string" ? value : undefined;
  };
  const method = string(whole?.get("method"));
  const given = raw(whole?.get("id")) ?? "null";
  const id = given === "null" ? undefined : given;
  if (!whole || method === undefined || string(whole.get("jsonrpc")) !== "2.0" || (id !== undefined && !isId(id))) {
    return refused("null", -32600, "Not one JSON-RPC request. Hattera takes one request at a time, so nothing in this message was performed. Send each request on its own.");
  }
  const params = whole.get("params");
  const accept = (act: ConnectionAct, sent: string | undefined): AcceptedMessage => ({ ok: true, act, method, id, params: sent, cancels: undefined, progress: undefined });
  if (id === undefined) {
    // Without an id nobody hears that a call failed or was refused.
    if (!method.startsWith("notifications/")) return refused("null", -32600, "This request has no id, so it was not performed. Send it again with one.");
    const about = method === "notifications/cancelled" ? raw(params?.fields?.get("requestId")) : undefined;
    return { ...accept({ kind: "notification" }, raw(params)), cancels: about && isId(about) ? requestKey(about) : undefined };
  }

  if (method === NEWER_PROTOCOL) return refused(id, -32601, "Method not found. This connection speaks the protocol of 2025-06-18: open it with initialize.");

  // A string or a number, by the protocol. Anything else is no token of ours to
  // replace: it goes on inside the params, and is checked there.
  const asked = params?.fields?.get("_meta")?.fields?.get("progressToken");
  const token = asked && isId(raw(asked)!) ? asked : undefined;
  /** The params to send on, with another progress token when one is given. */
  let paramsWith: (token?: string) => string | undefined;
  let act: ConnectionAct;
  const naming = Object.hasOwn(NAMING, method) ? NAMING[method] : undefined;
  const spliced = (field: JsonField, other: string | undefined) =>
    other !== undefined && token && field.start <= token.start && token.end <= field.end
      ? text.slice(field.start, token.start) + other + text.slice(token.end, field.end) : raw(field)!;
  if (naming) {
    const name = string(params?.fields?.get(naming.field));
    if (!name?.trim()) return refused(id, -32602, `This request does not say which ${naming.kind} it is for, so it was not performed.`);
    act = { kind: naming.kind, name };
    paramsWith = (other) => `{${naming.keeps.flatMap((field) => {
      const value = params!.fields!.get(field);
      return value ? [`"${field}":${spliced(value, other)}`] : [];
    }).join(",")}}`;
  } else {
    act = { kind: LISTINGS.has(method) ? "listing" : HANDSHAKE.has(method) ? "handshake" : "other" };
    paramsWith = (other) => params && spliced(params, other);
  }
  return {
    ...accept(act, paramsWith()),
    progress: token && { token: raw(token)!, paramsWith: (other) => paramsWith(JSON.stringify(other))! },
  };
}

/** A notification from the app: its method, and for progress the token it is
 * about with the line that has the client's own token in its place. */
export function readNotification(line: string): { method: string; progress?: { token: unknown; lineWith(token: string): string } } | undefined {
  const whole = jsonFields(line, { params: {} });
  const field = whole?.get("method");
  const method = field && jsonValue(line.slice(field.start, field.end));
  if (typeof method !== "string") return undefined;
  if (method !== "notifications/progress") return { method };
  const token = whole!.get("params")?.fields?.get("progressToken");
  if (!token) return { method };
  return {
    method,
    progress: {
      token: line[token.start] === '"' ? jsonValue(line.slice(token.start, token.end)) : undefined,
      lineWith: (own) => line.slice(0, token.start) + own + line.slice(token.end),
    },
  };
}

/** Whether a tool's answer, as JSON text, says that the tool failed. */
export function toolFailed(result: string): boolean {
  // An answer that never mentions it is not read at all.
  if (!result.includes('"isError"')) return false;
  const said = jsonFields(result)?.get("isError");
  return said !== undefined && result.slice(said.start, said.end) === "true";
}
