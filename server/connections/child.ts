// The helper process of one connection reached by address (HTTP, or the older
// SSE transport): the only process that holds the app's address and sign-in,
// and the only one that talks to it. Forked by supervisor.ts, which starts it
// when it is needed and starts it again after a crash. The settings arrive
// over the private channel, never by argument or environment, and nothing
// here writes them anywhere.
//
// Each conversation has a session of its own with the app. The handshake is
// Hattera's own (RemoteMcpClient), never the engine's: an engine's client adds
// fields a strict server refuses. It is made before the first request of a
// conversation, whichever that is, so a conversation goes on after this
// process was stopped for being idle, or crashed.
import type { RemoteMcpSpec } from "../contracts.ts";
import { mcpLine, parseExact } from "../mcp-frame.ts";
import { McpHttpError, McpRpcError, REMOTE_MCP_STARTUP_MS, RemoteMcpClient, plainHttpProxyFetch } from "../mcp-http.ts";
import { CREDENTIALS_REFUSED, remoteErrorCleaner } from "../mcp-remote-errors.ts";
import type { ConnectionCall, FromConnectionChild, ToConnectionChild } from "./protocol.ts";
import type { ConnectionFailure } from "./types.ts";

/** How long the app may take over anything but a tool call. A tool call has
 * no deadline here: whoever waits for it cancels it. */
const ANSWER_MS = 30_000;

interface AppSession {
  client: RemoteMcpClient;
  /** The app's answer to the handshake, as JSON text. */
  opened: Promise<string>;
}

/** One object for every session: a refreshed sign-in replaces its headers,
 * and each request reads them as it goes out. */
let spec: RemoteMcpSpec;
let clean: (text: string) => string;
const sessions = new Map<string, AppSession>();
const running = new Map<number, AbortController>();
/** An http:// app behind the person's HTTP proxy is reached through it. */
const viaProxy = plainHttpProxyFetch(process.env);

function send(message: FromConnectionChild): void {
  // A channel that is gone ends this process ("disconnect", below).
  process.send!(message, undefined, undefined, () => {});
}

function use(next: RemoteMcpSpec): void {
  if (spec) spec.headers = next.headers;
  else spec = next;
  const configured = remoteErrorCleaner(spec);
  const { host } = new URL(spec.url);
  clean = (text) => configured(text).split(host).join("«redacted»");
}

function sessionOf(key: string): AppSession {
  const current = sessions.get(key);
  if (current && !current.client.streamEnded) return current;
  if (current) void leave(key, current);
  const client = new RemoteMcpClient(spec, {
    keptOpen: true,
    ...(viaProxy ? { fetch: viaProxy } : {}),
    onNotification: (message) => send({ type: "notification", session: key, line: mcpLine(message) }),
  });
  // Under a deadline of its own: several requests may wait for it, and one
  // that is cancelled does not cancel it for the others.
  const opened = client.initialize("Hattera", AbortSignal.timeout(REMOTE_MCP_STARTUP_MS)).then((result) => mcpLine(result ?? {}));
  const session = { client, opened };
  sessions.set(key, session);
  opened.catch(() => leave(key, session));
  return session;
}

function leave(key: string, session: AppSession): Promise<void> {
  if (sessions.get(key) === session) sessions.delete(key);
  return session.client.close();
}

/** Methods that only read, by MCP's own names for them. */
const READS = /\/(?:list|read|get)$/;

/** A failure before the request itself went out. */
class NotSent extends Error {
  readonly failure: unknown;
  constructor(failure: unknown) {
    super("not sent");
    this.failure = failure;
  }
}

async function perform(call: ConnectionCall, params: unknown, signal: AbortSignal): Promise<string> {
  for (let again = false; ; again = true) {
    const session = sessionOf(call.session);
    let opened: string;
    try { opened = await session.opened; } catch (error) { throw new NotSent(error); }
    // One session per conversation: an engine that starts again in it gets
    // the answer the app gave when the session was opened.
    if (call.method === "initialize") return opened;
    signal.throwIfAborted();
    const deadline = call.method === "tools/call" ? undefined : AbortSignal.timeout(ANSWER_MS);
    const limit = deadline ? AbortSignal.any([signal, deadline]) : signal;
    try {
      if (call.type === "request") return mcpLine(await session.client.request(call.method, params, limit) ?? {});
      await session.client.notify(call.method, params, limit);
      return "";
    } catch (error) {
      if (deadline?.aborted) throw new McpHttpError("network", `none in ${ANSWER_MS / 1_000} seconds`);
      // 404 is how an app says it ended this session, and asks for a new one.
      // An app may also answer it for another reason, after doing something,
      // so only a request that changes nothing is sent a second time.
      if (!(error instanceof McpHttpError) || error.status !== 404) throw error;
      void leave(call.session, session);
      if (again || !READS.test(call.method)) throw error;
    }
  }
}

