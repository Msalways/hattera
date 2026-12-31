// A small MCP client for servers Hattera does not start itself: the
// current streamable HTTP transport and the older SSE one. It runs the
// Test button (prove the handshake, list the tools) and the stdio proxy
// (mcp-remote-proxy.ts) every engine except Claude Code reaches these
// servers through, so a bot's turn opens the connection with the same
// minimal handshake Test proved. It never logs a header value.
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { awakeSignal } from "./awake-limit.ts";
import { NOT_PERFORMED_HEADER } from "./connections/types.ts";
import type { RemoteMcpSpec } from "./contracts.ts";
import { idValue } from "./mcp-frame.ts";
import { JsonText, textField, textMessages } from "./mcp-message-text.ts";

export type McpHttpFailure = "network" | "status" | "protocol";

export class McpHttpError extends Error {
  readonly kind: McpHttpFailure;
  readonly status: number | undefined;
  /** The server's `WWW-Authenticate` challenge on a 401: where to sign in. */
  readonly wwwAuthenticate: string | undefined;
  /** No connection was made, so the server never saw the request. */
  readonly neverSent: boolean;
  /** What stood in NOT_PERFORMED_HEADER. Only from Hattera itself does it mean
   * anything. */
  notPerformed: string | undefined;
  /** How long the server asks to be left alone (`Retry-After`). */
  retryAfterMs: number | undefined;

  constructor(kind: McpHttpFailure, message: string, status?: number, wwwAuthenticate?: string, neverSent = false) {
    super(message);
    this.name = "McpHttpError";
    this.kind = kind;
    this.status = status;
    this.wwwAuthenticate = wwwAuthenticate;
    this.neverSent = neverSent;
  }
}

/** The server does not know the session this request belonged to: the
 * protocol's meaning of a 404 to a request that carried one. It asks for a new
 * session, and did not take the request. */
export class McpSessionGoneError extends McpHttpError {
  constructor() {
    super("status", "HTTP 404", 404);
    this.name = "McpSessionGoneError";
  }
}

/** The server sent a request on to an address the configured headers are not
 * for, so they did not go there, and nothing came of it. */
export class McpMovedError extends McpHttpError {
  /** The new address, without its path. For the person who configures the
   * server, never for a bot. */
  readonly origin: string;
  /** Whether the way there left https, which nobody is told to enter. */
  readonly unencrypted: boolean;

  constructor({ origin, unencrypted }: Elsewhere, status?: number, neverSent = false) {
    super(status === undefined ? "network" : "status", "it sent the request on to another address", status, undefined, neverSent);
    this.name = "McpMovedError";
    this.origin = origin;
    this.unencrypted = unencrypted;
  }
}

/** The older transport's stream named an address for the messages that is not
 * its own. Nothing was sent there. */
export class McpEndpointError extends McpHttpError {
  constructor() {
    super("protocol", "it named another address for its messages", undefined, undefined, true);
    this.name = "McpEndpointError";
  }
}

/** The server answered the request with a JSON-RPC error object: its own
 * code (when it gave a whole number) and its own words. Unlike the other
 * protocol failures these are the server's reply, which a caller may relay
 * to the engine once it has removed anything secret. */
export class McpRpcError extends McpHttpError {
  readonly code: number | undefined;
  readonly detail: string;

  constructor(code: number | undefined, detail: string) {
    super("protocol", `MCP error: ${detail}`);
    this.name = "McpRpcError";
    this.code = code;
    this.detail = detail;
  }
}

/** Bytes of one response (or one SSE stream) this client reads, for the
 * Test button and for the stdio proxy alike. Whop's official server answers
 * tools/list with 425 tools in 1.2 MB of JSON, its largest single tool alone
 * ~51 KB, so a 1 MB cap refused it outright. Still bounded: a server that
 * keeps talking cannot fill memory. */
export const MAX_REMOTE_MCP_BYTES = 32 * 1024 * 1024;
const PROTOCOL_VERSION = "2025-06-18";

/** How long a URL server may take to initialize and list its tools, over
 * the internet: the Test button's budget, and a searched server's at a bot's
 * startup. Command servers start on this computer and keep 8 s. */
export const REMOTE_MCP_STARTUP_MS = 30_000;

/** The private environment record one remote-proxy mount reads its settings
 * from, when several mounts share one environment (Codex): only this name
 * reaches argv, never the address or a header value. */
