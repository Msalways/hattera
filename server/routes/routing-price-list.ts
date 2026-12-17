// The model price list (Hattera's copy of models.dev's catalog), for
// Settings, Model routing: GET /api/routing/price-list says where it came
// from, its date and how its refreshes went; POST .../refresh fetches it now
// ("Refresh now"), for the administrator only, and only where Hattera may
// fetch it by itself (server/model-catalog/refresher.ts). Answers whether or
// not the routing spine is on: the list is not kept in hattera.db.
import type { ModelCatalogRefresher } from "../model-catalog/refresher.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingPriceListDeps {
  refresher: Pick<ModelCatalogRefresher, "status" | "refreshNow">;
}

const OFF_MESSAGE = "Hattera does not fetch the price list on this install.";

export function createRoutingPriceListRoutes(deps: RoutingPriceListDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const read = path === "/api/routing/price-list" && method === "GET";
    const refresh = path === "/api/routing/price-list/refresh" && method === "POST";
    if (!read && !refresh) return PASS;
    res.setHeader("cache-control", "no-store");
    if (read) return json(res, 200, deps.refresher.status());
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can refresh the price list." });
    const { off } = await deps.refresher.refreshNow();
    if (off !== null) return json(res, 409, { error: OFF_MESSAGE, off });
    return json(res, 200, deps.refresher.status());
  };
}
