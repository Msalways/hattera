// A stdio facade for HTTP/SSE MCP servers: how every engine except Claude
// Code reaches them. Its upstream handshake is OMB's own (RemoteMcpClient,
// the one Settings → Test uses), never the engine's: an engine's client adds
// capability fields a strict server refuses. Configuration stays in private
// environment data; stdout contains only protocol frames.
//
// A driver whose engine cannot search tools on its own also sets
// OMB_REMOTE_MCP_DIRECTORY. Then a big catalog is searched instead of listed
// (mcp-directory.ts): tools/list answers search_tools, describe_tool and
// call_tool, the upstream catalog is read once per process and again after
// the server says it changed, and a small catalog still passes through. The
// same setting carries the bot's tool selection, so search, describe and
// call_tool only ever see the tools the bot may use.
import { createInterface } from "node:readline";
import { allowsTool, parseToolScope, type ToolScope } from "../shared/tool-scope.ts";

import type { ValidateFunction } from "ajv";
import {
  CALL_TOOL,
  DESCRIBE_TOOL,
  INSTRUCTIONS_CHARS,
  SEARCH_TOOL,
  SELECTION_EXCLUDES,
  ToolDirectory,
  bounded,
  searchesCatalog,
  type CatalogTool,
  type DirectoryContext,
} from "./mcp-directory.ts";
import {
  type BeforeSending,
  MAX_REMOTE_MCP_BYTES,
  McpHttpError,
  McpRpcError,
  NO_USABLE_ANSWER,
  OUTCOME_UNKNOWN,
  REMOTE_MCP_CONFIG_ENV,
  REMOTE_MCP_STARTUP_MS,
  RemoteMcpClient,
  plainHttpProxyFetch,
  refusesRequest,
  remoteMcpSpec,
} from "./mcp-http.ts";
import { awakeSignal } from "./awake-limit.ts";
import { EDITION_HEADER, NOT_PERFORMED_CODE, OUTCOME_UNKNOWN_CODE, SEARCHED_HEADER } from "./connections/types.ts";
import { CREDENTIALS_REFUSED, addressProblem, remoteErrorCleaner } from "./mcp-remote-errors.ts";
import { NEGOTIATED_TOOL_CALL_FIELDS, idValue, mcpLine, misspellsToolMethod, readMcpMessage, type McpRequest } from "./mcp-frame.ts";
import { lenientToolValidator, schemaProblems } from "./mcp-schema-validator.ts";

type Json = Record<string, unknown>;
function isRecord(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function requestKey(id: unknown): string | undefined {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? `${typeof id}:${id}` : undefined;
}
function send(frame: unknown): void { process.stdout.write(`${mcpLine(frame)}\n`); }
function error(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id: requestKey(idValue(id)) ? id : null, error: { code, message } });
}
function fail(message: string): never {
  process.stderr.write(`mcp-remote-proxy: ${message}\n`);
  process.exit(1);
}

/** A refusal of our own: its words carry nothing remote, so they are relayed. */
class Refusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const SETTINGS = ["OMB_REMOTE_MCP_SERVER", "OMB_REMOTE_MCP_DIRECTORY"];
/** Codex hands every MCP child one shared environment, so a mount there
 * names its own private record (`--config-env NAME`) holding the same
 * settings. Either way they leave this process's environment once read. */
function privateSettings(): Record<string, string | undefined> {
  if (process.argv.length === 2) {
    const settings = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));
    for (const name of SETTINGS) delete process.env[name];
    return settings;
  }
  const key = process.argv[3];
  if (process.argv.length !== 4 || process.argv[2] !== "--config-env" || !key || !REMOTE_MCP_CONFIG_ENV.test(key)) return {};
  const raw = process.env[key];
  delete process.env[key];
  try {
    const value: unknown = JSON.parse(raw ?? "");
    if (isRecord(value) && Object.entries(value).every(([name, setting]) => SETTINGS.includes(name) && typeof setting === "string")) {
      return value as Record<string, string>;
    }
  } catch { /* invalid private config */ }
  return {};
}

const settings = privateSettings();
let spec;
try { spec = remoteMcpSpec(JSON.parse(settings.OMB_REMOTE_MCP_SERVER ?? "")); } catch { /* invalid private config */ }
if (!spec) fail("invalid remote MCP configuration");

/** The directory's settings: which server this is (the name tool selections
 * use) and the bot's selection. Present but invalid never becomes a proxy
 * without them: a selection that cannot be read must not widen to all. */
