// The helper process of one connection, to an app reached by address (HTTP, or
// the older SSE transport) or to one that is a program on this computer: the
// only process that holds the app's settings, its keys among them, and the only
// one that talks to it. Forked by supervisor.ts, which starts it when it is
// needed and starts it again after a crash. The settings arrive over the
// private channel, never by argument or environment, and nothing here writes
// them anywhere.
//
// Each conversation has a session of its own with the app. Of a program that is
// a process of its own, in the conversation's folder (program.ts). The handshake
// is Hattera's own, never the engine's: an engine's client adds fields a strict
// server refuses. It is made before the first request of a conversation,
// whichever that is, so a conversation goes on after this process was stopped
// for being idle, or crashed.
import { homedir } from "node:os";

import { awakeSignal } from "../awake-limit.ts";
import type { McpServerSpec } from "../contracts.ts";
import { AnswerRoom, McpHttpError, McpRpcError, OUTCOME_UNKNOWN, REMOTE_MCP_STARTUP_MS, RemoteMcpClient, plainHttpProxyFetch, refusesRequest } from "../mcp-http.ts";
import { JsonText, oneLine, textField } from "../mcp-message-text.ts";
import { CREDENTIALS_REFUSED, addressProblem, remoteErrorCleaner } from "../mcp-remote-errors.ts";
import { sweepSpill, trimCallResult } from "../mcp-result-trim.ts";
import { jsonFields } from "./json-text.ts";
import { type AppClient, ProgramClient, ProgramNotStarted } from "./program.ts";
import type { ConnectionCall, FromConnectionChild, ToConnectionChild } from "./protocol.ts";
import type { AppRefusal, ConnectionFailure } from "./types.ts";

/** How long the app may take over anything but a tool call. A tool call has
 * no deadline here: whoever waits for it cancels it. */
const ANSWER_MS = 30_000;
/** What the large answers and calls held at once may add up to: three of the
 * largest there may be (32 MB). The helper was measured at 800 MB with three,
 * and at 930 MB with ten asked for at once, of which three were answered. */
const ANSWERS_BYTES = 96 * 1024 * 1024;

interface AppSession {
  client: AppClient;
  /** Where a program was started, with what, and whether it has the desktop. */
  place: string;
  /** The app's answer to the handshake, as JSON text. */
  opened: Promise<string>;
  /** Calls that are using it. */
  uses: number;
  /** No new call uses it: it is closed when the last one is done. */
  left: boolean;
}

interface Running {
  call: ConnectionCall;
  controller: AbortController;
  /** What the app asked for while this was under way, and was refused. */
  asked: Set<string>;
  /** Lets the call out, while it waits for that. */
  go: (() => void) | undefined;
}

/** One object for every session: a refreshed sign-in replaces its headers,
 * and each request reads them as it goes out. */
let spec: McpServerSpec;
let clean: (text: string) => string;
const sessions = new Map<string, AppSession>();
const running = new Map<number, Running>();
/** The programs that run, by the id of their process. */
const programs = new Map<number, AppClient>();
const room = new AnswerRoom(ANSWERS_BYTES);
/** An http:// app behind the person's HTTP proxy is reached through it. */
const viaProxy = plainHttpProxyFetch(process.env);

function send(message: FromConnectionChild, written: () => void = () => {}): void {
  // A channel that is gone ends this process ("disconnect", below).
  process.send!(message, undefined, undefined, written);
}

function use(next: McpServerSpec): void {
  if (spec && "url" in spec && "url" in next) spec.headers = next.headers;
  else spec = next;
  const configured = remoteErrorCleaner(spec);
  const host = "url" in spec ? new URL(spec.url).host : undefined;
  clean = host === undefined ? configured : (text) => configured(text).split(host).join("«redacted»");
}

function clientFor({ session: key, folder, screen = false, env }: ConnectionCall): AppClient {
  const onNotification = (message: { line?: string }) => send({ type: "notification", session: key, line: message.line! });
  // It does not say in which call it asks, so each one that is open is told.
  const onAsked = (method: string) => {
    const why = REFUSED.get(method);
    if (why) for (const one of running.values()) if (one.call.session === key) one.asked.add(why);
  };
  if ("url" in spec) return new RemoteMcpClient(spec, { keptOpen: true, room, ...(viaProxy ? { fetch: viaProxy } : {}), onNotification, onAsked });
  // Where an engine works that was given no folder.
  const cwd = folder ?? homedir();
  const client: ProgramClient = new ProgramClient(spec, {
    cwd, screen, env, room, onNotification, onAsked,
    onProcess: (pid, now, tree) => {
      // Told of its start before there is a client to keep.
      if (now === "gone" || now === "not known") programs.delete(pid);
      send({ type: "program", pid, folder: cwd, now, ...(tree ? { tree } : {}) });
    },
  });
  if (client.pid !== undefined) programs.set(client.pid, client);
  return client;
}