export const REMOTE_MCP_CONFIG_ENV = /^OMB_REMOTE_MCP_CONFIG_[a-f0-9]{64}$/;

export interface JsonRpcMessage {
  /** The whole message as one line of text, for a client that is `keptOpen`. */
  line?: string;
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate private proxy configuration without including secrets in errors. */
export function remoteMcpSpec(value: unknown): RemoteMcpSpec | undefined {
  if (!isRecord(value) || (value.type !== "http" && value.type !== "sse") || typeof value.url !== "string") return;
  try {
    const url = new URL(value.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return;
    const headers = value.headers ?? {};
    if (!isRecord(headers) || !Object.values(headers).every((header) => typeof header === "string")) return;
    new Headers(headers as Record<string, string>);
    return { type: value.type, url: value.url, headers: headers as Record<string, string> };
  } catch { return; }
}

/** What an answer holds. Throws the server's own error. */
export function unwrap(message: JsonRpcMessage): unknown {
  if (message.error !== undefined) {
    const detail = isRecord(message.error) && typeof message.error.message === "string" ? message.error.message : "request failed";
    const code = isRecord(message.error) && Number.isSafeInteger(message.error.code) ? message.error.code as number : undefined;
    throw new McpRpcError(code, detail);
  }
  return message.result;
}

/** What a failed fetch says when the connection itself was not made: the
 * name did not resolve, or nobody answered at the address. Any other failure
 * may have come after the request was on its way. */
const NOT_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
export function notConnected(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  return NOT_CONNECTED.has(String(cause?.code ?? code));
}

/** The messages in one body or one event, none when it is not JSON. For a
 * client that is `keptOpen` nothing large in them is built: `result` stays
 * the text it came in (mcp-message-text.ts). */
function parseMessages(text: string, asText: boolean): JsonRpcMessage[] {
  if (asText) return textMessages(text);
  try {
    const parsed: unknown = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(isRecord);
  } catch {
    return [];
  }
}

/** The answer to request `id`. A server numbers its own requests as it
 * likes, so one of those may carry the same number: it has a `method`, and an
 * answer never does. */
const answers = (message: JsonRpcMessage, id: number) => message.method === undefined && idValue(message.id) === id;

/** An answer up to this size is read whatever else is being read. */
const SMALL_ANSWER_BYTES = 1024 * 1024;

/** What all the large answers being read in one process may hold together.
 * One that no longer fits is given up on, and the others are read on. */
export class AnswerRoom {
  private used = 0;
  private readonly limit: number;
  constructor(limit: number) { this.limit = limit; }

  /** One answer's part of it: how large it is now. `here` is for what is held
   * already, which is counted and never refused. */
  share(): { set(bytes: number, here?: boolean): void } {
    let held = 0;
    return {
      set: (bytes, here = false) => {
        const next = Math.max(0, bytes - SMALL_ANSWER_BYTES);
        if (!here && next > held && this.used + next - held > this.limit) throw new McpHttpError("protocol", "too many large answers at once");
        this.used += next - held;
        held = next;
      },
    };
  }
}

/** How much a body may hold: by itself, and with every other being read. */
interface Bounds {
  maxBytes: number;
  room?: AnswerRoom | undefined;
}

/** One SSE event: its type (default "message") and joined data lines. */
interface SseEvent {
  event: string;
  data: string;
}

/** Read an event stream until the handler says stop, the server ends it,
 * or the signal fires. Bounded, so a chatty server cannot fill memory: over
 * the whole stream, or with `perEvent` over each event of a stream that is
 * kept open for many answers. */
async function readSse(
  response: Response,
  signal: AbortSignal,
  onEvent: (event: SseEvent) => "stop" | undefined,
  { maxBytes, room }: Bounds,
  perEvent = false,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new McpHttpError("protocol", "empty event stream");
  const share = room?.share();
  const decoder = new TextDecoder();
  let bytes = 0;
  /** The line being read, in the pieces it came in. */
  let line: string[] = [];
  let event = "message";
  let data: string[] = [];
  /** The last piece ended in a carriage return: a line feed that follows
   * belongs to it. */
  let returned = false;
  const onAbort = () => void reader.cancel().catch(() => {});
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new McpHttpError("protocol", "event stream too large");
      share?.set(bytes);
      let text = decoder.decode(value, { stream: true });
      if (returned && text) {
        if (text.startsWith("\n")) text = text.slice(1);
        returned = false;
      }
      let from = 0;
      for (const end of text.matchAll(/\r\n?|\n/g)) {
        line.push(text.slice(from, end.index));
        from = end.index + end[0].length;
        returned = end[0] === "\r" && from === text.length;
        const whole = line.join("");
        line = [];
        if (whole) {
          const colon = whole.indexOf(":");
          const field = colon === -1 ? whole : whole.slice(0, colon);
          const said = colon === -1 ? "" : whole.slice(whole[colon + 1] === " " ? colon + 2 : colon + 1);
          if (field === "event") event = said;
          else if (field === "data") data.push(said);
          continue;
        }
        const stop = data.length > 0 && onEvent({ event, data: data.join("\n") }) === "stop";
        event = "message";
        data = [];
        if (stop) return;
        if (perEvent) bytes = Buffer.byteLength(text) - Buffer.byteLength(text.slice(0, from));
      }
      if (from < text.length) line.push(text.slice(from));
      if (perEvent) share?.set(bytes);
    }
  } finally {
    share?.set(0);
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
}

/** The messages of a body that is read whole. */
async function readMessages(response: Response, asText: boolean, { maxBytes, room }: Bounds): Promise<JsonRpcMessage[]> {
  const reader = response.body?.getReader();
  if (!reader) return [];
  const share = room?.share();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return parseMessages(text + decoder.decode(), asText);
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new McpHttpError("protocol", "response too large");
      share?.set(bytes);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    share?.set(0);
    void reader.cancel().catch(() => {});
  }
}