function directorySettings(raw: string | undefined): { server: string; scope: ToolScope | undefined } | undefined {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && typeof value.name === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value.name)
      && Object.keys(value).every((key) => key === "name" || key === "toolScope")) {
      const parsed = parseToolScope(value.toolScope);
      if (parsed.ok) return { server: value.name, scope: parsed.scope };
    }
  } catch { /* reported below */ }
  return fail("invalid tool directory configuration");
}
const directory = directorySettings(settings.OMB_REMOTE_MCP_DIRECTORY);

const remoteErrorText = remoteErrorCleaner(spec);
/** The address is Hattera's own gateway, which says when nothing was performed. */
const throughGateway = spec.headers[EDITION_HEADER] !== undefined;
const allowed = (name: string) => !directory?.scope || allowsTool(directory.scope, { kind: "mcp", server: directory.server, name });

// ── the directory (only with OMB_REMOTE_MCP_DIRECTORY) ──

/** The bot's part of the upstream catalog, and whether it is searched. */
interface Catalog { tools: ToolDirectory; searched: boolean }
const CATALOG_PAGES = 100;
const CATALOG_MS = 120_000;
let catalog: Catalog | undefined;
let loading: Promise<Catalog> | undefined;
let generation = 0;
/** From the start when the bot's servers are too much to list together
 * (SEARCHED_HEADER). Once searched, always searched in this process: the engine
 * was handed call_tool, and a tool it found must stay reachable through it. */
let searching = spec.headers[SEARCHED_HEADER] !== undefined;
const context: DirectoryContext = { server: directory?.server ?? "" };

const closed = new AbortController();
/** An http:// server behind the person's HTTP proxy is reached through it. */
const viaProxy = plainHttpProxyFetch(process.env);
const connect = () => new RemoteMcpClient(spec, {
  maxBytes: MAX_REMOTE_MCP_BYTES,
  ...(viaProxy ? { fetch: viaProxy } : {}),
  onNotification: (message) => {
    // The catalog changed upstream: read it again on the next request.
    if (directory && message.method === "notifications/tools/list_changed") {
      generation += 1;
      catalog = undefined;
      loading = undefined;
    }
    send(message);
  },
});
const NAME = "Hattera tool proxy";
let client = connect();
let opened: Promise<unknown> = Promise.resolve();
/** Whose session the server does not know any more, or could not be opened. */
let gone: RemoteMcpClient | undefined;
/** The server's session as it is now. It ends with the older transport's one
 * stream, which carries every answer, or when the server says that it does not
 * know it: the next request opens another, as an engine's own client would. */
async function session(): Promise<RemoteMcpClient> {
  if (client.streamEnded || client === gone) {
    void client.close();
    const next = client = connect();
    opened = next.initialize(NAME, awakeSignal(REMOTE_MCP_STARTUP_MS));
    opened.catch(() => {
      gone = next;
      return next.close();
    });
  }
  await opened;
  return client;
}
/** A request in that session. A server that does not know it did not take the
 * request, so that is sent once more in a new one. */
async function ask(method: string, params: unknown, signal: AbortSignal, before?: BeforeSending): Promise<unknown> {
  const current = await session();
  try { return await current.request(method, params, signal, before); }
  catch (failure) {
    if (!await current.lostSession(failure, signal)) throw failure;
    if (client === current) gone = current;
    const next = await session().catch(() => { throw failure; });
    return next.request(method, params, signal, before);
  }
}
/** The engine's own handshake. */
function initialize(signal: AbortSignal): Promise<unknown> {
  if (client.streamEnded || client === gone) client = connect();
  return client.initialize(NAME, signal);
}
const pending = new Map<string, AbortController>();
const tasks = new Set<Promise<void>>();
let initialized = false;
let closing = false;

/** Every page of the upstream catalog, read under its own deadline so a
 * cancelled first request does not cancel it for the next one. */
async function readCatalog(): Promise<CatalogTool[]> {
  const signal = AbortSignal.any([closed.signal, awakeSignal(CATALOG_MS)]);
  const tools: CatalogTool[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < CATALOG_PAGES; page += 1) {
    const result = await ask("tools/list", cursor === undefined ? {} : { cursor }, signal);
    if (!isRecord(result) || !Array.isArray(result.tools)) throw new Error("invalid tool catalog");
    for (const tool of result.tools) {
      if (isRecord(tool) && typeof tool.name === "string" && tool.name.trim()) tools.push(tool as CatalogTool);
    }
    const next = result.nextCursor;
    if (next === undefined || next === null || next === "") return tools;
    if (typeof next !== "string" || cursors.has(next)) throw new Error("invalid catalog cursor");
    cursors.add(next);
    cursor = next;
  }
  throw new Error("tool catalog has too many pages");
}

