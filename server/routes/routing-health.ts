// GET /api/routing/health: hattera.db failures behind the routing spine's
// hooks since the spine started (server/routing/spine-health.ts), so the
// owner sees a spine that is failing, or has recovered, at the top of
// Settings, AI, Model routing. A spine that is on in config but failed to
// start answers 200 with status "not_started" and the reason (A3); 409 is
// only for a spine that is off in config. Like the other routing routes it is the
// owner's: the session must hold the admin scope, and a request that
// carries a bot's turn capability is refused with 403.
import type { IncomingMessage } from "node:http";

import type { SpineHealthResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingHealthDeps {
  /** The spine's health, or null while the spine is off in config. */
  health(): SpineHealthResponse | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/routing/health";
const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to see its health.";

export function createRoutingHealthRoutes(deps: RoutingHealthDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    if (path !== PATH || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read the routing spine's health, from Settings or with an administrator session." });
    }
    const health = deps.health();
    if (!health) return json(res, 409, { error: SPINE_OFF, start: { state: "off" } });
    return json(res, 200, health);
  };
}
