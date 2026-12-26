// GET/PATCH /api/routing/pool: the model pool (P1-05). Answers only while the
// routing spine is on (features.routingSpine); every read first syncs the
// pool with the engines' current catalogs, so a model that appeared since
// the last read is there and one that left reads as unavailable. The same
// PATCH edits the owner's admission rules (`rules`, or `admitAll.remember`);
// the sync after an edit admits what a new rule matches.
//
// GET /api/routing/pool/draft: Hattera's draft of the levels as it would be
// made now, whatever is saved, for the owner to look at before they start
// again from it (`startFromDraft`).
//
// POST /api/routing/pool/auth-check runs Hattera's sign-in check on one
// model now (auth-check.ts) and answers with its result and the pool after
// it. Every answer shows each model's sign-in fact as runs and sign-in
// checks observed it, the same fact the router reads.
import type { IncomingMessage } from "node:http";

import type { SelectableInstance } from "../default-model-selection.ts";
import { AuthCheckRefused, type AuthChecks } from "../routing/auth-check.ts";
import { PoolEditError, type PoolContext, type PoolStore } from "../routing/pool.ts";
import type { AuthCheckRequest, PoolPatch, PoolResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingPoolDeps extends PoolContext {
  /** The spine's pool, or null while the spine is off. */
  pool(): PoolStore | null;
  /** The request comes from a bot's own capability: only the owner edits the
   * pool, says yes to spending money, or has a sign-in checked. */
  fromBot(req: IncomingMessage): boolean;
  /** The registry's describe(), with the person's enabled setting applied. */
  describe(): Promise<readonly SelectableInstance[]>;
  /** The listed pool as the page shows it: each model's sign-in fact as
   * runs and checks observed it, and the evidence behind it. */
  present?(pool: PoolResponse): PoolResponse;
  /** The owner said yes to spending money on an account, or took it back. */
  yesChanged?(): void;
  /** The sign-in checks, or null while the spine is off. */
  authChecks?(): AuthChecks | null;
}

const DRAFT = "/api/routing/pool/draft";
const AUTH_CHECK = "/api/routing/pool/auth-check";

const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to use the model pool.";

/** The pool as it stands after a sync with the engines' current catalogs. */
export async function syncedPool(deps: Pick<RoutingPoolDeps, "describe" | "refusal">, pool: PoolStore): Promise<PoolResponse> {
  const engines = await deps.describe();
  pool.sync(engines, deps);
  return pool.list(engines, deps);
}

const shown = async (deps: RoutingPoolDeps, pool: PoolStore) => {
  const listed = await syncedPool(deps, pool);
  return deps.present ? deps.present(listed) : listed;
};

function isAuthCheck(value: unknown): value is AuthCheckRequest {
  if (!isRecord(value)) return false;
  const { instanceId, model, variant, ...rest } = value;
  return !Object.keys(rest).length && typeof instanceId === "string" && !!instanceId && typeof model === "string" && !!model
    && (variant === undefined || typeof variant === "string");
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
  const { tiers, entries, admitAll, premiumTargetShare, leadListCap, rules, accountYes, groups, version, levelText, startFromDraft, keepUpToDate, undoChange, confirmChanges, ...rest } = value;
  if ((startFromDraft !== undefined && startFromDraft !== true) || (keepUpToDate !== undefined && typeof keepUpToDate !== "boolean")) return false;
  if (undoChange !== undefined && typeof undoChange !== "string") return false;
  if (confirmChanges !== undefined && !(Array.isArray(confirmChanges) && confirmChanges.every((id) => typeof id === "string"))) return false;
  if (version !== undefined && typeof version !== "number") return false;
  if ((groups !== undefined && !isRecord(groups)) || (levelText !== undefined && !isRecord(levelText))) return false;
  if (accountYes !== undefined && !(isRecord(accountYes) && typeof accountYes.instanceId === "string" && typeof accountYes.yes === "boolean")) return false;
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
    const authCheck = path === AUTH_CHECK && method === "POST";
    const draft = path === DRAFT && method === "GET";
    if (!authCheck && !draft && (path !== "/api/routing/pool" || (method !== "GET" && method !== "PATCH"))) return PASS;
    res.setHeader("cache-control", "no-store");
    const pool = deps.pool();
    if (!pool) return json(res, 409, { error: SPINE_OFF });
    if (draft) {
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can read the draft of the levels." });
      const engines = await deps.describe();
      pool.sync(engines, deps);
      return json(res, 200, pool.draft(engines, deps));
    }
    if (method === "GET") return json(res, 200, await shown(deps, pool));
    if (authCheck) {
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can check a model's sign-in." });
      const checks = deps.authChecks?.() ?? null;
      if (!checks) return json(res, 409, { error: SPINE_OFF });
      const body: unknown = await readBody(req, 4 * 1024).catch(() => undefined);
      if (!isAuthCheck(body)) return json(res, 400, { error: "Send { instanceId, model, variant? }." });
      const listed = await shown(deps, pool);
      if (!listed.entries.some((entry) => entry.instanceId === body.instanceId && entry.model === body.model)) {
        return json(res, 404, { error: `${body.instanceId} · ${body.model} is not in the model pool's list.` });
      }
      try {
        const check = await checks.check(body);
        if (!check) return json(res, 409, { error: SPINE_OFF });
        return json(res, 200, { check, pool: await shown(deps, pool) });
      } catch (error) {
        if (error instanceof AuthCheckRefused) return json(res, 409, { error: error.message });
        throw error;
      }
    }
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can edit the model pool." });
    const body: unknown = await readBody(req, 256 * 1024).catch(() => undefined);
    if (!isPatch(body)) return json(res, 400, { error: "Send { groups?: { <level>: [{ instanceId, model, variant }] }, version?: number, startFromDraft?: true, keepUpToDate?: boolean, undoChange?: id, confirmChanges?: [id], levelText?: { <level>: string }, accountYes?: { instanceId, yes }, tiers?: string[], entries?: [{ instanceId, model, variant?, level?, tier?, status?, vendor? }], admitAll?: { instanceId, tier?, remember?: { priceBasis?, priceSource?, auth? } }, rules?: { add?: [{ instanceId, tier, priceBasis?, priceSource?, auth? }], remove?: [id] }, premiumTargetShare?: number | null, leadListCap?: number }." });
    // Sync first, so an edit can name a model that only just appeared.
    const engines = await deps.describe();
    pool.sync(engines, deps);
    try {
      pool.patch(body, engines, deps);
    } catch (error) {
      if (error instanceof PoolEditError) return json(res, error.status, { error: error.message });
      throw error;
    }
    if (body.accountYes) deps.yesChanged?.();
    return json(res, 200, await shown(deps, pool));
  };
}
