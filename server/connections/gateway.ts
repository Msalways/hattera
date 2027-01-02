// The app gateway as the server uses it. An engine that is given a bot's
// connections gets Hattera's own address for each one, whether the app is
// reached by address or is a program on this computer, and the bearer of its
// conversation: never the app's address, its headers or its sign-in, nor a
// program's command, arguments or environment. This module makes that exchange, and knows a
// connection's settings when a call comes in. The route (routes/connections.ts),
// the helpers (supervisor.ts) and the log (call-log.ts) do the rest;
// runtime.ts only wires it.
import { randomUUID, timingSafeEqual } from "node:crypto";

import { type AwakeLimit, awakeLimit } from "../awake-limit.ts";
import type { McpServerSpec, RemoteMcpSpec } from "../contracts.ts";
import { spillDir } from "../mcp-gate-config.ts";
import { REMOTE_MCP_STARTUP_MS } from "../mcp-http.ts";
import { type McpOAuthManager, withMcpSignIn } from "../mcp-oauth.ts";
import { workspaceVariables } from "../procs.ts";
import { createConnectionRoutes } from "../routes/connections.ts";
import type { InternalRouteHandler } from "../routes/table.ts";
import { createConnectionCallLog, type ConnectionCallLogDeps } from "./call-log.ts";
import { toolFailed } from "./frame.ts";
import type { MissingApp } from "./missing.ts";
import { createConnectionHelpers, type ConnectionHelpersOptions } from "./supervisor.ts";
import { type CatalogSize, type CatalogTool, catalogSize, searchedTogether } from "../mcp-directory.ts";
import { knownOfTool } from "./rights.ts";
import { type ConnectionCaller, ConnectionCallError, connectionIdentity, type ConnectionSession, EDITION_HEADER, NotLooked, SEARCHED_HEADER } from "./types.ts";

export const CONNECTIONS_PATH = "/api/internal/connections/";

export interface ConnectionGatewayOptions {
  /** Hattera's own address on this computer. */
  origin: string;
  /** The connections this bot has now. */
  serversOf(botId: string): Record<string, McpServerSpec>;
  /** A connection as it is configured now; undefined while it is switched off,
   * removed, or not allowed by the company. */
  server(connection: string): McpServerSpec | undefined;
  signIn: McpOAuthManager;
  /** A connection that was given out is not what it was: edited, removed,
   * switched off or on, signed in to anew or out of. */
  onChange?(connection: string): void;
  /** Whether a turn of this conversation is running. */
  working?(caller: ConnectionCaller): boolean;
  log: ConnectionCallLogDeps;
  helpers?: Omit<ConnectionHelpersOptions, "settings" | "place" | "working">;
  openingMs?: typeof OPENING_MS;
}

/** What a turn hears of while its apps are opened. */
export interface OpeningNews {
  /** It has waited for a while, and still waits for these. */
  waits?(connections: string[]): void;
  /** Later in the turn: the engine asked this one for its tools and got none. */
  unlisted?(app: MissingApp): void;
}

/** One call of a look, as the JSON text of the app's answer. */
export type AskApp = (args: Record<string, unknown>) => Promise<string>;

