// The routing spine's reads, kept in the server cache by key (UI-05): the
// model pool is shown by Settings and by a room's model overrides, and both
// now share one request and every pool edit. After a stream gap the cache
// asks again for whichever of these is on screen.
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import type { EnforcementResponse, PoolResponse, PriceListStatus, RolesResponse, RoomOverridesResponse, RunsResponse, RunStatusView, SpineHealthResponse } from "../../shared/routing";
import { useServerResource } from "./server-cache";

const loadPool = () => request(routingRoutes.pool);
const loadRoles = () => request(routingRoutes.roles);
const loadHealth = () => request(routingRoutes.health);
const loadEnforcement = () => request(routingRoutes.enforcement);
const loadPriceList = () => request(routingRoutes.priceList);

export const ROUTING_POOL_KEY = "routing.pool";

export function useRoutingPool() {
  return useServerResource<PoolResponse>(ROUTING_POOL_KEY, loadPool);
}

export function useRoutingRoles() {
  return useServerResource<RolesResponse>("routing.roles", loadRoles);
}

/** The spine's health: a `health.changed` frame asks it again. */
export const ROUTING_HEALTH_KEY = "routing.health";

export function useRoutingHealth() {
  return useServerResource<SpineHealthResponse>(ROUTING_HEALTH_KEY, loadHealth);
}

/** Each engine's per-call enforcement check and the owner's word. */
export function useRoutingEnforcement() {
  return useServerResource<EnforcementResponse>("routing.enforcement", loadEnforcement);
}

/** Where the model price list came from, its date and its refreshes. */
export function useRoutingPriceList() {
  return useServerResource<PriceListStatus>("routing.priceList", loadPriceList);
}

/** Every runs key starts with this: a `run.changed` frame asks each again. */
export const RUNS_KEY_PREFIX = "routing.runs";

/** The runs list, newest first, optionally of one status. Kept live by
 * `run.changed` frames (UI-06): no Refresh. */
export function useRoutingRuns(status: RunStatusView | "") {
  return useServerResource<RunsResponse>(`${RUNS_KEY_PREFIX}:${status || "all"}`, () => request(routingRoutes.runs, { query: { status: status || undefined } }));
}

/** Per thread: an override belongs to one room thread. */
export function useRoomOverrides(threadId: string) {
  return useServerResource<RoomOverridesResponse>(`routing.roomOverrides:${threadId}`, () => request(routingRoutes.roomOverrides, { params: { threadId } }));
}