function sessionOf(call: ConnectionCall): AppSession {
  const key = call.session;
  const place = JSON.stringify([call.folder, call.screen ?? false, call.env]);
  const current = sessions.get(key);
  if (current && !current.client.streamEnded && current.place === place) return current;
  // A program in another folder, or with a screen this turn may not have, ends
  // when its calls are done.
  if (current) leave(key, current);
  const client = clientFor(call);
  // Under a deadline of its own: several requests may wait for it, and one
  // that is cancelled does not cancel it for the others.
  const opened = client.initialize("Hattera", awakeSignal(REMOTE_MCP_STARTUP_MS)).then((result) => served(String(result ?? "{}")));
  const session: AppSession = { client, place, opened, uses: 0, left: false };
  sessions.set(key, session);
  opened.catch(() => leave(key, session));
  return session;
}

/** No new call uses this session. Those that do keep it until they are done. */
function leave(key: string, session: AppSession): void {
  if (sessions.get(key) === session) sessions.delete(key);
  session.left = true;
  if (!session.uses) void session.client.close();
}

/** What an app may offer that reaches the engine through here: requests the
 * engine makes, and notices of the app's. Anything else would need the app to
 * ask the engine something, or a protocol newer than the one spoken here. */
const SERVED = ["tools", "resources", "prompts", "completions", "logging"];

/** The app's answer to the handshake, with only what is served offered. */
function served(answer: string): string {
  const offered = jsonFields(answer, { capabilities: {} })?.get("capabilities");
  if (!offered?.fields) return answer;
  const kept = SERVED.flatMap((name) => {
    const field = offered.fields!.get(name);
    return field ? [`"${name}":${answer.slice(field.start, field.end)}`] : [];
  });
  return `${answer.slice(0, offered.start)}{${kept.join(",")}}${answer.slice(offered.end)}`;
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

/** Hattera decides at the last moment whether a call goes out, and counts it
 * as sent from then on. Rejects when the call was given up on instead. */
function leaving(id: number, call: Running): Promise<void> {
  const { signal } = call.controller;
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    call.go = () => {
      call.go = undefined;
      signal.removeEventListener("abort", stop);
      resolve();
    };
    send({ type: "leaving", id });
  });
}

async function perform(call: ConnectionCall, params: JsonText | undefined, one: Running): Promise<string> {
  const { signal } = one.controller;
  for (let again = false; ;) {
    const session = sessionOf(call);
    let opened: string;
    try { opened = await session.opened; } catch (error) { throw new NotSent(error); }
    // The app's own notices come on a stream beside the calls. One that was
    // refused with an old sign-in is asked for again.
    session.client.listen();
    // One session per conversation: an engine that starts again in it gets
    // the answer the app gave when the session was opened.
    if (call.method === "initialize") return opened;
    signal.throwIfAborted();
    // Another call may have found meanwhile that the app ended this session.
    if (session.left) continue;
    const deadline = call.method === "tools/call" ? undefined : awakeSignal(ANSWER_MS);
    const limit = deadline ? AbortSignal.any([signal, deadline]) : signal;
    const before = () => leaving(call.id, one);
    session.uses += 1;
    try {
      if (call.type === "request") return String(await session.client.request(call.method, params, limit, before) ?? "{}");
      await session.client.notify(call.method, params, limit, before);
      return "";
    } catch (error) {
      if (deadline?.aborted) throw new McpHttpError("network", `none in ${ANSWER_MS / 1_000} seconds`);
      // The app does not know this session, and needs a new one: it was
      // started again, or let the session lapse. It did not take the request.
      // Without a session 404 may have another reason, after the app did
      // something, so then only what reads is sent a second time.
      const lost = !again && await session.client.lostSession(error, signal);
      if (!lost && !(error instanceof McpHttpError && error.status === 404)) throw error;
      leave(call.session, session);
      if (again || !(lost || READS.test(call.method))) throw error;
      again = true;
    } finally {
      session.uses -= 1;
      if (session.left && !session.uses) void session.client.close();
    }
  }
}

const UNREACHABLE = "No session with this app could be opened, so nothing was sent to it. Try again later.";

/** What the caller is told. Only McpRpcError carries the app's words, and
 * those are cleaned; every other text is ours. A failure that may hold an
 * address or a header value (a network error's own message) is never quoted. */
function describe(error: unknown, method: string, words: (text: string) => string): { kind: ConnectionFailure; code: number; message: string; refusal?: AppRefusal } {
  const notSent = error instanceof NotSent;
  const failure = notSent ? error.failure : error;
  if (failure instanceof ProgramNotStarted) return { kind: "unavailable", code: -32603, message: failure.message };
  if (failure instanceof McpRpcError) return { kind: "rpc", code: failure.code ?? -32603, message: words(failure.detail) };
  const status = failure instanceof McpHttpError ? failure.status : undefined;
  const elsewhere = addressProblem(failure);
  if (status === 401 && !elsewhere) return { kind: "credentials", code: -32603, message: CREDENTIALS_REFUSED };
  const unavailable = (message: string) => ({ kind: "unavailable" as const, code: -32603, message });
  const refused = refusesRequest(failure, READS.test(method));
  if (elsewhere && (notSent || refused || (failure as McpHttpError).neverSent)) return unavailable(elsewhere);
  if (elsewhere) return { kind: "outcome-unknown", code: -32603, message: `${elsewhere} ${OUTCOME_UNKNOWN}` };
  if (status !== undefined && (notSent || refused)) {
    return { ...unavailable(`The app refused the request (HTTP ${status}).`), refusal: { status, retryAfterMs: (failure as McpHttpError).retryAfterMs } };
  }
  if (notSent || (failure instanceof McpHttpError && failure.neverSent)) return unavailable(UNREACHABLE);
  // An McpHttpError's own message is one of a few fixed texts (mcp-http.ts).
  const why = failure instanceof McpHttpError ? failure.message : "the connection broke";
  return { kind: "outcome-unknown", code: -32603, message: `The app gave no usable answer (${why}). ${OUTCOME_UNKNOWN}` };
}