/** One forgiving validator per tool definition (lenientToolValidator), or
 * null where there is none worth running. The server enforces its own
 * schema either way: a tool without a validator, or one whose validator
 * throws (a schema that refers to itself forever), is called unchecked. */
const validators = new WeakMap<CatalogTool, ValidateFunction | null>();
function argumentProblems(tool: CatalogTool, args: Json): string[] | undefined {
  let validate = validators.get(tool);
  if (validate === undefined) {
    validate = lenientToolValidator(tool.inputSchema);
    validators.set(tool, validate);
  }
  if (!validate) return undefined;
  try { return validate(args) ? undefined : schemaProblems(validate.errors); }
  catch { return undefined; }
}

/** Settles with `promise`, or rejects when this request's own signal fires. */
function raced<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function currentCatalog(signal: AbortSignal): Promise<Catalog> {
  if (catalog) return Promise.resolve(catalog);
  if (!loading) {
    const started = generation;
    const read = readCatalog().then((upstream) => {
      const tools = new ToolDirectory(upstream.filter((tool) => allowed(tool.name)), {
        withheld: upstream.filter((tool) => !allowed(tool.name)).map((tool) => tool.name),
        check: argumentProblems,
      });
      searching ||= searchesCatalog(tools.tools);
      const built = { tools, searched: searching };
      if (generation === started) catalog = built;
      return built;
    });
    loading = read;
    void read.catch(() => {}).finally(() => { if (loading === read) loading = undefined; });
  }
  return raced(loading, signal);
}

const LIST_LATE = "This app's list of tools did not come in time, so nothing was sent to it. Try again later.";
/** The catalog for one call, which waits for it no longer than for a list. */
async function catalogFor(signal: AbortSignal): Promise<Catalog> {
  const late = awakeSignal(CATALOG_MS);
  try { return await currentCatalog(AbortSignal.any([signal, late])); }
  catch (failure) { throw late.aborted && !signal.aborted ? new Refusal(-32603, LIST_LATE) : failure; }
}

/** `params` is what to read, `exact` the same params to send on. */
async function callTool(params: unknown, exact: unknown, signal: AbortSignal, before: BeforeSending): Promise<unknown> {
  if (!isRecord(params) || typeof params.name !== "string" || (params.arguments !== undefined && !isRecord(params.arguments))) {
    throw new Refusal(-32602, "Invalid tool call");
  }
  // With the directory on these names always mean the directory: a catalog
  // that uses one of them itself is searched, never listed.
  if (params.name === SEARCH_TOOL) return (await catalogFor(signal)).tools.search(params.arguments);
  if (params.name === DESCRIBE_TOOL) return (await catalogFor(signal)).tools.describe(params.arguments);
  if (params.name === CALL_TOOL) {
    const call = (await catalogFor(signal)).tools.call(params.arguments);
    if ("answer" in call) return call.answer;
    // The catalog holds only selected tools; checked again all the same.
    if (!allowed(call.name)) return { content: [{ type: "text", text: SELECTION_EXCLUDES }], isError: true };
    return ask("tools/call", { ...(isRecord(params._meta) ? { _meta: params._meta } : {}), name: call.name, arguments: exactArguments(exact) }, signal, before);
  }
  // A tool listed while the catalog was small stays callable by its name.
  if (!allowed(params.name)) throw new Refusal(-32602, SELECTION_EXCLUDES);
  return ask("tools/call", exact, signal, before);
}

/** The arguments inside call_tool's own, with every number as written. */
function exactArguments(params: unknown): Json {
  const outer = isRecord(params) && isRecord(params.arguments) ? params.arguments.arguments : undefined;
  return isRecord(outer) ? outer : {};
}

async function directed(message: Json, exact: Json, signal: AbortSignal, before: BeforeSending): Promise<unknown> {
  if (message.method === "initialize") {
    const result = await initialize(signal);
    if (!isRecord(result)) return result;
    const info = isRecord(result.serverInfo) ? result.serverInfo : {};
    const title = typeof info.title === "string" ? info.title : typeof info.name === "string" ? info.name : undefined;
    if (title) context.title = title;
    if (typeof result.instructions !== "string") return result;
    context.instructions = result.instructions;
    return { ...result, instructions: bounded(result.instructions, INSTRUCTIONS_CHARS) };
  }
  if (message.method === "tools/list") {
    // One page holds everything; a cursor is one this proxy never gave.
    if (isRecord(message.params) && message.params.cursor !== undefined) throw new Refusal(-32602, "Invalid cursor");
    const { tools, searched } = await currentCatalog(signal);
    return { tools: searched ? tools.listed(context) : tools.tools };
  }
  if (message.method === "tools/call") return callTool(message.params, exact.params, signal, before);
  return ask(message.method as string, exact.params, signal);
}