function drain(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/** Node's fetch gives up on an answer that has not begun after 300 seconds,
 * and on one that is silent for as long. A tool may work for longer, and an
 * open stream may have nothing to say, so whoever waits decides instead. This
 * asks fetch's own connections for no limit, so the person's proxy and
 * certificates stay as Node has set them up. */
const CONNECTIONS = Symbol.for("undici.globalDispatcher.1");
interface Connections { dispatch(options: object, handler: unknown): boolean }
export const patientFetch: typeof fetch = (input, init) => {
  // Node sets its connections up with the first of fetch's classes it is asked for.
  void new Headers();
  const own = (globalThis as { [CONNECTIONS]?: Connections })[CONNECTIONS];
  const dispatcher: Connections | undefined = own && {
    dispatch: (options, handler) => own.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler),
  };
  return fetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
};

/** How many times one request is sent on to another address. */
const MAX_REDIRECTS = 3;

/** An address a server names, perhaps in relation to its own. */
function addressFrom(named: string, base: string | URL): URL | undefined {
  return URL.canParse(named, base) ? new URL(named, base) : undefined;
}

/** Whether the headers configured for `home` are for `url` as well: on the
 * same origin, or where the same host has moved from http to https, each on
 * its usual port. */
function isAtHome(url: URL, home: URL): boolean {
  return url.origin === home.origin
    || (home.protocol === "http:" && url.protocol === "https:" && home.hostname === url.hostname && !home.port && !url.port);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** What a server listens on, which some name as their address. */
const EVERY_ADDRESS = new Set(["0.0.0.0", "[::]"]);

/** An address that a server reached at `from` names. A server may know itself
 * by another name than the one it was reached by: by http, behind a proxy that
 * ends TLS, by another name of this computer, or by the address it listens
 * on. On the same port it means
 * itself, and is reached as before. */
function meantBy(named: URL, from: URL): URL {
  const itself = named.port === from.port && (named.hostname === from.hostname || EVERY_ADDRESS.has(named.hostname)
    || (LOOPBACK.has(named.hostname) && LOOPBACK.has(from.hostname)));
  if (!itself || (named.protocol !== "http:" && named.protocol !== from.protocol)) return named;
  const meant = new URL(named);
  meant.protocol = from.protocol;
  meant.hostname = from.hostname;
  return meant;
}

/** Where the messages go that belong to the older transport's stream at
 * `stream`: to its own origin only, so that no server can point Hattera's
 * requests at another one. */
function messageAddress(named: string, stream: URL): string {
  const endpoint = addressFrom(named, stream);
  if (!endpoint) throw new McpHttpError("protocol", "invalid endpoint event");
  const meant = meantBy(endpoint, stream);
  if (!isAtHome(meant, stream)) throw new McpEndpointError();
  return meant.href;
}

/** Whether a redirect is followed. 307 and 308 say that the server did not
 * take the request, and to send the same one there. Any other is an answer to
 * a POST, which then has arrived; a GET follows them all. */
const isFollowed = (status: number, method: string) => status === 307 || status === 308 || method === "GET";

/** Where the server sends a request on to. */
function sentOnTo(response: Response, from: URL): URL | undefined {
  if (![301, 302, 303, 307, 308].includes(response.status)) return undefined;
  const location = response.headers.get("location");
  const to = location ? addressFrom(location, from) : undefined;
  if (to?.protocol !== "http:" && to?.protocol !== "https:") return undefined;
  const meant = meantBy(to, from);
  // The same address by http: this server does want it without encryption.
  return meant.href === from.href ? to : meant;
}

/** Said to a bot about a call that went out and has no answer. */
export const OUTCOME_UNKNOWN = "The call may or may not have been carried out: check before making it again.";
export const NO_USABLE_ANSWER = `The app gave no usable answer. ${OUTCOME_UNKNOWN}`;

/** Whether this failure is an HTTP status that refuses the request, so that
 * nothing came of it. Not every 4xx does: 408 says only that the app gave up,
 * and a 404 to a request without a session may be of the app's own making,
 * after it did something (`reads`: with a request that changes nothing that is
 * no matter). */
export function refusesRequest(failure: unknown, reads = false): boolean {
  if (!(failure instanceof McpHttpError) || failure.status === undefined) return false;
  const { status } = failure;
  return status >= 400 && status < 500 && status !== 408 && (status !== 404 || reads || failure instanceof McpSessionGoneError);
}

/** `Retry-After` is a number of seconds or a date (RFC 9110, 10.2.3). */
function askedToWait(header: string | null): number | undefined {
  const text = header?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * 1_000 : Date.parse(text) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** Asked at the moment a request would leave, each time one does. It throws
 * when the request is not to go. */
export type BeforeSending = () => Promise<void>;

/** An address the configured headers did not go to. */
interface Elsewhere {
  origin: string;
  /** Whether a request that was to go by https was sent on to http. */
  unencrypted: boolean;
}

interface Reached {
  response: Response;
  /** Who gave it: another address than the one asked for after a redirect. */
  url: URL;
  elsewhere: Elsewhere | undefined;
  /** Whether it belonged to a session. */
  inSession: boolean;
}

/** How long to wait before the stream for a server's own messages is opened
 * again after it ended, at first and at most. */
const REOPEN_MS = [1_000, 60_000] as const;
/** How long a server may take to say whether it knows a session. */
const PING_MS = 5_000;

export class RemoteMcpClient {
  private readonly target: RemoteMcpSpec;
  private readonly fetchImpl: typeof fetch;
  private readonly bounds: Bounds;
  private readonly onNotification: ((message: JsonRpcMessage) => void) | undefined;
  private readonly onAsked: ((method: string) => void) | undefined;
  private readonly keptOpen: boolean;
  private sessionId: string | null = null;
  /** Who gave out the session: nobody else is told of it. */
  private sessionOrigin = "";
  private protocolVersion: string | null = null;
  private nextId = 1;
  private readonly closed = new AbortController();
  /** Legacy SSE: one long GET stream carries every response. */
  private readonly pending = new Map<number, Pending>();
  private sseEndpoint: Promise<string> | null = null;
  private sseEnded = false;
  private listening = false;

  /** `keptOpen`: for a caller that relays answers for as long as a
   * conversation lasts. An answer is then given as its JSON text, on one line,
   * and a notification with its `line`; `maxBytes` bounds one answer on the
   * older transport's single stream, not all it ever carries. */
  constructor(target: RemoteMcpSpec, options: { fetch?: typeof fetch; maxBytes?: number; room?: AnswerRoom; onNotification?: (message: JsonRpcMessage) => void; onAsked?: (method: string) => void; keptOpen?: boolean } = {}) {
    this.target = target;
    this.fetchImpl = options.fetch ?? patientFetch;
    this.bounds = { maxBytes: options.maxBytes ?? MAX_REMOTE_MCP_BYTES, room: options.room };
    this.onNotification = options.onNotification;
    this.onAsked = options.onAsked;
    this.keptOpen = options.keptOpen ?? false;
  }

  /** The older transport's stream has ended: nothing sent from now on could
   * be answered, so a caller that goes on needs a new client. */
  get streamEnded(): boolean {
    return this.sseEnded;
  }

  /** The MCP handshake: initialize, then the initialized notification. */
  async initialize(clientName: string, signal: AbortSignal): Promise<unknown> {
    const result = await this.request("initialize", handshake(clientName), signal);
    const version = this.keptOpen ? textField(String(result), "protocolVersion") : isRecord(result) ? result.protocolVersion : undefined;
    if (typeof version === "string") this.protocolVersion = version;
    await this.notify("notifications/initialized", undefined, signal);
    return result;
  }

  /** `params` are a value to write, or a JsonText that is one already. */
  request(method: string, params: unknown, signal: AbortSignal, before?: BeforeSending): Promise<unknown> {
    if (this.closed.signal.aborted) return Promise.reject(new McpHttpError("protocol", "client closed"));
    if (signal.aborted) return Promise.reject(new McpHttpError("network", "aborted"));
    const id = this.nextId++;
    const body = frameText({ id, method }, params);
    let left = false;
    const leaving = async () => {
      await before?.();
      left = true;
    };
    const onAbort = () => {
      if (left) void this.notify("notifications/cancelled", { requestId: id, reason: "Request cancelled" }, AbortSignal.timeout(2_000)).catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const reply = this.target.type === "sse" ? this.sseRequest(id, body, signal, leaving) : this.streamableRequest(id, body, signal, leaving);
    return reply.finally(() => signal.removeEventListener("abort", onAbort));
  }

  async notify(method: string, params: unknown, signal: AbortSignal, before?: BeforeSending): Promise<void> {
    if (this.closed.signal.aborted) throw new McpHttpError("protocol", "client closed");
    await this.deliver(frameText({ method }, params), signal, before);
  }

  /** Whether the server refused this request because it does not know its
   * session, so that a new one is needed. A 404 says so by the protocol. Some
   * servers answer 400, as they do to anything they find wrong: then a ping in
   * the same session, with which nothing can be wrong, tells the two apart. */
  async lostSession(failure: unknown, signal: AbortSignal): Promise<boolean> {
    if (failure instanceof McpSessionGoneError) return true;
    if (!(failure instanceof McpHttpError) || failure.status !== 400 || failure.notPerformed !== undefined || !this.sessionId) return false;
    try {
      await this.request("ping", undefined, AbortSignal.any([signal, awakeSignal(PING_MS)]));
      return false;
    } catch (error) {
      return error instanceof McpHttpError && (error.status === 400 || error.status === 404);
    }
  }

  async close(): Promise<void> {
    if (this.closed.signal.aborted) return;
    this.closed.abort();
    for (const entry of this.pending.values()) entry.reject(new McpHttpError("network", "client closed"));
    this.pending.clear();
    // Streamable HTTP: tell the server its session is over. Best effort:
    // many servers answer 405 here, and a probe has nothing left to lose.
    if (this.sessionId && this.target.type !== "sse") {
      try {
        drain((await this.send("DELETE", this.target.url, { signal: AbortSignal.timeout(2_000) })).response);
      } catch {
        // the session lapses on its own
      }
    }
  }

  /** Every request this client makes. fetch follows no redirect by itself: it
   * would turn a POST into a GET, count what came of that as the answer, and
   * hand the configured headers on. */
  private async send(method: string, address: string, { accept = "application/json, text/event-stream", body, signal, before }: {
    accept?: string; body?: string; signal: AbortSignal; before?: BeforeSending | undefined;
  }): Promise<Reached> {
    const home = new URL(this.target.url);
    const configured = Object.keys(this.target.headers).length > 0;
    let url = new URL(address);
    // A request that was sent away from the configured origin once goes without
    // its headers from there on.
    let own = isAtHome(url, home);
    for (let redirects = 0; ; redirects += 1) {
      const headers = new Headers(own ? this.target.headers : {});
      headers.set("accept", accept);
      const inSession = this.sessionId !== null && this.sessionOrigin === url.origin;
      if (inSession) headers.set("mcp-session-id", this.sessionId!);
      if (this.protocolVersion) headers.set("mcp-protocol-version", this.protocolVersion);
      if (body !== undefined) headers.set("content-type", "application/json");
      await before?.();
      let response: Response;
      try {
        response = await this.fetchImpl(url, { method, headers, signal, redirect: "manual", ...(body === undefined ? {} : { body }) });
      } catch (error) {
        if (signal.aborted) throw error;
        if (configured && !own) throw new McpMovedError({ origin: url.origin, unencrypted: false });
        throw new McpHttpError("network", "request failed", undefined, undefined, redirects === 0 && notConnected(error));
      }
      const next = sentOnTo(response, url);
      // Nothing that was to go by https goes on without it, key or not.
      const unencrypted = url.protocol === "https:" && next?.protocol === "http:";
      if (!next || unencrypted || redirects === MAX_REDIRECTS || !isFollowed(response.status, method)) {
        const session = response.ok ? response.headers.get("mcp-session-id") : null;
        if (session) {
          this.sessionId = session;
          this.sessionOrigin = url.origin;
        }
        const origin = next && next.origin !== url.origin ? next.origin : configured && !own ? url.origin : undefined;
        return { response, url, elsewhere: origin === undefined ? undefined : { origin, unencrypted }, inSession };
      }
      drain(response);
      url = next;
      own &&= isAtHome(url, home);
    }
  }

  /** The same, for a request that must succeed. */
  private async sendOk(...request: Parameters<RemoteMcpClient["send"]>): Promise<Reached> {
    const reached = await this.send(...request);
    const { response, elsewhere, inSession } = reached;
    if (response.ok) return reached;
    drain(response);
    if (response.status === 404 && inSession) throw new McpSessionGoneError();
    if (elsewhere) throw new McpMovedError(elsewhere, response.status);
    const refusal = new McpHttpError("status", `HTTP ${response.status}`, response.status, response.headers.get("www-authenticate") ?? undefined);
    refusal.retryAfterMs = askedToWait(response.headers.get("retry-after"));
    refusal.notPerformed = response.headers.get(NOT_PERFORMED_HEADER) ?? undefined;
    throw refusal;
  }

  /** Send a message whose own HTTP answer says nothing. */
  private async deliver(body: string, signal: AbortSignal, before?: BeforeSending): Promise<void> {
    const address = this.target.type === "sse" ? await this.openSseStream(signal) : this.target.url;
    drain((await this.sendOk("POST", address, { body, signal, before })).response);
  }

  // ── streamable HTTP: each request is one POST; the answer is JSON or a
  //    short event stream that carries the response among server messages ──
  private async streamableRequest(id: number, body: string, signal: AbortSignal, before: BeforeSending): Promise<unknown> {
    const { response, elsewhere } = await this.sendOk("POST", this.target.url, { body, signal, before });
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("application/json")) {
      const messages = await readMessages(response, this.keptOpen, this.bounds);
      this.hear(messages);
      const message = messages.find((entry) => answers(entry, id));
      if (!message) throw new McpHttpError("protocol", "response did not answer the request");
      return unwrap(message);
    }
    if (type.startsWith("text/event-stream")) {
      let found: JsonRpcMessage | undefined;
      await readSse(response, signal, (event) => {
        if (event.event !== "message") return undefined;
        const messages = parseMessages(event.data, this.keptOpen);
        this.hear(messages);
        found = messages.find((entry) => answers(entry, id));
        return found && "stop";
      }, this.bounds);
      if (signal.aborted) throw new McpHttpError("network", "aborted");
      if (!found) throw new McpHttpError("protocol", "event stream ended without the response");
      return unwrap(found);
    }
    drain(response);
    // A sign-in page, for one.
    if (elsewhere) throw new McpMovedError(elsewhere);
    throw new McpHttpError("protocol", "unexpected content type");
  }

  /** Streamable HTTP: open the stream a server sends its own messages on
   * while no request is running (a changed tool list), and keep it open until
   * close(). Most servers have none and answer 405. A refused sign-in may be
   * replaced, so the next call of this tries again; any other refusal stands. */
  listen(): void {
    if (this.listening || this.target.type === "sse") return;
    this.listening = true;
    void this.keepListening().catch(() => {});
  }

  private async keepListening(): Promise<void> {
    const { signal } = this.closed;
    let wait: number = REOPEN_MS[0];
    while (!signal.aborted) {
      const opened = Date.now();
      try {
        const { response } = await this.sendOk("GET", this.target.url, { accept: "text/event-stream", signal });
        if (!(response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream")) return drain(response);
        await readSse(response, signal, (event) => {
          if (event.event === "message") this.hear(parseMessages(event.data, this.keptOpen));
          return undefined;
        }, this.bounds, true);
      } catch (error) {
        const status = error instanceof McpHttpError ? error.status : undefined;
        if (status === 401 && !(error instanceof McpMovedError)) this.listening = false;
        if (status !== undefined && status < 500) return;
      }
      if (Date.now() - opened > REOPEN_MS[1]) wait = REOPEN_MS[0];
      await sleep(wait, undefined, { signal, ref: false });
      wait = Math.min(wait * 2, REOPEN_MS[1]);
    }
  }

  // ── legacy SSE: a GET opens the stream, its first event names where to
  //    POST, and every response comes back over the stream ──
  private openSseStream(signal: AbortSignal): Promise<string> {
    if (this.sseEndpoint) {
      return this.sseEndpoint.then((endpoint) => {
        if (this.sseEnded) throw new McpHttpError("network", "event stream ended", undefined, undefined, true);
        return endpoint;
      });
    }
    this.sseEndpoint = new Promise<string>((resolveEndpoint, rejectEndpoint) => {
      // Later requests are answered on this stream, so it lives until close().
      // The caller's signal ends it only while it is being opened.
      const opening = new AbortController();
      const giveUp = () => opening.abort();
      if (signal.aborted) giveUp();
      signal.addEventListener("abort", giveUp, { once: true });
      this.closed.signal.addEventListener("abort", giveUp, { once: true });
      let named = false;
      const opened = () => {
        named = true;
        signal.removeEventListener("abort", giveUp);
      };
      const fail = (error: Error) => {
        opened();
        this.closed.signal.removeEventListener("abort", giveUp);
        this.sseEnded = true;
        rejectEndpoint(error);
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
      };
      this.sendOk("GET", this.target.url, { accept: "text/event-stream", signal: opening.signal })
        .then(async ({ response, url, elsewhere }) => {
          if (elsewhere && !(response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream")) {
            drain(response);
            throw new McpMovedError(elsewhere, undefined, true);
          }
          await readSse(response, opening.signal, (event) => {
            if (event.event === "endpoint") {
              if (named) return undefined;
              opened();
              try {
                resolveEndpoint(messageAddress(event.data, url));
                return undefined;
              } catch (error) {
                fail(error as Error);
                return "stop";
              }
            }
            if (event.event !== "message") return undefined;
            const messages = parseMessages(event.data, this.keptOpen);
            this.hear(messages);
            for (const [id, entry] of this.pending) {
              const message = messages.find((candidate) => answers(candidate, id));
              if (!message) continue;
              this.pending.delete(id);
              try {
                entry.resolve(unwrap(message));
              } catch (error) {
                entry.reject(error instanceof Error ? error : new McpHttpError("protocol", String(error)));
              }
            }
            return undefined;
          }, this.bounds, this.keptOpen);
          fail(new McpHttpError("network", "event stream ended"));
        })
        .catch((error: unknown) => {
          fail(error instanceof McpHttpError ? error : new McpHttpError("network", "event stream failed"));
        });
    });
    return this.sseEndpoint;
  }

  private sseRequest(id: number, body: string, signal: AbortSignal, before: BeforeSending): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const settled = () => {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
      };
      const entry: Pending = {
        resolve: (value) => { settled(); resolve(value); },
        reject: (error) => { settled(); reject(error); },
      };
      const onAbort = () => entry.reject(new McpHttpError("network", "aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, entry);
      this.deliver(body, signal, before).catch((error: unknown) => {
        entry.reject(error instanceof Error ? error : new McpHttpError("network", String(error)));
      });
    });
  }

  /** Server messages that are not this client's responses: notifications
   * go to the caller, requests are answered (answerTo). */
  private hear(messages: JsonRpcMessage[]): void {
    for (const message of messages) {
      if (typeof message.method !== "string") continue;
      if (message.id === undefined) this.onNotification?.(message);
      else if (["string", "number"].includes(typeof idValue(message.id))) {
        this.onAsked?.(message.method);
        void this.answerRequest(message.id, message.method);
      }
    }
  }

  private async answerRequest(id: unknown, method: string): Promise<void> {
    if (this.closed.signal.aborted) return;
    try {
      await this.deliver(answerTo(id, method), AbortSignal.timeout(10_000));
    } catch {
      // the server's own timeout ends what it was waiting for
    }
  }
}

/** The params of Hattera's own initialize, the least a client may say. */
export const handshake = (clientName: string) => ({ protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: "1" } });

/** The answer to a request of the server's own: a ping is answered, as every
 * MCP party must; any other (elicitation, sampling, roots…) is refused at once,
 * since this client offers none of them. Left unanswered, a server waiting on
 * one holds its own reply until the call times out. */
export function answerTo(id: unknown, method: string): string {
  return JSON.stringify(method === "ping"
    ? { jsonrpc: "2.0", id, result: {} }
    : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not supported by this client" } });
}

/** One message as text. `params` are a value to write, or a JsonText. */
export function frameText(head: { id?: number; method: string }, params: unknown): string {
  const frame = JSON.stringify({ jsonrpc: "2.0", ...head });
  if (params === undefined) return frame;
  return `${frame.slice(0, -1)},"params":${JsonText.textOf(params) ?? JSON.stringify(params)}}`;
}

// ── plain http:// through the person's HTTP_PROXY ──
// Node's own env-proxy mode is kept off for an http:// server (Node 24's
// fetch hangs on a plain request sent through it; proxy-env.ts), yet
// an internal http:// server may be reachable only through that proxy, as
// it was for an engine's own client. So such a request is sent to the proxy
// itself, in absolute form, the way curl and the engines do. https:// stays
// with fetch and its CONNECT tunnel.

/** Hosts never sent through a proxy: this computer. */
function isLoopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether NO_PROXY (curl's rules: a name matches itself and its
 * subdomains, a leading dot or `*.` is ignored, `*` matches everything, an
 * optional port must match) or loopback keeps `target` off the proxy. */
export function bypassesProxy(target: URL, noProxy: string): boolean {
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isLoopback(host)) return true;
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    const hostPort = !bracketed && entry.split(":").length === 2 ? entry.split(":") : undefined;
    const name = (bracketed?.[1] ?? hostPort?.[0] ?? entry).replace(/^\*?\./, "");
    const entryPort = bracketed?.[2] ?? hostPort?.[1];
    if (entryPort && entryPort !== port) continue;
    if (name && (host === name || host.endsWith(`.${name}`))) return true;
  }
  return false;
}

/** A fetch that sends plain http:// requests through `env`'s HTTP proxy
 * (http_proxy, then HTTP_PROXY) unless NO_PROXY or loopback exempts them;
 * everything else goes to `fallback`. Undefined when no HTTP proxy is set. */
export function plainHttpProxyFetch(env: Record<string, string | undefined>, fallback: typeof fetch = patientFetch): typeof fetch | undefined {
  const configured = env.http_proxy || env.HTTP_PROXY;
  if (!configured) return undefined;
  let proxy: URL;
  try {
    proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) ? configured : `http://${configured}`);
    if (proxy.protocol !== "http:" && proxy.protocol !== "https:") return undefined;
  } catch { return undefined; }
  const noProxy = [env.no_proxy, env.NO_PROXY].filter(Boolean).join(",");
  const authorization = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`
    : undefined;
  const proxied = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    const body = init.body;
    if (input instanceof Request || target.protocol !== "http:" || bypassesProxy(target, noProxy) || (body != null && typeof body !== "string")) {
      return fallback(input, init);
    }
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    headers.host = target.host;
    if (authorization) headers["proxy-authorization"] = authorization;
    if (typeof body === "string") headers["content-length"] = String(Buffer.byteLength(body));
    return new Promise<Response>((resolve, reject) => {
      const send = proxy.protocol === "https:" ? httpsRequest : httpRequest;
      const request = send({
        host: proxy.hostname.replace(/^\[|\]$/g, ""),
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: init.method ?? "GET",
        path: target.href,
        headers,
        ...(init.signal ? { signal: init.signal } : {}),
      });
      request.on("response", (response: IncomingMessage) => {
        const status = response.statusCode ?? 502;
        const received = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) received.append(name, entry);
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) response.resume();
        try {
          resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, statusText: response.statusMessage, headers: received }));
        } catch (error) {
          response.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      request.on("error", reject);
      request.end(body ?? undefined);
    });
  };
  return proxied as typeof fetch;
}
