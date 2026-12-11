// GET /api/presence (SV-03): every bot's presence, for a client that missed
// frames (a stream gap, a first load). Trimmed the way presence.changed
// frames are: the owner's session gets it whole, any other session only what
// a teammate may see (shared/api/presence.ts presenceForPeer), and a member
// whose bots are restricted only the bots, threads and rooms it may see.
import { presenceForPeer, type Presence, type PresenceResponse } from "../../shared/api/presence.ts";
import { memberPresence, type VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface PresenceRouteDeps {
  /** Every bot's presence, whole. */
  presence(): Presence[];
  visibleFor(auth: RequestAuth): VisibleSet;
}

export function presenceFor(auth: RequestAuth, all: readonly Presence[], visible: VisibleSet): Presence[] {
  if (auth.scopes.includes("admin")) return [...all];
  return all.flatMap((presence) => memberPresence(presenceForPeer(presence), visible) ?? []);
}

export function createPresenceRoutes(deps: PresenceRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== "/api/presence") return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const body: PresenceResponse = { presence: presenceFor(auth, deps.presence(), deps.visibleFor(auth)) };
    return json(res, 200, body);
  };
}
