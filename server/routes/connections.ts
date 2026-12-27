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
// - A session id is only a label: the bearer decides who calls, and the helper
//   holds the app's session. So a client that was forgotten is known again by
//   its next message, and is never told that its session is gone: Hattera's own
//   client could not go on after that.
// - Nothing here parses a message or an answer (json-text.ts says why).
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import type { ConnectionCallLog, ConnectionOutcome } from "../connections/call-log.ts";
import { readConnectionMessage, readNotification, requestKey, toolFailed, type AcceptedMessage } from "../connections/frame.ts";
import { BUDGET_HEADER, CHANGED, CHANGED_CODE, ConnectionCallError, EDITION_HEADER, NOT_PERFORMED_CODE, NOT_PERFORMED_HEADER, OUTCOME_UNKNOWN_CODE, TAKEN, type ConnectionCaller, type ConnectionFailure, type ConnectionHelpers, type ConnectionSession } from "../connections/types.ts";
import { PASS, type InternalRouteContext, type InternalRouteHandler } from "./table.ts";

export interface ConnectionRoutesDeps {
  helpers: ConnectionHelpers;
  log: ConnectionCallLog;
  /** Whether this bot, in this conversation, has this connection now. The name
   * comes from the path, so nothing else has checked it. */
  hasConnection(connection: string, caller: ConnectionCaller): boolean;
  /** The connection's edition now (EDITION_HEADER). */
  edition(connection: string): string;
  /** An engine asked the app for its tools and got none. */
  unlisted?(connection: string, caller: ConnectionCaller): void;
  keepAliveMs?: number;
  now?: () => number;
}

const PATH = /^\/api\/internal\/connections\/([a-z][a-z0-9_-]{0,31})$/;
/** As much as an app may answer (MAX_REMOTE_MCP_BYTES): a file a bot can read
 * from one app it can send to another. No engine's calls were limited before. */
export const MAX_CALL_BYTES = 32 * 1024 * 1024;
/** What one conversation's calls to one connection may hold here at once. */
const MAX_WAITING_BYTES = 2 * MAX_CALL_BYTES;
/** Below the shortest limit on silence known for an engine (a minute to begin,
 * five minutes in between). */
const KEEP_ALIVE_MS = 15_000;
/** Clients of one conversation with one connection: its engine, the agents that
 * one starts, and those of engines that were killed and never said goodbye. */
export const MAX_CLIENTS = 32;
/** A client without a call or a stream for this long is forgotten. So what is
 * remembered is bounded by the conversations of the last hour. */
export const FORGET_MS = 60 * 60_000;
/** Notices kept for a client that has no stream open, and how long one may be. */
const MAX_HELD = 100;
const MAX_HELD_CHARS = 4_096;
/** Unread bytes after which a client gets no more notifications. */
const MAX_UNREAD = 32 * 1024 * 1024;

/** Hattera's own words to a bot, with their code. */
type Refusal = [code: number, words: string];
const GATEWAY_CODES = [CHANGED_CODE, NOT_PERFORMED_CODE, OUTCOME_UNKNOWN_CODE];
/** The code of a failure whose words are Hattera's. */
const CODES: Partial<Record<ConnectionFailure, number>> = {
  "outcome-unknown": OUTCOME_UNKNOWN_CODE, unavailable: NOT_PERFORMED_CODE, credentials: NOT_PERFORMED_CODE,
};

interface Call {
  requestId: string;
  abort: AbortController;
  res: ServerResponse;
  /** The client's own progress token as JSON text, put back on the way in. */
  progressToken: string | undefined;
}

interface Client {
  /** Undefined for one that uses no session id. */
  id: string | undefined;
  calls: Set<Call>;
  /** The stream the client opened with GET, for what no call asked for. */
  stream: ServerResponse | undefined;
  /** What changed at the app while the client could not be told. */
  held: Set<string>;
  /** Whether its latest request would still be let in. */
  current(): boolean;
  used: number;
}

