// Types of the routing spine (Hattera v2 phase 1). The router filters engines
// by these facts, never by an engine's name: driver kinds and vendors are
// data here, carried along but never ranked.
import type { ApprovalMode } from "./approval-mode.ts";
import type { EffortLevel } from "./wire.ts";

/** What a person must do before an engine can run a turn, as the driver
 * declares it: nothing, sign in to an account, or save an API key. */
export type LoginNeed = "none" | "account" | "key";

/** Whether an engine can run a turn now, and if not, the first reason why.
 * `signed-out` is an installed engine that needs a sign-in it does not have;
 * `refused` is one the organisation's policy does not allow. */
export type EngineState = "ready" | "signed-out" | "refused" | "disabled" | "unavailable";

/** Where an engine runs. Phase 1 only knows engines on this host. */
export type EnginePlace = "host";

/** A capability fact that rests on a provider's protocol schema rather than
 * on a run Hattera has seen. A fact without one is the driver's own,
 * exercised declaration. */
export interface FactProvenance {
  source: "protocol-schema";
  /** `pending` until someone has seen it work against the real engine. */
  liveCheck: "pending";
  /** Which schema, at which version, and where the finding is written up. */
  ref: string;
}

/** One record per engine instance: what the router may rely on. A fact the
 * driver does not declare is null, never a guessed default. */
export interface EngineCapability {
  instanceId: string;
  /** Data, never ranked. */
  driverKind: string;
  /** Distinct upstream provider ids the instance's model catalog names,
   * sorted. Null when the catalog names none. */
  vendors: string[] | null;
  needsLogin: LoginNeed | null;
  state: EngineState;
  reason: string | null;
  sessionModelSwitch: "in-session" | "unsupported" | null;
  effortLevels: EffortLevel[] | null;
  /** The driver applies model-specific variants. */
  variants: boolean | null;
  toolScopeSupport: "native-and-mcp" | "mcp" | null;
  approvalModes: ApprovalMode[] | null;
  images: boolean | null;
  /** Context window of the catalog's default model, when the catalog knows it. */
  contextWindow: number | null;
  agentsMcp: boolean | null;
  place: EnginePlace;
  /** Facts that rest on a schema rather than a seen run; empty otherwise. */
  provenance: Partial<Record<CapabilityFact, FactProvenance>>;
}

/** The facts that can carry a provenance. */
export type CapabilityFact = Exclude<keyof EngineCapability, "instanceId" | "driverKind" | "state" | "reason" | "place" | "provenance">;

/** GET /api/routing/engines */
export interface EngineCapabilitiesResponse {
  engines: EngineCapability[];
}

/** What running a model costs, as an engine's catalog reports it: nothing,
 * a subscription's quota, or metered per token (with the price when the
 * catalog gives one, in US dollars per million tokens). */
export interface ModelPrice {
  basis: "free" | "subscription" | "metered";
  usdPerMTok?: { input: number; output: number };
}

const PRICE_BASES: readonly ModelPrice["basis"][] = ["free", "subscription", "metered"];

/** A stored or reported price, or null when it is not one. */
export function modelPriceOf(value: unknown): ModelPrice | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { basis?: unknown; usdPerMTok?: unknown };
  if (!PRICE_BASES.includes(raw.basis as ModelPrice["basis"])) return null;
  const basis = raw.basis as ModelPrice["basis"];
  const vector = raw.usdPerMTok as { input?: unknown; output?: unknown } | undefined;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return vector && finite(vector.input) && finite(vector.output)
    ? { basis, usdPerMTok: { input: vector.input, output: vector.output } }
    : { basis };
}

// ── Model pool (P1-05) ─────────────────────────────────────────────────

/** Why a suggested tier is what it is: a free model, a reported price, or no
 * price at all (a guess the owner should check). `owner` once they set it. */
export type PoolTierBasis = "free" | "price" | "no_price" | "owner";
export type PoolTierSource = "suggested" | "owner";
export type PoolEntryStatus = "in_pool" | "removed_by_owner";
export type PoolAddedReason = "seed" | "catalog_new" | "migration";

/** The selection a pool entry stands for. `variant` is "" for the model
 * itself. */
export interface PoolKey {
  instanceId: string;
  model: string;
  variant: string;
}

export interface PoolEntry extends PoolKey {
  /** The upstream provider the catalog names, or null. Data, never ranked. */
  vendor: string | null;
  tier: string;
  tierSource: PoolTierSource;
  tierBasis: PoolTierBasis;
  /** A suggestion the owner has not confirmed yet. */
  check: boolean;
  status: PoolEntryStatus;
  place: EnginePlace;
  addedAt: number;
  addedReason: PoolAddedReason;
  updatedAt: number;
  /** Whether the entry can run now: its engine is ready and still offers the
   * model. Never stored; an entry is never deleted for being unavailable. */
  available: boolean;
  /** Why not, when it is not available. */
  unavailableReason: string | null;
}

/** GET /api/routing/pool */
export interface PoolResponse {
  version: number;
  tiers: string[];
  entries: PoolEntry[];
}

/** PATCH /api/routing/pool: owner edits. Each entry change names its key. */
export interface PoolPatch {
  tiers?: string[];
  entries?: Array<Partial<Pick<PoolKey, "variant">> & Pick<PoolKey, "instanceId" | "model"> & { tier?: string; status?: PoolEntryStatus }>;
}
