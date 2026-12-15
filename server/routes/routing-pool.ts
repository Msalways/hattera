// GET/PATCH /api/routing/pool: the model pool (P1-05). Answers only while the
// routing spine is on (features.routingSpine); every read first syncs the
// pool with the engines' current catalogs, so a model that appeared since
// the last read is there and one that left reads as unavailable. The same
// PATCH edits the owner's admission rules (`rules`, or `admitAll.remember`);
// the sync after an edit admits what a new rule matches.
import type { SelectableInstance } from "../default-model-selection.ts";
import { PoolEditError, type PoolContext, type PoolStore } from "../routing/pool.ts";
import type { PoolPatch, PoolResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingPoolDeps extends PoolContext {
  /** The spine's pool, or null while the spine is off. */
  pool(): PoolStore | null;
  /** The registry's describe(), with the person's enabled setting applied. */
  describe(): Promise<readonly SelectableInstance[]>;
}

const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to use the model pool.";

/** The pool as it stands after a sync with the engines' current catalogs. */
export async function syncedPool(deps: Omit<RoutingPoolDeps, "pool">, pool: PoolStore): Promise<PoolResponse> {
  const engines = await deps.describe();
  pool.sync(engines, deps);
  return pool.list(engines, deps);
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The shape of `rules`; the store checks each rule's facts and tier. */
function isRulesEdit(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { add, remove, ...rest } = value;
  if (Object.keys(rest).length) return false;
  if (add !== undefined && !(Array.isArray(add) && add.every(isRecord))) return false;
  return remove === undefined || (Array.isArray(remove) && remove.every((id) => typeof id === "string"));
}

function isPatch(value: unknown): value is PoolPatch {
  if (!isRecord(value)) return false;
  const { tiers, entries, admitAll, premiumTargetShare, leadListCap, rules, ...rest } = value;
  if (rules !== undefined && !isRulesEdit(rules)) return false;
  if (leadListCap !== undefined && typeof leadListCap !== "number") return false;
  if (premiumTargetShare !== undefined && premiumTargetShare !== null && typeof premiumTargetShare !== "number") return false;
  if (Object.keys(rest).length) return false;
  if (tiers !== undefined && !Array.isArray(tiers)) return false;
  if (admitAll !== undefined && !(isRecord(admitAll) && typeof admitAll.instanceId === "string"
    && ["string", "undefined"].includes(typeof admitAll.tier)
    && (admitAll.remember === undefined || isRecord(admitAll.remember)))) return false;
  if (entries === undefined) return true;
  return Array.isArray(entries) && entries.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry)
    && typeof (entry as Record<string, unknown>).instanceId === "string" && typeof (entry as Record<string, unknown>).model === "string");
}

export function createRoutingPoolRoutes(deps: RoutingPoolDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/routing/pool" || (method !== "GET" && method !== "PATCH")) return PASS;
    res.setHeader("cache-control", "no-store");
    const pool = deps.pool();
    if (!pool) return json(res, 409, { error: SPINE_OFF });
    if (method === "GET") return json(res, 200, await syncedPool(deps, pool));
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can edit the model pool." });
    const body: unknown = await readBody(req, 256 * 1024).catch(() => undefined);
    if (!isPatch(body)) return json(res, 400, { error: "Send { tiers?: string[], entries?: [{ instanceId, model, variant?, tier?, status?, vendor? }], admitAll?: { instanceId, tier?, remember?: { priceBasis?, priceSource?, auth? } }, rules?: { add?: [{ instanceId, tier, priceBasis?, priceSource?, auth? }], remove?: [id] }, premiumTargetShare?: number | null, leadListCap?: number }." });
    // Sync first, so an edit can name a model that only just appeared.
    await syncedPool(deps, pool);
    try {
      pool.patch(body);
    } catch (error) {
      if (error instanceof PoolEditError) return json(res, error.status, { error: error.message });
      throw error;
    }
    return json(res, 200, await syncedPool(deps, pool));
  };
}