export interface ConnectionGateway {
  route: InternalRouteHandler;
  /** What an engine is given for `servers`. One that needs a sign-in is left
   * out. `bearer` is asked once, at once, and only when there is a connection to
   * use it for. */
  mount(servers: Record<string, McpServerSpec>, bearer: () => string): Promise<Record<string, McpServerSpec>>;
  /** Opens what a turn's engine is given (`given`, by mount), before the engine
   * starts: which of the bot's connections (`wanted`) the turn has to go
   * without. `news` are those the person has not been told of in this
   * conversation. Settles early when the conversation is stopped. */
  open(caller: ConnectionCaller, wanted: readonly string[], given: Record<string, McpServerSpec>, tell?: OpeningNews): Promise<{ missing: MissingApp[]; news: MissingApp[] }>;
  /** `given` as an engine gets it that does not search tools itself: of the
   * bot's connections, those that are too much to list beside the others are
   * marked to be searched. `uses`: the tools this bot may use. Counts a
   * connection's tools once, until its settings change; one that does not say
   * them in time is not counted. The same connections get the same answer, so
   * a conversation's tools stay as they were from turn to turn. */
  listed(caller: ConnectionCaller, given: Record<string, McpServerSpec>, uses?: (connection: string, tool: string) => boolean, own?: CatalogSize): Promise<Record<string, McpServerSpec>>;
  /** The tools of a connection that Hattera may call itself to look what is new
   * there: those that only read. */
  toolsOf(connection: string, signal: AbortSignal): Promise<CatalogTool[]>;
  /** Hattera looks into an app itself, for a routine: `work` gets the one tool to
   * ask, as often as it needs, and says when it `brought` something new. There
   * is no bot and no card behind this, so it is checked here, at each look and
   * before each call, that the connection is on and allowed and that the tool
   * only reads. Throws NotLooked when it is not so, and otherwise what a call
   * throws. A program runs only as long as the look. */
  look<T>(connection: string, tool: string, signal: AbortSignal, work: (ask: AskApp, brought: () => void) => Promise<T>): Promise<T>;
  /** What the bot's connection is now (connectionIdentity), as an engine would
   * be given it; undefined when the bot does not have it. */
  identity(connection: string, botId: string): string | undefined;
  /** Somebody signed in to this app, or out of it. */
  signInChanged(connection: string): void;
  /** Settings or the company's policy changed: ends what is under way with
   * every connection that is not what it was. */
  recheck(): void;
  /** This bot changed or was deleted: ends what it has under way with the
   * connections it has no longer. */
  recheckBot(botId: string): void;
  /** A turn starts, and its engine works in this folder: the conversation's
   * programs do as well. Undefined: in the home folder, as an engine then does.
   * `confined`: a guest's turn, or one on text from outside. Its programs do
   * not get the person's desktop session. */
  worksIn(caller: ConnectionCaller, folder: string | undefined, confined: boolean): void;
  /** The conversation was stopped or deleted: ends its programs, which could go
   * on with what they were asked to do. */
  endPrograms(threadId: string): void;
  /** For a folder that is to be deleted (ConnectionSupervisor). */
  endProgramsIn(folder: string): Promise<{ ended: number; left: number }>;
  isProgram(pid: number): boolean;
  stop(): Promise<void>;
}

const byAddress = (server: McpServerSpec | undefined): server is RemoteMcpSpec => server !== undefined && "url" in server;

/** How long a turn waits for an app: as long as the handshake may take, but not
 * (`again`) for one that could not be opened the last time, whoever's turn it
 * was. The person is told that it waits after `noted`. */
const OPENING_MS = { first: REMOTE_MCP_STARTUP_MS, again: 5_000, noted: 2_000 };
/** The most pages of one connection's tools that are counted. */
const COUNTED_PAGES = 100;

/** Hattera itself, when it looks into an app. No bot and no conversation has
 * these ids, so it shares neither their rights nor their sessions. */
const HATTERA: ConnectionCaller = { botId: "hattera", threadId: "routines" };

interface Without {
  edition: string;
  why: MissingApp["why"];
}

const NOT_RENEWED = "This app's sign-in could not be renewed just now, so the call was not carried out. Try again later.";

