// /api/internal/connections/<name>: one connected app as an MCP server, over
// streamable HTTP, for the engine of the turn that calls. The engine holds this
// address and its turn's bearer; the app's own address and sign-in stay with
// the connection's helper (ConnectionHelpers).
//
// - Every answer is an event stream that starts at once and carries a comment
//   every few seconds, so no client's limit on waiting or silence ends a long
//   call.
// - An answer cannot be fetched again later, so a client that goes away cancels
//   its call.
// - A failure of the app is a JSON-RPC error inside the answer, never an HTTP
//   status: a 401 from here would send an engine to sign in to Hattera.
// - Several clients of one conversation (an engine started again, a helper
//   agent) share the conversation's one session with the app. Each has its own
//   MCP session id here, and progress tokens are made unique on the way out.
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import type { JsonObject, JsonValue } from "../../shared/json.ts";
import type { ConnectionCallLog, ConnectionOutcome } from "../connections/call-log.ts";
import { isObject, readConnectionMessage, type ConnectionMessage } from "../connections/frame.ts";
import { ConnectionCallError, type ConnectionCaller, type ConnectionHelpers, type ConnectionSession } from "../connections/types.ts";
import { idValue, mcpLine, parseExact } from "../mcp-frame.ts";
import { PASS, type InternalProtocolContext, type InternalProtocolHandler } from "./table.ts";

export interface ConnectionRoutesDeps {
  helpers: ConnectionHelpers;
  log: ConnectionCallLog;
  /** Whether this bot, in this conversation, has this connection now. The name
   * comes from the path, so nothing else has checked it. */
  hasConnection(connection: string, caller: ConnectionCaller): boolean;
  keepAliveMs?: number;
}

const PATH = /^\/api\/internal\/connections\/([a-z][a-z0-9_-]{0,31})$/;
/** As much as an app may answer (MAX_REMOTE_MCP_BYTES): a file a bot can read
 * from one app it can send to another. No engine's calls were limited before. */
export const MAX_CALL_BYTES = 32 * 1024 * 1024;
/** Below the shortest limit on silence known for an engine (a minute to begin,
 * five minutes in between). */
const KEEP_ALIVE_MS = 15_000;
/** Clients remembered at once; beyond it the one unused for longest is forgotten. */
const MAX_CLIENTS = 1_000;
/** Notices kept for a client that has no stream open. */
const MAX_HELD = 100;
/** Unread bytes after which a client gets no more notifications. */
const MAX_UNREAD = 32 * 1024 * 1024;

interface Call {
  requestId: string;
  abort: AbortController;
  res: ServerResponse;
  /** The client's own progress token, put back on the way in. */
  progressToken: JsonValue | undefined;
}

interface Client {
  key: string;
  conversation: Conversation;
  calls: Set<Call>;
  /** The stream the client opened with GET, for what no call asked for. */
  stream: ServerResponse | undefined;
  /** What changed at the app while the client could not be told. */
  held: Set<string>;
  /** Whether its latest request would still be let in. */
  current(): boolean;
}

/** One bot in one conversation with one connection. */
interface Conversation {
  key: string;
  clients: Set<Client>;
  session: ConnectionSession | undefined;
  stopListening: (() => void) | undefined;
  /** Calls by the progress token the app was given. */
  progress: Map<string, Call>;
}

const open = (res: ServerResponse) => !res.writableEnded && !res.destroyed;

function startStream(res: ServerResponse, keepAliveMs: number, sessionId?: string): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", ...(sessionId ? { "mcp-session-id": sessionId } : {}) });
  res.write(": open\n\n");
  if (res.destroyed) return;
  const timer = setInterval(() => { if (open(res)) res.write(": waiting\n\n"); }, keepAliveMs);
  res.once("close", () => clearInterval(timer));
}

/** One JSON-RPC message as an event, on one line. A line break in JSON is only
 * ever space between its parts; the two marks some readers also break at stand
 * inside a string, and are written as escapes there (mcpLine does the same). */