async function handle(message: McpRequest, exact: Json): Promise<void> {
  const id = requestKey(message.id);
  if (directory?.scope && misspellsToolMethod(message.method)) {
    error(exact.id, -32601, "Method not found");
    return;
  }
  if (message.method === "notifications/cancelled") {
    const key = isRecord(message.params) ? requestKey(message.params.requestId) : undefined;
    if (key) pending.get(key)?.abort();
    return;
  }
  if (!id) {
    // No notification, and nobody would hear what came of it (mcp-gate.ts).
    if (message.method === "tools/call") { error(exact.id, -32602, "Invalid tool call"); return; }
    // initialize() has already sent this once with its negotiated version.
    if (message.method === "notifications/initialized" && initialized) return;
    try { await (await session()).notify(message.method, exact.params, awakeSignal(30_000)); }
    catch { /* notifications have no reply and must not print remote details */ }
    return;
  }
  if (pending.has(id)) { error(exact.id, -32600, "Duplicate request ID"); return; }
  const controller = new AbortController();
  pending.set(id, controller);
  // A tool call has no deadline of its own here, with the directory or
  // without: the engine keeps its own (Gemini CLI waits ten minutes), or none,
  // and cancels through this proxy, which cancels upstream.
  const calls = message.method === "tools/call";
  const signal = calls ? controller.signal : AbortSignal.any([controller.signal, awakeSignal(30_000)]);
  /** The call went out, so without an answer nobody knows what came of it. */
  let sent = false;
  const before = async () => { sent = calls; };
  try {
    const result = directory
      ? await directed(message, exact, signal, before)
      : message.method === "initialize"
        ? await initialize(signal)
        : await ask(message.method, exact.params, signal, before);
    if (message.method === "initialize") initialized = true;
    send({ jsonrpc: "2.0", id: exact.id, result });
  } catch (failure) {
    // Transport failures may carry URLs or header values: never relayed. A
    // server's own JSON-RPC error is its answer (a bad argument, an unknown
    // id), relayed with its code once nothing configured or secret is left.
    const elsewhere = addressProblem(failure);
    const unsure = sent && !(failure instanceof McpHttpError && (failure.neverSent || refusesRequest(failure)));
    const refused = throughGateway && failure instanceof McpHttpError ? failure.notPerformed : undefined;
    if (refused !== undefined) error(exact.id, NOT_PERFORMED_CODE, decodeURIComponent(refused));
    else if (failure instanceof Refusal) error(exact.id, failure.code, failure.message);
    else if (failure instanceof McpRpcError) error(exact.id, failure.code ?? -32603, remoteErrorText(failure.detail));
    else if (elsewhere) error(exact.id, unsure ? OUTCOME_UNKNOWN_CODE : -32603, unsure ? `${elsewhere} ${OUTCOME_UNKNOWN}` : elsewhere);
    else if (failure instanceof McpHttpError && failure.status === 401) error(exact.id, -32603, CREDENTIALS_REFUSED);
    else if (signal.aborted) error(exact.id, -32800, unsure ? `MCP request cancelled after it had been sent. ${OUTCOME_UNKNOWN}` : "MCP request cancelled");
    else if (unsure) error(exact.id, OUTCOME_UNKNOWN_CODE, NO_USABLE_ANSWER);
    else error(exact.id, -32603, "Remote MCP request failed");
  } finally { pending.delete(id); }
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (closing || !line.trim()) return;
  // With a selection, a call goes on with only the fields it defines, so
  // nothing the checks do not read reaches the server. Without one nothing
  // about the call is judged, and its params go on whole.
  const read = readMcpMessage(line, directory?.scope ? NEGOTIATED_TOOL_CALL_FIELDS : null);
  if (read.kind === "unreadable") { error(null, -32700, "Invalid JSON-RPC frame"); return; }
  if (read.kind !== "request") {
    const id = read.kind === "response" ? read.exact.id : isRecord(read.received) ? read.received.id : null;
    error(id, -32600, "Invalid JSON-RPC request");
    return;
  }
  const task = handle(read.judged, read.exact);
  tasks.add(task);
  void task.finally(() => tasks.delete(task));
});
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  input.close();
  for (const controller of pending.values()) controller.abort();
  closed.abort();
  await Promise.allSettled(tasks);
  await client.close();
  process.exit(0);
}
input.on("close", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