export function createConnectionGateway(options: ConnectionGatewayOptions): ConnectionGateway {
  const openingMs = options.openingMs ?? OPENING_MS;
  /** Each connection that was given out, as it was configured when last looked
   * at (undefined: not there). It stays here when that changes, so the next
   * change is seen as well. */
  const editions = new Map<string, { of: string | undefined; id: string }>();

  /** The app's address and headers now, or its command. `refused`: headers it
   * has just answered 401 to, so the sign-in among them is renewed even if it
   * looks valid. */
  async function settings(connection: string, refused?: RemoteMcpSpec): Promise<McpServerSpec | undefined> {
    const token = /^Bearer (.+)$/.exec(refused?.headers.Authorization ?? "")?.[1];
    for (;;) {
      const server = options.server(connection);
      if (!byAddress(server)) return server;
      const ready = (await withMcpSignIn({ [connection]: server }, options.signIn, token))[connection];
      // Edited or removed while its sign-in was renewed.
      if (JSON.stringify(options.server(connection)) !== JSON.stringify(server)) continue;
      if (byAddress(ready)) return ready;
      if (options.signIn.authState(connection, server.url) !== "signed-in") return undefined;
      // Signed in still, so this passes: nothing to tell a person to do.
      throw new ConnectionCallError("unavailable", -32603, NOT_RENEWED);
    }
  }

  /** Where each bot of a thread works, as its last turn had it. */
  const places = new Map<string, Map<string, { folder: string | undefined; screen: boolean }>>();

  /** The connections each conversation went without in its last turn, and their
   * edition then: a person is told once, and again after a change. */
  const without = new Map<string, Map<string, Without>>();
  /** The connections that could not be opened the last time, by anybody, and
   * their edition then. */
  const down = new Map<string, string>();
  /** Who hears of each conversation's apps in its turn. */
  const news = new Map<string, OpeningNews>();
  /** What waits for apps to open, by thread. */
  const openings = new Map<string, Set<AbortController>>();

  const helpers = createConnectionHelpers({
    ...options.helpers, settings,
    place(caller) {
      const place = places.get(caller.threadId)?.get(caller.botId);
      return { ...place, ...(place?.folder ? { env: workspaceVariables(place.folder) } : {}), spillDir: spillDir(caller.threadId) };
    },
    working: (caller) => options.working?.(caller) ?? false,
  });
  const hasConnection = (connection: string, { botId }: { botId: string }) => Object.hasOwn(options.serversOf(botId), connection);
  const log = createConnectionCallLog(options.log);
  const route = createConnectionRoutes({ helpers, log, hasConnection, edition, unlisted });

  const keyOf = ({ botId, threadId }: ConnectionCaller) => JSON.stringify([botId, threadId]);

  /** The person is told now, and the bot in its next turn, if it is so then. */
  function unlisted(name: string, caller: ConnectionCaller): void {
    const key = keyOf(caller);
    const last = without.get(key)?.get(name);
    const now: Without = { edition: edition(name), why: "tools" };
    without.set(key, new Map(without.get(key)).set(name, now));
    if (last?.edition !== now.edition || last.why !== now.why) news.get(key)?.unlisted?.({ name, why: now.why });
  }

  /** Opens the session that the engine gets. Why the app cannot be used, if so. */
  async function openedFor(connection: string, caller: ConnectionCaller, signal: AbortSignal): Promise<MissingApp["why"] | undefined> {
    const last = without.get(keyOf(caller))?.get(connection);
    let open = false;
    try {
      const session = await helpers.session(connection, caller);
      await session.request("initialize", undefined, signal);
      open = true;
      if (last?.why === "tools" && last.edition === edition(connection)) await session.request("tools/list", undefined, signal);
      return undefined;
    } catch (error) {
      if (open) return "tools";
      return error instanceof ConnectionCallError && error.kind === "credentials" ? "sign-in" : "unreachable";
    }
  }

  /** Every tool of a connection, by the edition it was read from. */
  const catalogs = new Map<string, { edition: string; tools: CatalogTool[] }>();

  async function catalogOf(connection: string, caller: ConnectionCaller, signal: AbortSignal): Promise<CatalogTool[]> {
    const now = edition(connection);
    const known = catalogs.get(connection);
    if (known?.edition === now) return known.tools;
    const tools = await listTools(await helpers.session(connection, caller), signal);
    if (edition(connection) === now) catalogs.set(connection, { edition: now, tools });
    return tools;
  }

  async function listTools(session: ConnectionSession, signal: AbortSignal, allowed?: () => boolean): Promise<CatalogTool[]> {
    const tools: CatalogTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < COUNTED_PAGES; page += 1) {
      const answer = JSON.parse(await session.request("tools/list", cursor === undefined ? undefined : JSON.stringify({ cursor }), signal, allowed)) as { tools?: unknown; nextCursor?: unknown };
      if (Array.isArray(answer.tools)) tools.push(...answer.tools.filter((tool): tool is CatalogTool => typeof tool?.name === "string"));
      if (typeof answer.nextCursor !== "string" || answer.nextCursor === cursor) break;
      cursor = answer.nextCursor;
    }
    return tools;
  }

  /** Looks of Hattera's own that are under way, by connection. */
  const looks = new Map<string, number>();

  /** What Hattera does itself with an app that is there now, and with the tools
   * there that only read. */
  async function lookingAt<T>(connection: string, signal: AbortSignal, work: (session: ConnectionSession, tools: CatalogTool[], allowed: () => boolean) => Promise<T>): Promise<T> {
    const server = options.server(connection);
    if (!server) throw new NotLooked("gone");
    const id = edition(connection);
    const allowed = () => edition(connection) === id;
    looks.set(connection, (looks.get(connection) ?? 0) + 1);
    let session: ConnectionSession | undefined;
    try {
      session = await helpers.session(connection, HATTERA);
      const tools = (await listTools(session, signal, allowed)).filter((tool) => onlyReads(connection, server, tool));
      return await work(session, tools, allowed);
    } catch (error) {
      const now = options.server(connection);
      if (!now) throw new NotLooked("gone");
      const signedOut = error instanceof ConnectionCallError && error.kind === "credentials";
      if (signedOut || (byAddress(now) && options.signIn.authState(connection, now.url) === "needs-sign-in")) throw new NotLooked("signed-out");
      throw error;
    } finally {
      const left = looks.get(connection)! - 1;
      if (left) looks.set(connection, left);
      else {
        looks.delete(connection);
        // What a program may have only once, it does not keep from anybody.
        if (!byAddress(server)) await session?.close();
      }
    }
  }

  const configured = (connection: string) => JSON.stringify(options.server(connection)) as string | undefined;

  /** The connection's edition now: another one whenever its settings are not
   * those of the last look, which also ends what was under way. */
  function edition(connection: string): string {
    const held = editions.get(connection);
    if (held && held.of === configured(connection)) return held.id;
    return renew(connection);
  }

  function renew(connection: string): string {
    const known = editions.has(connection);
    const id = randomUUID();
    editions.set(connection, { of: configured(connection), id });
    if (known) {
      void helpers.reset(connection);
      options.onChange?.(connection);
    }
    return id;
  }

  /** What an engine is given for a connection. */
  const inPlaceOf = (connection: string, current: string, headers: Record<string, string> = {}): RemoteMcpSpec =>
    ({ type: "http", url: `${options.origin}${CONNECTIONS_PATH}${connection}`, headers: { ...headers, [EDITION_HEADER]: current } });

  return {
    route,
    async mount(servers, bearer) {
      // Before anything is waited for: what is given out is what is there now.
      const current = new Map(Object.keys(servers).map((name) => [name, edition(name)]));
      if (!current.size) return {};
      const headers = { Authorization: `Bearer ${bearer()}` };
      const usable = await withMcpSignIn(servers, options.signIn);
      const given: Record<string, McpServerSpec> = {};
      for (const name of Object.keys(servers)) if (Object.hasOwn(usable, name)) given[name] = inPlaceOf(name, current.get(name)!, headers);
      return given;
    },
    async open(caller, wanted, given, tell = {}) {
      const key = keyOf(caller);
      const told = without.get(key) ?? new Map<string, Without>();
      news.set(key, tell);
      const stop = new AbortController();
      const stops = openings.get(caller.threadId) ?? new Set();
      openings.set(caller.threadId, stops.add(stop));
      const waiting = new Set<string>();
      const noted = setTimeout(() => { if (waiting.size && !stop.signal.aborted) tell.waits?.([...waiting]); }, openingMs.noted);
      const opened = await Promise.all(wanted.map(async (name): Promise<MissingApp | undefined> => {
        // Left out by mount: no sign-in, or one that could not be renewed.
        if (!Object.hasOwn(given, name)) return { name, why: "sign-in" };
        const id = edition(name);
        const opening = openedFor(name, caller, stop.signal).then((why) => {
          // Also when the turn no longer waits for it.
          if (stop.signal.aborted || edition(name) !== id) return why;
          if (why && why !== "tools") down.set(name, id);
          else down.delete(name);
          return why;
        });
        let limit: AwakeLimit | undefined;
        waiting.add(name);
        const why = await Promise.race([opening, new Promise<"unreachable">((resolve) => {
          limit = awakeLimit(down.get(name) === id ? openingMs.again : openingMs.first, () => {
            down.set(name, id);
            resolve("unreachable");
          });
        })]);
        limit?.cancel();
        waiting.delete(name);
        return why && { name, why };
      }));
      clearTimeout(noted);
      stops.delete(stop);
      if (!stops.size && openings.get(caller.threadId) === stops) openings.delete(caller.threadId);
      const missing = opened.filter((app) => app !== undefined);
      if (stop.signal.aborted) return { missing, news: [] };
      const now = new Map(missing.map(({ name, why }) => [name, { edition: edition(name), why }]));
      if (now.size) without.set(key, now);
      else without.delete(key);
      return { missing, news: missing.filter(({ name, why }) => told.get(name)?.edition !== now.get(name)!.edition || told.get(name)?.why !== why) };
    },
    async listed(caller, given, uses = () => true, own) {
      const names = Object.keys(given);
      if (!names.length) return given;
      const stop = new AbortController();
      const stops = openings.get(caller.threadId) ?? new Set();
      openings.set(caller.threadId, stops.add(stop));
      const limit = awakeLimit(openingMs.again, () => stop.abort());
      const sizes = new Map<string, CatalogSize>();
      await Promise.all(names.map(async (name) => {
        try { sizes.set(name, catalogSize((await catalogOf(name, caller, stop.signal)).filter((tool) => uses(name, tool.name)))); }
        catch { /* the engine asks it for its tools itself, and is told why not */ }
      }));
      limit.cancel();
      stops.delete(stop);
      if (!stops.size && openings.get(caller.threadId) === stops) openings.delete(caller.threadId);
      const searched = new Set(searchedTogether(sizes, own));
      return Object.fromEntries(names.map((name) => {
        const server = given[name]!;
        return [name, searched.has(name) && "url" in server ? { ...server, headers: { ...server.headers, [SEARCHED_HEADER]: "1" } } : server];
      }));
    },
    toolsOf: (connection, signal) => lookingAt(connection, signal, async (_, tools) => tools),
    look: (connection, tool, signal, work) => lookingAt(connection, signal, async (session, tools, allowed) => {
      if (!tools.some(({ name }) => name === tool)) throw new NotLooked("gone");
      const calls: { at: number; sentBytes: number; receivedBytes: number }[] = [];
      const logged = (at: number, sentBytes: number) => log.begin({ caller: HATTERA, connection, act: { kind: "tool", name: tool }, method: "tools/call", sentBytes, at });
      let news = false;
      const done = await work(async (args) => {
        const params = JSON.stringify({ name: tool, arguments: args }), at = Date.now(), sentBytes = Buffer.byteLength(params);
        try {
          const answer = await session.request("tools/call", params, signal, allowed);
          const receivedBytes = Buffer.byteLength(answer);
          if (toolFailed(answer)) logged(at, sentBytes)("tool-error", receivedBytes);
          else calls.push({ at, sentBytes, receivedBytes });
          return answer;
        } catch (error) {
          logged(at, sentBytes)(error instanceof ConnectionCallError ? error.kind : "outcome-unknown");
          throw error;
        }
      }, () => { news = true; });
      if (news) for (const call of calls) logged(call.at, call.sentBytes)("ok", call.receivedBytes);
      return done;
    }),
    identity(connection, botId) {
      return hasConnection(connection, { botId }) ? connectionIdentity(inPlaceOf(connection, edition(connection))) : undefined;
    },
    signInChanged: (connection) => void renew(connection),
    recheck() {
      for (const connection of editions.keys()) edition(connection);
    },
    recheckBot(botId) {
      helpers.closeWhere((connection, caller) => caller.botId === botId && !hasConnection(connection, caller));
    },
    worksIn({ botId, threadId }, folder, confined) {
      const thread = places.get(threadId) ?? new Map<string, { folder: string | undefined; screen: boolean }>();
      places.set(threadId, thread.set(botId, { folder, screen: !confined }));
    },
    endPrograms(threadId) {
      // The next turn says where it works.
      places.delete(threadId);
      for (const opening of openings.get(threadId) ?? []) opening.abort();
      helpers.closeWhere((connection, caller) => caller.threadId === threadId && !byAddress(options.server(connection)));
    },
    endProgramsIn: (folder) => helpers.endProgramsIn(folder),
    isProgram: (pid) => helpers.isProgram(pid),
    stop: () => helpers.stop(),
  };
}

/** Whether all this tool does is read, as far as anything is known of it now. */
export function onlyReads(app: string, server: McpServerSpec, { name, annotations }: CatalogTool): boolean {
  const { readOnlyHint: readOnly, destructiveHint: destructive } = (annotations && typeof annotations === "object" ? annotations : {}) as Record<string, unknown>;
  const { rights, runsAnything, readsThrough } = knownOfTool(app, { ...server, enabled: true }, name, { readOnly, destructive });
  return rights?.length === 1 && rights[0] === "read" && !runsAnything && !readsThrough;
}

/** Whether this is a connection's request with a bearer that belongs to a
 * conversation, but whose turn is over. An engine lives on between turns and
 * may read 401 as "sign in to this app", so it is told to come back instead
 * (503). `held`: the bearers conversations have for their connections. */
export function betweenTurns(path: string, authorization: string | string[] | undefined, held: Iterable<string>): boolean {
  if (!path.startsWith(CONNECTIONS_PATH) || typeof authorization !== "string") return false;
  const got = Buffer.from(authorization);
  return [...held].some((token) => {
    const expected = Buffer.from(`Bearer ${token}`);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
export const BETWEEN_TURNS = "This bot is not working on anything now, so nothing was performed. Its apps can be used again in its next turn.";