/** A program's answer to a tool call, as much of it as the engine takes. */
function cut(call: ConnectionCall, result: string): string {
  // The text in it is never longer than the answer that holds it.
  if (!call.trim || call.method !== "tools/call" || result.length <= call.trim.budget) return result;
  try {
    const answer = JSON.parse(result) as Record<string, unknown>;
    sweepSpill(call.trim.spillDir);
    return trimCallResult(answer, textField(call.params ?? "", "name") ?? "tool", call.trim) ? oneLine(JSON.stringify(answer)) : result;
  } catch {
    // Given whole. Costing context is recoverable, losing an answer is not.
    return result;
  }
}

/** What an app may ask of the program that uses it, and is not given here:
 * our words for the bot. */
const REFUSED = new Map([
  ["elicitation/create", "This app wanted to ask the person something during this call. An app cannot do that through Hattera, so it was told no. "
    + "Ask the person yourself if their answer is needed, and give it to the app in the next call."],
  ["roots/list", "This app wanted to know which folders it may work in. An app is not told that through Hattera. Name the folder in the call if its tool takes one."],
  ["sampling/createMessage", "This app wanted a model to write something for it during this call. An app cannot do that through Hattera, so it was told no. "
    + "Write it yourself if it is needed, and give it to the app in the next call."],
]);

/** The answer to a tool call in which the app asked: what it made of the
 * refusal, which may be nothing, and our words after it. */
function withQuestion(result: string, words: string): string {
  const note = JSON.stringify({ type: "text", text: words });
  const fields = jsonFields(result);
  if (!fields) return result;
  const content = fields.get("content");
  // An answer without content is an empty one.
  if (!content) return result.replace("{", () => `{"content":[${note}]${fields.size ? "," : ""}`);
  if (result[content.start] !== "[") return result;
  const last = content.end - 1;
  return `${result.slice(0, last)}${/^\[\s*$/.test(result.slice(content.start, last)) ? "" : ","}${note}${result.slice(last)}`;
}

const NOT_JSON = "The params are not JSON this connection can pass on, so nothing was sent.";
const TOO_MUCH = "This app's calls and answers already hold as much as Hattera takes at once, so nothing was sent. Try again when one of them has ended.";

async function answer(call: ConnectionCall): Promise<void> {
  const one: Running = { call, controller: new AbortController(), asked: new Set(), go: undefined };
  running.set(call.id, one);
  const before = clean;
  const share = room.share();
  try {
    const length = call.params?.length ?? 0;
    let params: JsonText | undefined;
    if (call.params !== undefined) {
      try { share.set(length); } catch { return send({ type: "failed", id: call.id, kind: "unavailable", code: -32603, message: TOO_MUCH }); }
      // Passed on as the text it is: built, it could take all of the memory.
      params = JsonText.of(call.params);
      if (!params) return send({ type: "failed", id: call.id, kind: "rpc", code: -32602, message: NOT_JSON });
    }
    const whole = cut(call, await perform(call, params, one));
    const result = one.asked.size && call.method === "tools/call" ? withQuestion(whole, [...one.asked].join(" ")) : whole;
    share.set(length + result.length, true);
    await new Promise<void>((written) => send({ type: "result", id: call.id, result }, written));
  } catch (error) {
    // The supervisor answered a cancelled call when it was cancelled. A
    // sign-in replaced during the call is cleaned out as well as the new one.
    if (one.controller.signal.aborted) return;
    const failure = describe(error, call.method, (text) => clean(before(text)));
    send({ type: "failed", id: call.id, ...failure, message: [failure.message, ...one.asked].join(" ") });
  } finally {
    share.set(0);
    running.delete(call.id);
  }
}

async function shutdown(): Promise<void> {
  for (const { controller } of running.values()) controller.abort();
  await Promise.allSettled([...sessions.values()].map((session) => session.client.close()));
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
    case "go": return running.get(message.id)?.go?.();
    case "cancel": return running.get(message.id)?.controller.abort();
    case "close": {
      const session = sessions.get(message.session);
      if (session) leave(message.session, session);
      return;
    }
    case "end": {
      const program = programs.get(message.pid);
      if (program) send({ type: "ending", pid: message.pid });
      return void program?.close();
    }
    case "ping": return send({ type: "pong" });
    case "shutdown": return void shutdown();
  }
});
send({ type: "ready" });