function send(res: ServerResponse, json: string): void {
  if (!open(res)) return;
  const line = json.replace(/[\r\n]+/g, " ").replace(/[\u2028\u2029]/g, (mark) => (mark === "\u2028" ? "\\u2028" : "\\u2029"));
  res.write(`data: ${line}\n\n`);
}

const holds = (check: () => void) => () => {
  try { check(); return true; } catch { return false; }
};

const answerText = (id: JsonValue, resultJson: string) => `{"jsonrpc":"2.0","id":${mcpLine(id)},"result":${resultJson}}`;
const errorFrame = (id: JsonValue, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

/** Whether a tool's answer says that the tool failed. Read only when it can
 * say so: an answer may be tens of megabytes. */
function toolFailed(resultJson: string): boolean {
  if (!/"isError"\s*:\s*true/.test(resultJson)) return false;
  try { return (JSON.parse(resultJson) as { isError?: unknown } | null)?.isError === true; }
  catch { return false; }
}

/** What the caller is told. Only a ConnectionCallError's words are known to be
 * free of an address or a key. */
function failureOf(error: unknown): ConnectionCallError {
  if (error instanceof ConnectionCallError) return error;
  console.error(`[connections] a call failed without a reason of its own (${error instanceof Error ? error.name : typeof error})`);
  return new ConnectionCallError("outcome-unknown", -32603, "Hattera could not complete this call. It may or may not have reached the app, so check before you repeat it.");
}

export function createConnectionRoutes(deps: ConnectionRoutesDeps): InternalProtocolHandler {
  const keepAliveMs = deps.keepAliveMs ?? KEEP_ALIVE_MS;
  /** By MCP session id, or by conversation for a client that has none; the
   * one used last is last. */
  const clients = new Map<string, Client>();
  const conversations = new Map<string, Conversation>();
  let tokens = 0;

  function remember(key: string, conversationKey: string): Client {
    let conversation = conversations.get(conversationKey);
    if (!conversation) {
      conversation = { key: conversationKey, clients: new Set(), session: undefined, stopListening: undefined, progress: new Map() };
      conversations.set(conversationKey, conversation);
    }
    const client: Client = { key, conversation, calls: new Set(), stream: undefined, held: new Set(), current: () => false };
    conversation.clients.add(client);
    clients.set(key, client);
    if (clients.size > MAX_CLIENTS) {
      for (const old of clients.values()) {
        if (old === client || old.calls.size || old.stream) continue;
        forget(old);
        break;
      }
    }
    return client;
  }

  /** The client is gone; with a conversation's last one goes its session. */
  function forget(client: Client): void {
    const { conversation } = client;
    clients.delete(client.key);
    conversation.clients.delete(client);
    for (const call of client.calls) call.abort.abort();
    client.stream?.end();
    if (conversation.clients.size || conversations.get(conversation.key) !== conversation) return;
    conversations.delete(conversation.key);
    conversation.stopListening?.();
    conversation.session?.close().catch(() => { /* the helper ends a session nobody uses */ });
  }

  async function sessionFor(conversation: Conversation, connection: string, caller: ConnectionCaller): Promise<ConnectionSession> {
    const session = await deps.helpers.session(connection, caller);
    if (conversation.session !== session) {
      conversation.stopListening?.();
      conversation.session = session;
      conversation.stopListening = session.onNotification((line) => fromApp(conversation, line));
    }
    return session;
  }

  function fromApp(conversation: Conversation, line: string): void {
    let message: unknown;
    try { message = parseExact(line); } catch { return; }
    if (!isObject(message) || typeof message.method !== "string") return;
    const { method, params } = message;
    if (method === "notifications/progress") {
      const call = isObject(params) && typeof params.progressToken === "string" ? conversation.progress.get(params.progressToken) : undefined;
      if (call && call.res.writableLength < MAX_UNREAD) {
        send(call.res, mcpLine({ ...message, params: { ...(params as JsonObject), progressToken: call.progressToken } }));
      }
      return;
    }
    // A notice of a change is still true later, so it waits for the client.
    const waits = method.endsWith("/list_changed") || method === "notifications/resources/updated";
    for (const client of conversation.clients) {
      const stream = streamOf(client);
      if (stream) { if (stream.writableLength < MAX_UNREAD) send(stream, mcpLine(message)); }
      else if (waits && client.held.size < MAX_HELD) client.held.add(mcpLine(message));
    }
  }

  /** Where the client can be told something now: its own stream, else the
   * answer to one of its calls. None once its turn is over. */
  function streamOf(client: Client): ServerResponse | undefined {
    if (!client.current()) return undefined;
    return [client.stream, ...[...client.calls].map((call) => call.res)].find((res) => res && open(res));
  }

  function tellHeld(client: Client): void {
    const stream = client.held.size ? streamOf(client) : undefined;
    if (!stream) return;
    for (const line of client.held) send(stream, line);
    client.held.clear();
  }

  async function call(ctx: InternalProtocolContext, client: Client, connection: string, caller: ConnectionCaller,
    message: Extract<ConnectionMessage, { ok: true }>, id: JsonValue, sentBytes: number, requireAllowed: () => void): Promise<void> {
    const { res } = ctx;
    if (res.destroyed) return;
    const { conversation } = client;
    const opening = message.method === "initialize";
    const abort = new AbortController();
    const entry: Call = { requestId: requestKey(id), abort, res, progressToken: undefined };
    let params = message.exactParams;
    let token: string | undefined;
    const meta = isObject(params) ? params._meta : undefined;
    if (isObject(params) && isObject(meta) && meta.progressToken !== undefined) {
      token = `hattera-${++tokens}`;
      entry.progressToken = meta.progressToken;
      params = { ...params, _meta: { ...meta, progressToken: token } };
      conversation.progress.set(token, entry);
    }
    client.calls.add(entry);
    res.once("close", () => { if (!res.writableFinished) abort.abort(); });
    startStream(res, keepAliveMs, opening ? client.key : undefined);
    tellHeld(client);
    const finish = deps.log.begin({ caller, connection, act: message.act, method: message.method, sentBytes });
    let outcome: ConnectionOutcome;
    let received: number | undefined;
    try {
      const session = await sessionFor(conversation, connection, caller);
      // Opening may have taken long: neither a cancelled call nor one whose
      // turn is over goes out.
      if (abort.signal.aborted) throw new ConnectionCallError("cancelled", -32800, "This call was cancelled before it was sent.");
      try { requireAllowed(); }
      catch { throw new ConnectionCallError("cancelled", -32603, "This call was not sent: the turn it belongs to is over, or the bot no longer has this connection."); }
      const result = await session.request(message.method, params === undefined ? undefined : mcpLine(params), abort.signal);
      outcome = message.act.kind === "tool" && toolFailed(result) ? "tool-error" : "ok";
      received = Buffer.byteLength(result);
      send(res, answerText(id, result));
    } catch (error) {
      const failure = failureOf(error);
      outcome = failure.kind;
      // A cancelled request gets no answer (the protocol's rule).
      if (!abort.signal.aborted) send(res, mcpLine(errorFrame(id, failure.code, failure.message)));
      if (opening) forget(client);
    } finally {
      client.calls.delete(entry);
      if (token) conversation.progress.delete(token);
      if (open(res)) res.end();
    }
    finish(outcome, received);
  }

  async function post(ctx: InternalProtocolContext, connection: string, caller: ConnectionCaller, find: () => Client | undefined, conversationKey: string, requireAllowed: () => void): Promise<void> {
    const { res, json } = ctx;
    const refuse = (status: number, id: JsonValue, code: number, text: string) => json(res, status, errorFrame(id, code, text));
    let text: string;
    try {
      text = await ctx.readText(MAX_CALL_BYTES);
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 413) return refuse(413, null, -32600, `This message is larger than ${MAX_CALL_BYTES / 1024 / 1024} MB, so nothing in it was performed.`);
      if (status === 400) return refuse(400, null, -32700, "This is not JSON. Nothing was performed.");
      throw error;
    }
    const message = readConnectionMessage(text);
    // A request is answered by its id; without one only the status can say it.
    if (!message.ok) return refuse(message.id === null ? 400 : 200, message.id, message.code, message.message);
    requireAllowed();
    const opening = message.method === "initialize" && message.id !== undefined;
    const client = opening ? remember(randomUUID(), conversationKey) : find();
    if (!client) return refuse(404, message.id ?? null, -32001, "Session not found");
    client.current = holds(requireAllowed);
    if (message.id !== undefined) return call(ctx, client, connection, caller, message, message.id, Buffer.byteLength(text), requireAllowed);

    if (message.method === "notifications/cancelled") {
      // The app knows the call by another id, so its helper tells it. Without
      // a session id nobody can say whose call this is.
      const cancelled = isObject(message.params) && client.key !== conversationKey ? message.params.requestId : undefined;
      if (cancelled !== undefined) for (const entry of client.calls) if (entry.requestId === requestKey(cancelled)) entry.abort.abort();
    } else {
      let session: ConnectionSession;
      try { session = await sessionFor(client.conversation, connection, caller); }
      catch (error) {
        const failure = failureOf(error);
        return refuse(503, null, failure.code, failure.message);
      }
      requireAllowed();
      // Not waited for: a notification has no answer that could carry a failure.
      session.notify(message.method, message.exactParams === undefined ? undefined : mcpLine(message.exactParams)).catch(() => {});
    }
    res.writeHead(202).end();
  }

  return async (ctx) => {
    const { req, res, path, method, json, sender, threadId } = ctx;
    const connection = PATH.exec(path)?.[1];
    if (!connection) return PASS;
    const caller: ConnectionCaller = { botId: sender.id, threadId };
    const requireAllowed = () => {
      ctx.requireActive();
      if (!deps.hasConnection(connection, caller)) throw Object.assign(new Error("this bot does not have this connection"), { status: 403 });
    };
    requireAllowed();
    const conversationKey = JSON.stringify([connection, caller.botId, caller.threadId]);
    const header = req.headers["mcp-session-id"];
    const sessionId = typeof header === "string" ? header : undefined;
    /** The client that sent this, moved to last. One without a session id is
     * let in as well: the header is the server's to demand, and newer
     * revisions of the protocol have none. */
    const find = (): Client | undefined => {
      const client = clients.get(sessionId ?? conversationKey) ?? (sessionId === undefined ? remember(conversationKey, conversationKey) : undefined);
      // Another bot's or conversation's session is as unknown as none.
      if (client?.conversation.key !== conversationKey) return undefined;
      clients.delete(client.key);
      clients.set(client.key, client);
      return client;
    };
    if (method === "POST") return post(ctx, connection, caller, find, conversationKey, requireAllowed);
    if (method === "GET") {
      const client = find();
      if (!client) return json(res, 404, errorFrame(null, -32001, "Session not found"));
      client.current = holds(requireAllowed);
      // One stream per client: a second one means the first is lost to it.
      client.stream?.end();
      client.stream = res;
      res.once("close", () => { if (client.stream === res) client.stream = undefined; });
      startStream(res, keepAliveMs);
      tellHeld(client);
      return;
    }
    if (method === "DELETE") {
      const client = sessionId === undefined ? undefined : find();
      if (!client) return json(res, sessionId === undefined ? 400 : 404, errorFrame(null, -32001, "Session not found"));
      forget(client);
      res.writeHead(204).end();
      return;
    }
    res.setHeader("allow", "GET, POST, DELETE");
    return json(res, 405, { error: `${method} is not supported on ${path}` });
  };
}

/** A request id to compare by: 1 and "1" are two ids. */
function requestKey(id: unknown): string {
  const value = idValue(id);
  return `${typeof value}:${String(value)}`;
}
