// The app gateway as the server uses it. An engine that is given a bot's
// connections gets Hattera's own address for each one that is reached by
// address, and the bearer of its conversation: never the app's address, its
// headers or its sign-in. This module makes that exchange, and knows a
// connection's settings when a call comes in. The route (routes/connections.ts),
// the helpers (supervisor.ts) and the log (call-log.ts) do the rest;
// runtime.ts only wires it.
import { randomUUID, timingSafeEqual } from "node:crypto";

import type { McpServerSpec, RemoteMcpSpec } from "../contracts.ts";
import { type McpOAuthManager, withMcpSignIn } from "../mcp-oauth.ts";
import { createConnectionRoutes } from "../routes/connections.ts";
import type { InternalRouteHandler } from "../routes/table.ts";
import { createConnectionCallLog, type ConnectionCallLogDeps } from "./call-log.ts";
import { createConnectionHelpers, type ConnectionHelpersOptions } from "./supervisor.ts";
import { ConnectionCallError, connectionIdentity, EDITION_HEADER } from "./types.ts";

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
  log: ConnectionCallLogDeps;
  helpers?: Omit<ConnectionHelpersOptions, "settings">;
}

export interface ConnectionGateway {
  route: InternalRouteHandler;
  /** What an engine is given for `servers`. Those that are a command stay as
   * they are, and one that needs a sign-in is left out. `bearer` is asked once,
   * at once, and only when there is a connection to use it for. */
  mount(servers: Record<string, McpServerSpec>, bearer: () => string): Promise<Record<string, McpServerSpec>>;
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
  stop(): Promise<void>;
}

const byAddress = (server: McpServerSpec | undefined): server is RemoteMcpSpec => server !== undefined && "url" in server;

const NOT_RENEWED = "This app's sign-in could not be renewed just now, so the call was not carried out. Try again later.";

export function createConnectionGateway(options: ConnectionGatewayOptions): ConnectionGateway {
  /** Each connection that was given out, as it was configured when last looked
   * at (undefined: not there). It stays here when that changes, so the next
   * change is seen as well. */
  const editions = new Map<string, { of: string | undefined; id: string }>();

  /** The app's address and headers now. `refused`: those it has just answered
   * 401 to, so the sign-in among them is renewed even if it looks valid. */
  async function settings(connection: string, refused?: RemoteMcpSpec): Promise<RemoteMcpSpec | undefined> {
    const token = /^Bearer (.+)$/.exec(refused?.headers.Authorization ?? "")?.[1];
    for (;;) {
      const server = options.server(connection);
      if (!byAddress(server)) return undefined;
      const ready = (await withMcpSignIn({ [connection]: server }, options.signIn, token))[connection];
      // Edited or removed while its sign-in was renewed.
      if (JSON.stringify(options.server(connection)) !== JSON.stringify(server)) continue;
      if (byAddress(ready)) return ready;
      if (options.signIn.authState(connection, server.url) !== "signed-in") return undefined;
      // Signed in still, so this passes: nothing to tell a person to do.
      throw new ConnectionCallError("unavailable", -32603, NOT_RENEWED);
    }
  }

  const helpers = createConnectionHelpers({ ...options.helpers, settings });
  const hasConnection = (connection: string, { botId }: { botId: string }) => {
    const servers = options.serversOf(botId);
    return Object.hasOwn(servers, connection) && byAddress(servers[connection]);
  };
  const route = createConnectionRoutes({ helpers, log: createConnectionCallLog(options.log), hasConnection, edition });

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

  /** What an engine is given for a connection that is reached by address. */
  const inPlaceOf = (connection: string, current: string, headers: Record<string, string> = {}): RemoteMcpSpec =>
    ({ type: "http", url: `${options.origin}${CONNECTIONS_PATH}${connection}`, headers: { ...headers, [EDITION_HEADER]: current } });

  return {
    route,
    async mount(servers, bearer) {
      // Before anything is waited for: what is given out is what is there now.
      const current = new Map(Object.keys(servers).map((name) => [name, edition(name)]));
      if (!Object.values(servers).some(byAddress)) return servers;
      const headers = { Authorization: `Bearer ${bearer()}` };
      const usable = await withMcpSignIn(servers, options.signIn);
      const given: Record<string, McpServerSpec> = {};
      for (const [name, server] of Object.entries(servers)) {
        if (!Object.hasOwn(usable, name)) continue;
        given[name] = byAddress(server)
          ? inPlaceOf(name, current.get(name)!, headers)
          : server;
      }
      return given;
    },
    identity(connection, botId) {
      const servers = options.serversOf(botId);
      if (!Object.hasOwn(servers, connection)) return undefined;
      const server = servers[connection]!;
      return connectionIdentity(byAddress(server) ? inPlaceOf(connection, edition(connection)) : server);
    },
    signInChanged: (connection) => void renew(connection),
    recheck() {
      for (const connection of editions.keys()) edition(connection);
    },
    recheckBot(botId) {
      helpers.closeWhere((connection, caller) => caller.botId === botId && !hasConnection(connection, caller));
    },
    stop: () => helpers.stop(),
  };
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
