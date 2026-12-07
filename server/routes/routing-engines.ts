// GET /api/routing/engines: the engine capability registry (P1-03), read-only.
// Always on: it changes nothing, so it does not wait for the routingSpine
// setting that gates the routing spine's writes.
import { engineCapabilities, type EngineCapabilityDeps } from "../routing/capabilities.ts";
import type { EngineCapabilitiesResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createRoutingEngineRoutes(deps: EngineCapabilityDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (!(method === "GET" && path === "/api/routing/engines")) return PASS;
    const body: EngineCapabilitiesResponse = { engines: await engineCapabilities(deps) };
    res.setHeader("cache-control", "no-store");
    return json(res, 200, body);
  };
}