/** One bot in one conversation with one connection. */
interface Conversation {
  key: string;
  /** By session id; the one used last is last. */
  clients: Map<string | undefined, Client>;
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
 * inside a string, and are written as escapes there (mcpLine does the same).
 * The helper sends one line without either, so this is rarely more than a look. */
function send(res: ServerResponse, json: string): void {
  if (!open(res)) return;
  const line = !/[\r\n\u2028\u2029]/.test(json) ? json
    : json.replace(/[\r\n]+/g, " ").replace(/[\u2028\u2029]/g, (mark) => (mark === "\u2028" ? "\\u2028" : "\\u2029"));
  res.write(`data: ${line}\n\n`);
}

const TOO_MANY = `${MAX_CLIENTS} clients of this conversation are using this app at once, so this was not performed. Send it again when one of them has ended.`;

/** One conversation's calls already hold MAX_WAITING_BYTES. */
class TooMuch extends Error {}

const holds = (check: () => void) => () => {
  try { check(); return true; } catch { return false; }
};

/** `id` is JSON text. */
const errorText = (id: string, code: number, message: string) => `{"jsonrpc":"2.0","id":${id},"error":${JSON.stringify({ code, message })}}`;

/** Marks the answer that follows, unless it is a success, as Hattera's own. */
export function notPerformed(res: ServerResponse, words: string): void {
  if (!res.headersSent) res.setHeader(NOT_PERFORMED_HEADER, encodeURIComponent(words));
}

function refuse(res: ServerResponse, status: number, id: string, code: number, message: string): void {
  if (status !== 200) notPerformed(res, message);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(errorText(id, code, message));
}

/** What the caller is told. Only a ConnectionCallError's words are known to be
 * free of an address or a key. */
function failureOf(error: unknown): ConnectionCallError {
  if (error instanceof ConnectionCallError) return error;
  console.error(`[connections] a call failed without a reason of its own (${error instanceof Error ? error.name : typeof error})`);
  return new ConnectionCallError("outcome-unknown", -32603, "Hattera could not complete this call. It may or may not have reached the app, so check before you repeat it.");
}

export function createConnectionRoutes(deps: ConnectionRoutesDeps): InternalRouteHandler {
  const keepAliveMs = deps.keepAliveMs ?? KEEP_ALIVE_MS;
  const now = deps.now ?? Date.now;
  const conversations = new Map<string, Conversation>();
  /** Bytes of the calls each conversation has under way. */
  const waiting = new Map<string, number>();
  let tokens = 0;

  const unused = (client: Client) => !client.calls.size && !client.stream;

  /** The client with this session id, known from now on. Undefined when the
   * conversation has as many as it may and every one is in use. */
  function clientFor(key: string, id: string | undefined): Client | undefined {
    const conversation = conversations.get(key) ?? { key, clients: new Map(), session: undefined, stopListening: undefined, progress: new Map() };
    let client = conversation.clients.get(id);
    if (!client) {
      forgetOld();
      if (conversation.clients.size >= MAX_CLIENTS) {
        // Never another conversation's.
        const oldest = [...conversation.clients.values()].find(unused);
        if (!oldest) return undefined;
        conversation.clients.delete(oldest.id);
      }
      client = { id, calls: new Set(), stream: undefined, held: new Set(), current: () => false, used: 0 };
    }
    client.used = now();
    conversation.clients.delete(id);
    conversation.clients.set(id, client);
    conversations.set(key, conversation);
    return client;
  }

  function forgetOld(): void {
    const before = now() - FORGET_MS;
    for (const conversation of conversations.values()) {
      for (const client of conversation.clients.values()) if (unused(client) && client.used < before) forget(conversation, client);
    }
  }

  /** The client is gone; with a conversation's last one goes its session. */
  function forget(conversation: Conversation, client: Client): void {
    if (conversation.clients.get(client.id) !== client) return;
    conversation.clients.delete(client.id);
    for (const call of client.calls) call.abort.abort();
    client.stream?.end();
    if (conversation.clients.size) return;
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
    const message = readNotification(line);
    if (!message) return;
    const { method, progress } = message;
    if (method === "notifications/progress") {
      const call = typeof progress?.token === "string" ? conversation.progress.get(progress.token) : undefined;
      if (call?.progressToken !== undefined && call.res.writableLength < MAX_UNREAD) send(call.res, progress!.lineWith(call.progressToken));
      return;
    }
    // A notice of a change is still true later, so it waits for the client.
    const waits = line.length <= MAX_HELD_CHARS && (method.endsWith("/list_changed") || method === "notifications/resources/updated");
    for (const client of conversation.clients.values()) {
      const stream = streamOf(client);
      if (stream) { if (stream.writableLength < MAX_UNREAD) send(stream, line); }
      else if (waits && client.held.size < MAX_HELD) client.held.add(line);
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

  async function call(res: ServerResponse, conversation: Conversation, client: Client, connection: string, caller: ConnectionCaller,
    message: AcceptedMessage, id: string, sentBytes: number, allowed: () => boolean, refusal: () => Refusal | undefined, budget: number): Promise<void> {
    if (res.destroyed) return;
    const opening = message.method === "initialize";
    const abort = new AbortController();
    const entry: Call = { requestId: requestKey(id), abort, res, progressToken: message.progress?.token };
    const token = message.progress && `hattera-${++tokens}`;
    if (token) conversation.progress.set(token, entry);
    client.calls.add(entry);
    res.once("close", () => { if (!res.writableFinished) abort.abort(); });
    startStream(res, keepAliveMs, opening ? client.id : undefined);
    tellHeld(client);
    const finish = deps.log.begin({ caller, connection, act: message.act, method: message.method, sentBytes });
    let outcome: ConnectionOutcome;
    let received: number | undefined;
    // Asked by the helper when the call would leave for the app. Everything
    // before that may take long, a helper's start and a new sign-in among it.
    let stopped = false;
    const mayLeave = () => {
      stopped = !allowed();
      return !stopped;
    };
    try {
      const session = await sessionFor(conversation, connection, caller);
      const result = await session.request(message.method, token ? message.progress!.paramsWith(token) : message.params, abort.signal, mayLeave, budget);
      outcome = message.act.kind === "tool" && toolFailed(result) ? "tool-error" : "ok";
      received = Buffer.byteLength(result);
      send(res, `{"jsonrpc":"2.0","id":${id},"result":${result}}`);
    } catch (error) {
      const failure = failureOf(error);
      outcome = failure.kind;
      const refused = stopped && failure.kind === "cancelled";
      const why = refused ? refusal() : undefined;
      const words = why ? why[1] : refused ? "This call was not sent: the turn it belongs to is over." : failure.message;
      const code = why ? why[0] : CODES[failure.kind] ?? (GATEWAY_CODES.includes(failure.code) ? -32603 : failure.code);
      // A cancelled request gets no answer (the protocol's rule).
      if (!abort.signal.aborted) send(res, errorText(id, code, words));
      // An app that knows no such request has no tools, and is well.
      const answered = failure.kind !== "cancelled" && failure.kind !== "cancelled-after-sending";
      if (message.method === "tools/list" && answered && failure.code !== -32601) deps.unlisted?.(connection, caller);
      if (opening) forget(conversation, client);
    } finally {
      client.calls.delete(entry);
      client.used = now();
      if (token) conversation.progress.delete(token);
      if (open(res)) res.end();
    }
    finish(outcome, received);
  }

  async function post(ctx: InternalRouteContext, connection: string, caller: ConnectionCaller, key: string, sessionId: string | undefined, requireAllowed: () => void,
    refusal: () => Refusal | undefined): Promise<void> {
    const { req, res } = ctx;
    const letIn = holds(requireAllowed);
    const allowed = () => letIn() && !refusal();
    let mine = 0;
    /** Counts this call as at least this large. */
    const hold = (bytes: number) => {
      if (bytes <= mine) return;
      const others = (waiting.get(key) ?? 0) - mine;
      if (others && others + bytes > MAX_WAITING_BYTES) throw new TooMuch();
      waiting.set(key, others + bytes);
      mine = bytes;
    };
    try {
      let text: string;
      try {
        hold(Math.min(Number(req.headers["content-length"]) || 0, MAX_CALL_BYTES));
        // A body may come without its length, so what arrives counts as well.
        text = await ctx.readText(MAX_CALL_BYTES, hold);
        hold(Buffer.byteLength(text));
      } catch (error) {
        if (error instanceof TooMuch) {
          return refuse(res, 503, "null", -32603, "This conversation's calls to this app already hold as much as Hattera takes at once, so this one was not performed. Send it again when one of them has ended.");
        }
        if ((error as { status?: unknown } | null)?.status !== 413) throw error;
        return refuse(res, 413, "null", -32600, `This message is larger than ${MAX_CALL_BYTES / 1024 / 1024} MB, so nothing in it was performed.`);
      }
      const bytes = Buffer.byteLength(text);
      const message = readConnectionMessage(text);
      // A request is answered by its id; without one only the status can say it.
      if (!message.ok) return refuse(res, message.id === "null" ? 400 : 200, message.id, message.code, message.message);
      ctx.requireActive();
      const why = refusal();
      if (why) return refuse(res, message.id === undefined ? 503 : 200, message.id ?? "null", ...why);
      const client = clientFor(key, message.method === "initialize" && message.id !== undefined ? randomUUID() : sessionId);
      if (!client) return refuse(res, message.id === undefined ? 503 : 200, message.id ?? "null", -32603, TOO_MANY);
      const conversation = conversations.get(key)!;
      client.current = allowed;
      if (message.id !== undefined) {
        const budget = Number(req.headers[BUDGET_HEADER.toLowerCase()]);
        return await call(res, conversation, client, connection, caller, message, message.id, bytes, allowed, refusal, Number.isSafeInteger(budget) && budget > 0 ? budget : 0);
      }

      if (message.method === "notifications/cancelled") {
        // The app knows the call by another id, so its helper tells it. Without
        // a session id nobody can say whose call this is.
        if (client.id !== undefined && message.cancels !== undefined) {
          for (const entry of client.calls) if (entry.requestId === message.cancels) entry.abort.abort();
        }
      } else {
        let session: ConnectionSession;
        try { session = await sessionFor(conversation, connection, caller); }
        catch (error) {
          const failure = failureOf(error);
          return refuse(res, 503, "null", failure.code, failure.message);
        }
        // Not waited for: a notification has no answer that could carry a failure.
        session.notify(message.method, message.params, allowed).catch(() => {});
      }
      res.writeHead(202).end();
    } finally {
      const left = (waiting.get(key) ?? 0) - mine;
      if (left > 0) waiting.set(key, left);
      else waiting.delete(key);
    }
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
    // The client was given the app as it was then: its tools, and what a person
    // allowed for them, are not to be used on another.
    const current = () => req.headers[EDITION_HEADER.toLowerCase()] === deps.edition(connection);
    /** Why this request goes nowhere, in words for the bot. */
    const refusal = (): Refusal | undefined => !deps.hasConnection(connection, caller) ? [NOT_PERFORMED_CODE, TAKEN] : current() ? undefined : [CHANGED_CODE, CHANGED];
    const key = JSON.stringify([connection, caller.botId, caller.threadId]);
    const header = req.headers["mcp-session-id"];
    // One without a session id is let in as well: the header is the server's to
    // demand, and newer revisions of the protocol have none.
    const sessionId = typeof header === "string" && header ? header : undefined;
    // Its message is read first: the answer to it is what a bot gets to read.
    if (method === "POST") return post(ctx, connection, caller, key, sessionId, requireAllowed, refusal);
    requireAllowed();
    if (method === "GET") {
      if (!current()) return refuse(res, 503, "null", CHANGED_CODE, CHANGED);
      const client = clientFor(key, sessionId);
      if (!client) return refuse(res, 503, "null", -32603, TOO_MANY);
      const letIn = holds(requireAllowed);
      client.current = () => letIn() && current();
      // One stream per client: a second one means the first is lost to it.
      client.stream?.end();
      client.stream = res;
      res.once("close", () => {
        if (client.stream !== res) return;
        client.stream = undefined;
        client.used = now();
      });
      startStream(res, keepAliveMs);
      tellHeld(client);
      return;
    }
    if (method === "DELETE") {
      const conversation = conversations.get(key);
      const client = sessionId === undefined ? undefined : conversation?.clients.get(sessionId);
      if (!client) return refuse(res, sessionId === undefined ? 400 : 404, "null", -32001, "Session not found");
      forget(conversation!, client);
      res.writeHead(204).end();
      return;
    }
    res.setHeader("allow", "GET, POST, DELETE");
    return json(res, 405, { error: `${method} is not supported on ${path}` });
  };
}
