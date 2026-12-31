// Work that only a usage limit keeps from starting, or from going on.
//
// A new job was refused whenever every model that may do it was at its limit,
// and a running one failed when its reset was further off than the owner's
// short wait and nothing else could take it. The lead then paid, in its own
// long conversation, to look again and again, or to have the work redone from
// the start. Hattera knows when the limits end, so it keeps the job instead:
//
// - a new one waits in the capacity queue (queue.ts), marked `held`, on the
//   model that is free first, and starts on its own (heldBack);
// - a running one is parked in its own thread until its account resets
//   (delegate.ts planReroute).
//
// While any other model may do the work now, nothing is held: the router's
// choice goes first. The limits are the quota ledger's, whatever the engine.
import { decide, type DecideRequest, type RouteDecisionDraft, type RouterWorld } from "./router.ts";
import type { QueueEntry } from "./queue.ts";
import type { RoutingSpine } from "./spine.ts";

/** The longest a job is held: a five-hour window and some room. A limit that
 * ends later, or at no known time, is refused as before: the lead and the
 * person decide. */
export const HOLD_MAX_MS = 6 * 60 * 60_000;
/** How long past that a held run may still find its account limited. */
const HOLD_GRACE_MS = 30 * 60_000;

/** Whether a limit that ends then is worth holding work for. */
export const holdable = (until: number | null, now: number): until is number => until !== null && until > now && until - now <= HOLD_MAX_MS;

/** The choice the router makes as soon as limits let it make one, and when
 * that is: the world as it will be at the first reset that is enough. Null
 * when no reset it knows of and may wait for is. */
export function decideOnceReset(world: RouterWorld, request: DecideRequest): { decision: RouteDecisionDraft; until: number } | null {
  const refusals = world.pool.entries.flatMap((entry) => world.quota.headroom(entry).refusal ?? []);
  const resets = [...new Set(refusals.map((refusal) => refusal.until).filter((until) => holdable(until, world.now)))].sort((a, b) => a - b);
  for (const until of resets) {
    const quota: RouterWorld["quota"] = { ...world.quota, headroom: (key) => {
      const found = world.quota.headroom(key);
      return found.refusal && found.refusal.until !== null && found.refusal.until <= until ? { ...found, refusal: null } : found;
    } };
    const decided = decide({ ...world, quota }, request);
    if (decided.ok) return { decision: decided.decision, until };
  }
  return null;
}

/** Whether a waiting entry is a held run whose account is still at its limit:
 * it is passed over, and keeps nobody behind it waiting. Read at every look,
 * so a limit lifted early starts it early. `over` when it was held too long. */
export function heldBack(spine: Pick<RoutingSpine, "runs" | "headroom">, entry: Pick<QueueEntry, "kind" | "ref" | "payload" | "enqueuedAt">, now = Date.now()): "held" | "over" | null {
  if (entry.kind !== "run" || (entry.payload as { held?: unknown } | null)?.held !== true) return null;
  const run = spine.runs.get(entry.ref);
  if (!run || spine.headroom.headroom({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" }).refusal === null) return null;
  return now - entry.enqueuedAt > HOLD_MAX_MS + HOLD_GRACE_MS ? "over" : "held";
}