const UNREACHABLE = "No session with this app could be opened, so nothing was sent to it. Try again later.";
const SESSION_ENDED = "The app did not accept the session it had given out (HTTP 404). The next call opens a new one.";
const UNKNOWN = "The call may or may not have been carried out: check before making it again.";

/** What the caller is told. Only McpRpcError carries the app's words, and
 * those are cleaned; every other text is ours. A failure that may hold an
 * address or a header value (a network error's own message) is never quoted. */
function describe(error: unknown, words: (text: string) => string): { kind: ConnectionFailure; code: number; message: string } {
  const notSent = error instanceof NotSent;
  const failure = notSent ? error.failure : error;
  if (failure instanceof McpRpcError) return { kind: "rpc", code: failure.code ?? -32603, message: words(failure.detail) };
  const status = failure instanceof McpHttpError ? failure.status : undefined;
  if (status === 401) return { kind: "credentials", code: -32603, message: CREDENTIALS_REFUSED };
  const unavailable = (message: string) => ({ kind: "unavailable" as const, code: -32603, message });
  if (status === 404 && !notSent) return unavailable(SESSION_ENDED);
  // The 4xx answers refuse a request; 408 says only that the app gave up.
  if (status !== undefined && (notSent || (status < 500 && status !== 408))) return unavailable(`The app refused the request (HTTP ${status}).`);
  if (notSent || (failure instanceof McpHttpError && failure.neverSent)) return unavailable(UNREACHABLE);
  // An McpHttpError's own message is one of a few fixed texts (mcp-http.ts).
  const why = failure instanceof McpHttpError ? failure.message : "the connection broke";
  return { kind: "outcome-unknown", code: -32603, message: `The app gave no usable answer (${why}). ${UNKNOWN}` };
}

function paramsOf(call: ConnectionCall): unknown {
  if (call.params === undefined) return undefined;
  try { return parseExact(call.params); } catch { throw new McpRpcError(-32602, "Invalid params"); }
}

async function answer(call: ConnectionCall): Promise<void> {
  const controller = new AbortController();
  running.set(call.id, controller);
  const before = clean;
  try {
    const params = paramsOf(call);
    send({ type: "result", id: call.id, result: await perform(call, params, controller.signal) });
  } catch (error) {
    // The supervisor answered a cancelled call when it was cancelled. A
    // sign-in replaced during the call is cleaned out as well as the new one.
    if (!controller.signal.aborted) send({ type: "failed", id: call.id, ...describe(error, (text) => clean(before(text))) });
  } finally {
    running.delete(call.id);
  }
}

async function shutdown(): Promise<void> {
  for (const controller of running.values()) controller.abort();
  await Promise.allSettled([...sessions].map(([key, session]) => leave(key, session)));
  process.exit(0);
}

if (!process.send) throw new Error("A connection's helper is forked by Hattera, with a private channel.");
// Node prints an uncaught error with its message, which may hold the address
// or a header value: print where it happened, and nothing else.
process.on("uncaughtException", (error: unknown) => {
  const frames = error instanceof Error ? (error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)) : [];
  process.stderr.write(`A connection's helper stopped: ${error instanceof Error ? error.name : "unknown error"}\n${frames.join("\n")}\n`, () => process.exit(1));
});
// Hattera is gone, by a crash too: an open stream must not keep this process.
process.on("disconnect", () => process.exit(0));
process.on("message", (message: ToConnectionChild) => {
  switch (message.type) {
    case "settings": return use(message.spec);
    case "request": case "notify": return void answer(message);
    case "cancel": return running.get(message.id)?.abort();
    case "close": {
      const session = sessions.get(message.session);
      if (session) void leave(message.session, session);
      return;
    }
    case "ping": return send({ type: "pong" });
    case "shutdown": return void shutdown();
  }
});
send({ type: "ready" });
