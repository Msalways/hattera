// The owner's model for one bot in one group thread (P1-21):
//   GET    /api/routing/rooms/:threadId/overrides         every override in the thread
//   PUT    /api/routing/rooms/:threadId/overrides/:botId  body { selection }
//   DELETE /api/routing/rooms/:threadId/overrides/:botId  back to the bot's default
// Answers only while the routing spine is on (features.routingSpine). Like
// the other routing routes it is the owner's: the session must hold the
// admin scope, and a request that carries a bot's turn capability is refused
// with 403 whatever scope its loopback origin gives it.
//
// The selection must be an in-pool entry. A change applies from the bot's
// next turn in the thread; a turn already running keeps its run's selection.
// Every set and clear is one `person` ModelChange of scope `thread`.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { SelectableInstance } from "../default-model-selection.ts";
import type { EngineFacts } from "../routing/delegate.ts";
import type { PoolContext, PoolStore } from "../routing/pool.ts";
import { checkOverride, RoomOverrideError, type RoomTurns } from "../routing/room-turns.ts";
import type { RoomOverridesResponse } from "../../shared/routing.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { syncedPool } from "./routing-pool.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingRoomOverridesDeps extends PoolContext {
  /** The spine's stores, or null while the spine is off. */
  spine(): { pool: PoolStore; roomTurns: RoomTurns } | null;
  /** The registry's describe(), with the person's enabled setting applied. */
  describe(): Promise<readonly SelectableInstance[]>;
  facts(instanceId: string, model: string): EngineFacts | null;
  /** The members of the group that owns this thread, or null when the
   * thread is no group thread. */
  roomMembers(threadId: string): readonly string[] | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to set a model per thread.";
const PATH = /^\/api\/routing\/rooms\/([\w-]+)\/overrides(?:\/([\w-]+))?$/;
const OWNER_ACTOR = "person";

const label = z.string().trim().min(1).max(80);
const body = z.strictObject({
  selection: z.strictObject({ instanceId: label, model: z.string().trim().min(1).max(200), variant: label.optional(), effort: z.enum(EFFORT_LEVELS).optional() }),
});
const USAGE = "Send { selection: { instanceId, model, variant?, effort? } } with an in-pool model, or DELETE to go back to the bot's default.";

export function createRoutingRoomOverridesRoutes(deps: RoutingRoomOverridesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = PATH.exec(path);
    if (!match) return PASS;
    const threadId = match[1]!;
    const botId = match[2];
    if (botId ? method !== "PUT" && method !== "DELETE" : method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read or set a bot's model for a thread, with an administrator session." });
    }
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    const members = deps.roomMembers(threadId);
    if (!members) return json(res, 404, { error: `There is no group thread ${threadId}.` });
    if (botId && !members.includes(botId)) return json(res, 404, { error: `Bot ${botId} is not a member of this thread's group.` });
    if (method === "PUT") {
      const parsed = body.safeParse(await readBody(req, 16 * 1024).catch(() => undefined));
      if (!parsed.success) return json(res, 400, { error: `${USAGE} (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")})` });
      const pool = await syncedPool(deps, spine.pool);
      try {
        spine.roomTurns.setOverride(threadId, botId!, checkOverride(parsed.data.selection, pool, deps.facts), OWNER_ACTOR);
      } catch (error) {
        if (error instanceof RoomOverrideError) return json(res, error.status, { error: error.message, ...(error.needsYes ? { needsYes: error.needsYes } : {}) });
        throw error;
      }
    } else if (method === "DELETE") {
      spine.roomTurns.setOverride(threadId, botId!, null, OWNER_ACTOR);
    }
    const pool = await syncedPool(deps, spine.pool);
    const reply: RoomOverridesResponse = {
      threadId,
      overrides: spine.roomTurns.overrides(threadId, pool).filter((override) => members.includes(override.botId)),
    };
    return json(res, 200, reply);
  };
}
