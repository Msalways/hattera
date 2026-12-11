// The routing spine's reads, kept in the server cache by key (UI-05): the
// model pool is shown by Settings and by a room's model overrides, and both
// now share one request and every pool edit. After a stream gap the cache
// asks again for whichever of these is on screen.
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import type { PoolResponse, RolesResponse, RoomOverridesResponse, SpineHealthResponse } from "../../shared/routing";
import { useServerResource } from "./server-cache";

const loadPool = () => request(routingRoutes.pool);
const loadRoles = () => request(routingRoutes.roles);
const loadHealth = () => request(routingRoutes.health);

export function useRoutingPool() {
  return useServerResource<PoolResponse>("routing.pool", loadPool);
}

export function useRoutingRoles() {
  return useServerResource<RolesResponse>("routing.roles", loadRoles);
}

export function useRoutingHealth() {
  return useServerResource<SpineHealthResponse>("routing.health", loadHealth);
}

/** Per thread: an override belongs to one room thread. */
export function useRoomOverrides(threadId: string) {
  return useServerResource<RoomOverridesResponse>(`routing.roomOverrides:${threadId}`, () => request(routingRoutes.roomOverrides, { params: { threadId } }));
}
