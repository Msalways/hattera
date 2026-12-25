// The router (P1-13): code filters and ranks, the lead picks with a reason
// (model-routing section 2.4, decision D3). Pure functions over the pool,
// engine capabilities, a role policy and quota headroom; no I/O, no clock of
// its own, and no engine, vendor or model named anywhere (invariant 16).
//
// candidates(): start from the pool entries of the tiers open to the run
// (openTiersFor below), exclude each one that cannot serve with a reason
// code, and rank the rest by RANKING below.
//
// Which tiers are open (assurance-routing plan, slice 1, owner decisions D1
// and D2): a run works on the cheapest capable model, so its role's allowed
// tiers at or below the default are open. A tier above the default opens
// only on evidence or for want of anything else:
// - evidence: a failed run of the same work (RouteConstraints.evidence: the
//   escalation ladder's step, or the tier of the run a recovery replaces);
// - availability: no entry of the open tiers can serve now. Then the
//   nearest allowed tier above the default that has a candidate opens, and
//   the decision records it as `above-default-availability`.
// Labels never open one: complexity only aims within the open tiers, and
// risk buys review strength, not a stronger executor. A reviewing role
// (writer class `reader`) on a high-risk brief gets its high-risk tiers,
// aimed at the highest of them.
//
// decide(): the top candidate by default. A pick other than the top is a
// lead override: it must be a candidate and carry a reason, and the refusal
// names what the reason must answer (a tier above the role's default that
// evidence opened; the requester's own vendor over an equal-tier, cheaper or
// equal candidate of another vendor that ranks higher). A tier or pick above
// the default that nothing opened is refused, whatever the reason. Ties are broken away from the
// requester's vendor, so the router's own top pick is vendor-neutral.
//
// Quota seam: QuotaHeadroom is the interface this module reads headroom
// through. The spine adapts P1-12's ledger (quota.ts `routerHeadroom`) to it,
// with the owner's thresholds already applied; UNKNOWN_HEADROOM says
// "unknown" for every account, which excludes nothing and ranks every entry
// the same on headroom.
import type { SelectableInstance } from "../default-model-selection.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { effectiveModelAuth, type ModelRef, type ObservedAuth } from "./model-auth.ts";
import { modelAuthOf, modelPriceOf, type EngineCapability, type ModelAuth, type ModelPrice, type PoolEntry, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import type { EntryCounts } from "./match-record.ts";

// ── Inputs ──────────────────────────────────────────────────────────────

/** Why an account refuses a worker run: a limit in force, or the last share
 * of the lead's account window, which only the lead may use. `until` is
 * null when no end is known (the refusal lifts only on new evidence). */
export interface QuotaRefusal {
  reason: "limit" | "lead-reserve";
  until: number | null;
}

/** An account's quota position for a worker run, as P1-12 reports it. Every
 * number is null when unknown, never a default (model-routing invariant 6). */
export interface Headroom {
  /** Share of the current window already used, 0 to 100. */
  usedPercent: number | null;
  /** When the current window resets (epoch ms). */
  resetsAt: number | null;
  /** Above the owner's avoid threshold for worker runs: ranks last. */
  low: boolean;
  refusal: QuotaRefusal | null;
  observedAt: number | null;
}

/** The quota seam. quota.ts (P1-12) implements it through `routerHeadroom`. */
export interface QuotaHeadroom {
  headroom(key: PoolKey): Headroom;
  /** When the quota data was last read, for the decision record; null when
   * nothing is known. */
  snapshotAt(): number | null;
}

export const UNKNOWN_HEADROOM: QuotaHeadroom = {
  headroom: () => ({ usedPercent: null, resetsAt: null, low: false, refusal: null, observedAt: null }),
  snapshotAt: () => null,
};

/** Per-model catalog facts the pool entry does not carry. */
export interface ModelFacts {
  /** With its source; UNKNOWN_PRICE when nobody said. */
  price: ModelPrice;
  contextWindow: number | null;
  /** A run has acknowledged this model (P1-06's engine-reported actual). */
  verified: boolean;
  /** Whether the model needs a key or sign-in (ModelAuth), with its source:
   * the catalog's fact unless a run since observed more (model-auth.ts).
   * Absent or `unknown` when nothing says. */
  auth?: ModelAuth;
  /** Per-model facts from the shared model catalog (models.dev), null when
   * it does not know the model: it calls tools, it reasons, it reads
   * images. The catalog keeps only tool-calling models, so tools is true
   * or unknown. */
  tools?: boolean | null;
  reasoning?: boolean | null;
  images?: boolean | null;
}

/** What the shared model catalog says about one model of a vendor. */
export interface CatalogModelFacts {
  tools: boolean;
  reasoning: boolean;
  images: boolean;
}

/** Looks a model up in the shared model catalog by its vendor (a catalog
 * provider id) and its id there; undefined when the catalog lacks it. */
export type CatalogLookup = (vendor: string, model: string) => CatalogModelFacts | undefined;

/** Model facts read from the engines' catalogs. `verified` says which
 * entries a run has acknowledged; none until a caller knows. `seen` is what
 * runs showed about each model's sign-in. */
export function catalogModelFacts(engines: readonly SelectableInstance[], verified: (key: PoolKey) => boolean = () => false, lookup?: CatalogLookup,
  seen: ObservedAuth = () => null): (key: PoolKey) => ModelFacts | null {
  const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
  return (key) => {
    const option = byId.get(key.instanceId)?.models.options.find((candidate) => candidate.id === key.model);
    if (!option) return null;
    // The catalog keys a model by its vendor's own id: an engine id of the
    // form `vendor/model` drops the vendor part. Nothing is guessed: no
    // vendor, no lookup.
    const vendor = option.vendor?.trim();
    const known = vendor && lookup ? lookup(vendor, option.id.startsWith(`${vendor}/`) ? option.id.slice(vendor.length + 1) : option.id) : undefined;
    return {
      price: modelPriceOf(option.price), contextWindow: option.contextWindow ?? null, verified: verified(key), auth: effectiveModelAuth(modelAuthOf(option.auth), seen(key)),
      // A fact the engine's catalog states (the owner's, for their own
      // provider) comes before the shared catalog's.
      tools: option.tools?.value ?? (known ? known.tools : null), reasoning: known ? known.reasoning : null,
      images: option.images?.value ?? (known ? known.images : null),
    };
  };
}

export interface RouterWorld {
  /** The pool as listed after a sync: entries with their availability. */
  pool: PoolResponse;
  engines: readonly EngineCapability[];
  models(key: PoolKey): ModelFacts | null;
  /** How a role's past work on an entry's model turned out (match-record.ts);
   * null when none counts (absent: nothing known). For the lead to read:
   * nothing here ranks by it. */
  outcomes?(key: PoolKey, roleId: string): EntryCounts | null;
  quota: QuotaHeadroom;
  now: number;
}

/** How hard the lead judges the work (S1). It never moves a run above its
 * role's default tier: medium (the default) and high aim at the default
 * tier, and low one tier below it when the role may run there, with free
 * models first wherever they sit. A hard slice gets a sharper brief or a
 * split, not a stronger model. */
export const COMPLEXITIES = ["low", "medium", "high"] as const;
export type Complexity = (typeof COMPLEXITIES)[number];
export const isComplexity = (value: unknown): value is Complexity => COMPLEXITIES.includes(value as Complexity);

/** What the brief says about the work. */
export interface RouteProfile {
  /** The lead's judgement of the work's difficulty; absent is medium. */
  complexity?: Complexity;
  /** The run's effective task risk is high (risk.ts: the lead's level, a
   * declared risk area, or a redo's floor). Risk buys review strength: a reviewing role (writer class `reader`)
   * runs on its high-risk tiers, the highest first. It changes nothing for
   * any other role. */
  highRisk?: boolean;
  /** The requester asked for this one tier (P1-14): candidates come from it
   * only. It must be one the role may run on for this brief and one open
   * to the run: above the role's default tier only on evidence or for want
   * of any candidate at or below it, and then with a reason. */
  tier?: string;
}

/** A run of another role on the same slice, for diversity rules. */
export interface RelatedRun {
  roleId: string;
  instanceId: string;
  model: string;
  vendor: string | null;
  /** The run being routed checks this one's work: the bots that took part in
   * making it, and the pool's models that did, or that are not known to be
   * others (`unsure`: Hattera could not tell; independence.ts). None of them
   * checks it. Kept on the decision, so the capacity queue and a retry of the
   * check hold to it too. */
  made?: { bots: readonly string[]; models: readonly (ModelRef & { unsure?: true })[] };
}

export interface RouteConstraints {
  /** The approval mode the run will use; engines without it are excluded.
   * A writer role's need for per-call enforcement is the role's own
   * (RolePolicy.writerClass), so no caller can leave it out. */
  approvalMode?: ApprovalMode;
  related?: readonly RelatedRun[];
  /** The vendor of the requester's own selection (the lead's), for
   * vendor neutrality. Null or absent when unknown. */
  requesterVendor?: string | null;
  /** What earlier attempts of the same work failed on (P1-16): accounts
   * whose engine could not start, models that failed on sign-in (only that
   * model, any variant; the rest of its account stays), entries an account
   * did not know. */
  avoid?: { accounts?: readonly string[]; signInModels?: readonly ModelRef[]; entries?: readonly PoolKey[] };
  /** Evidence from earlier attempts of the same work that opens the role's
   * allowed tiers above its default, up to and including `tier`: the run
   * that failed on its own report (the escalation ladder), or the run a
   * recovery replaces. Absent, nothing above the default is open but for
   * want of any other candidate. */
  evidence?: { runId: string; tier: string };
}

// ── Outputs ─────────────────────────────────────────────────────────────

export const EXCLUSION_CODES = ["removed", "not-ready", "no-models", "needs-auth", "no-one-shot", "capability", "tool-scope", "no-enforcement", "approval-incompatible", "quota-limited", "diversity", "failed-before"] as const;
export type ExclusionCode = (typeof EXCLUSION_CODES)[number];

export type HeadroomClass = "ample" | "some" | "unknown" | "low";
export type PriceBasis = ModelPrice["basis"] | "unknown";

export interface Candidate {
  key: PoolKey;
  vendor: string | null;
  tier: string;
  /** 1 is the top. */
  rank: number;
  verified: boolean;
  headroom: HeadroomClass;
  priceBasis: PriceBasis;
  /** Why it ranks where it does, beyond the plain facts above. */
  reasons: string[];
}

export interface Exclusion {
  key: PoolKey;
  vendor: string | null;
  tier: string;
  code: ExclusionCode;
  detail: string;
}

export interface CandidateList {
  roleId: string;
  candidates: Candidate[];
  excluded: Exclusion[];
  poolVersion: number;
  quotaSnapshotAt: number | null;
}

// ── Policy values (phase-1-slices section 7, point 3) ────────────────────
// The owner-editable quota thresholds (avoid above, the lead's reserve) live
// in the quota ledger's policy and arrive here applied, as `low` and
// `refusal`.

/** A window that resets within this long counts as headroom (question 21). */
export const RESET_SOON_MS = 15 * 60_000;
/** Below this share used, headroom is ample. */
const AMPLE_BELOW_PERCENT = 50;
const HEADROOM_ORDER: Record<HeadroomClass, number> = { ample: 0, some: 1, unknown: 2, low: 3 };
/** Cheapest first: free, then prepaid subscription quota, then metered. */
const PRICE_ORDER: Record<PriceBasis, number> = { free: 0, subscription: 1, metered: 2, unknown: 3 };

// ── Candidates ──────────────────────────────────────────────────────────

/** Everything ranking reads about one candidate. */
interface Scored {
  entry: PoolEntry;
  /** The entry's tier: a candidate always has one. */
  tier: string;
  tierIndex: number;
  verified: boolean;
  headroom: HeadroomClass;
  priceBasis: PriceBasis;
  /** Metered price per million tokens (input plus output), when known. */
  meteredCost: number | null;
  diversityPenalty: boolean;
  ownVendor: boolean;
  reasons: string[];
}

interface RankContext {
  defaultTierIndex: number;
  /** The tier ranked first: the role's default, one below it for a
   * low-complexity brief, a reviewing role's highest high-risk tier for a
   * high-risk one (targetTierIndex). */
  targetTierIndex: number;
  /** A low-complexity brief ranks free models before every other, except
   * on a reviewing role's high-risk brief. */
  freeFirst: boolean;
  /** Times each account and vendor was already chosen in this batch. */
  accountUses: ReadonlyMap<string, number>;
  vendorUses: ReadonlyMap<string, number>;
}

type Comparator = (a: Scored, b: Scored, context: RankContext) => number;

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const tierFit = (tierIndex: number, defaultIndex: number) => Math.abs(tierIndex - defaultIndex) * 2 + (tierIndex > defaultIndex ? 1 : 0);
/** Metered entries by price; an unknown price after every known one. */
function compareMetered(a: Scored, b: Scored): number {
  if (a.meteredCost === null || b.meteredCost === null) return Number(a.meteredCost === null) - Number(b.meteredCost === null);
  return a.meteredCost - b.meteredCost;
}
/** `a` costs no more than `b`, as far as the catalog says. */
const cheaperOrEqual = (a: Scored, b: Scored) => PRICE_ORDER[a.priceBasis] < PRICE_ORDER[b.priceBasis]
  || (a.priceBasis === b.priceBasis && (a.priceBasis !== "metered" || compareMetered(a, b) <= 0));

/** The ranking, in order. Weights are guesses until measured (P1-25 reports
 * outcomes per tier); change them here only. */
const RANKING: readonly { name: string; compare: Comparator }[] = [
  // A preferred diversity rule drops a matching entry below the others.
  { name: "diversity", compare: (a, b) => Number(a.diversityPenalty) - Number(b.diversityPenalty) },
  // A low-complexity brief takes a free model wherever it sits.
  { name: "free first", compare: (a, b, context) => (context.freeFirst ? Number(b.priceBasis === "free") - Number(a.priceBasis === "free") : 0) },
  // The target tier first (the role's default unless the brief's complexity
  // says otherwise), then cheaper neighbours before dearer ones.
  { name: "tier fit", compare: (a, b, context) => tierFit(a.tierIndex, context.targetTierIndex) - tierFit(b.tierIndex, context.targetTierIndex) },
  { name: "verified", compare: (a, b) => Number(b.verified) - Number(a.verified) },
  { name: "headroom", compare: (a, b) => HEADROOM_ORDER[a.headroom] - HEADROOM_ORDER[b.headroom] },
  { name: "price", compare: (a, b) => PRICE_ORDER[a.priceBasis] - PRICE_ORDER[b.priceBasis] || (a.priceBasis === "metered" ? compareMetered(a, b) : 0) },
  // Parallel runs in one batch spread over accounts, then vendors.
  { name: "spread", compare: (a, b, context) => (context.accountUses.get(a.entry.instanceId) ?? 0) - (context.accountUses.get(b.entry.instanceId) ?? 0)
    || (context.vendorUses.get(a.entry.vendor ?? "") ?? 0) - (context.vendorUses.get(b.entry.vendor ?? "") ?? 0) },
  // A tie goes away from the requester's own vendor (invariant 16).
  { name: "neutrality", compare: (a, b) => Number(a.ownVendor) - Number(b.ownVendor) },
];
/** The pool has no owner order within a tier yet; the key is last. */
const byKey: Comparator = (a, b) => compareText(a.entry.instanceId, b.entry.instanceId) || compareText(a.entry.model, b.entry.model) || compareText(a.entry.variant, b.entry.variant);

function headroomClass(headroom: Headroom, now: number): HeadroomClass {
  if (headroom.resetsAt !== null && headroom.resetsAt - now <= RESET_SOON_MS) return "ample";
  if (headroom.usedPercent === null) return "unknown";
  if (headroom.low) return "low";
  return headroom.usedPercent < AMPLE_BELOW_PERCENT ? "ample" : "some";
}

const keyOf = (entry: PoolKey): PoolKey => ({ instanceId: entry.instanceId, model: entry.model, variant: entry.variant });
const keyText = (key: PoolKey) => `${key.instanceId} · ${key.model}${key.variant ? ` (${key.variant})` : ""}`;
const sameKey = (a: PoolKey, b: PoolKey) => a.instanceId === b.instanceId && a.model === b.model && a.variant === b.variant;

/** A reviewing role: its runs read and judge work (writer class `reader`).
 * Risk buys review strength, so only such a role's high-risk tiers open for
 * a high-risk brief. */
const reviewsWork = (role: RolePolicy) => role.writerClass === "reader";

/** The high-risk tiers a brief opens: a reviewing role's, for a high-risk
 * brief; none otherwise. */
const riskTiersOf = (role: RolePolicy, profile: RouteProfile): readonly string[] => (profile.highRisk && reviewsWork(role) ? role.highRiskTiers : []);

/** Every tier a role may run on for this brief, in the pool's order: its
 * allowed tiers, plus a reviewing role's high-risk tiers on a high-risk
 * brief. Those above the default open only on evidence or availability
 * (openTiersFor). The escalation ladder steps within these
 * (delegate.ts escalation), so it never reaches a tier the role may not
 * run on. */
export function allowedTiersFor(role: RolePolicy, profile: RouteProfile, poolTiers: readonly string[]): string[] {
  const allowed = new Set([...role.allowedTiers, ...riskTiersOf(role, profile)]);
  return poolTiers.filter((tier) => allowed.has(tier));
}

/** The allowed tiers open to a run before availability: those at or below
 * the role's default, a reviewing role's high-risk tiers on a high-risk
 * brief, and those up to the tier the evidence names. */
function openTiersFor(role: RolePolicy, profile: RouteProfile, constraints: RouteConstraints, poolTiers: readonly string[]): string[] {
  const defaultIndex = poolTiers.indexOf(role.defaultTier);
  const evidenceIndex = constraints.evidence ? poolTiers.indexOf(constraints.evidence.tier) : -1;
  const risk = riskTiersOf(role, profile);
  return allowedTiersFor(role, profile, poolTiers).filter((tier) => {
    const index = poolTiers.indexOf(tier);
    return index <= defaultIndex || index <= evidenceIndex || risk.includes(tier);
  });
}

/** Why a ready engine serves nothing: its catalog has no models (P1-19). */
function noModelsDetail(engine: EngineCapability): string {
  const reason = engine.catalog?.reason;
  return `engine ${engine.instanceId} is available but lists no models${reason ? `: ${reason}` : ""}`;
}

/** The first reason an entry cannot serve the role, or null. */
function exclusionOf(entry: PoolEntry, engine: EngineCapability | undefined, facts: ModelFacts | null, headroom: Headroom,
  role: RolePolicy, constraints: RouteConstraints, now: number): { code: ExclusionCode; detail: string } | null {
  if (entry.status !== "in_pool") return { code: "removed", detail: "the owner removed it from the pool" };
  const made = constraints.related?.flatMap((run) => run.made?.models.filter((model) => model.instanceId === entry.instanceId && model.model === entry.model) ?? []) ?? [];
  if (made.length) return { code: "diversity", detail: made.every((model) => model.unsure) ? "could not tell whether it is another model than the one that did the work" : "it is the model that did the work; another model checks it" };
  if (!engine || engine.state !== "ready") return { code: "not-ready", detail: entry.unavailableReason ?? engine?.reason ?? `engine ${entry.instanceId} is not ready` };
  if (engine.catalog?.models === 0) return { code: "no-models", detail: noModelsDetail(engine) };
  if (!entry.available) return { code: "no-models", detail: entry.unavailableReason ?? `engine ${entry.instanceId} does not offer ${entry.model}` };
  // Sign-in is per model: this one needs a key or sign-in its engine does
  // not have, as its catalog said or a run or sign-in check on it showed.
  // Only a fact says so: an unknown one does not exclude. A later run or
  // sign-in check on it that gets through clears a refusal (model-auth.ts).
  if (facts?.auth?.value === "missing") {
    return { code: "needs-auth", detail: "the model needs a key or sign-in the engine does not have; a run or sign-in check that gets through on it clears this" };
  }
  if (constraints.avoid?.signInModels?.some((model) => model.instanceId === entry.instanceId && model.model === entry.model)) {
    return { code: "needs-auth", detail: "an earlier attempt of this work failed to sign in on this model; the account's other models stay" };
  }
  const { required } = role;
  // K-04: the role's work is one tool-free call with no session (the
  // knowledge role). Only the engine's own declaration says it can make
  // that call on this model; none declared is not yes.
  if (required.oneShot && engine.oneShot !== "any-model") {
    return { code: "no-one-shot", detail: "the role's work is one text call with no session; the engine declares no such call" };
  }
  if (required.images && engine.images !== true) return { code: "capability", detail: engine.images === null ? "image input is not declared" : "no image input" };
  if (required.minContext !== undefined) {
    const window = facts?.contextWindow ?? null;
    if (window === null || window < required.minContext) {
      return { code: "capability", detail: window === null ? `context window unknown; the role needs ${required.minContext}` : `context window ${window} is below ${required.minContext}` };
    }
  }
  if (required.toolScope) {
    const support = engine.toolScopeSupport;
    if (support === null || (required.toolScope === "native-and-mcp" && support !== "native-and-mcp")) {
      return { code: "tool-scope", detail: `the role needs ${required.toolScope} tool scope; the engine declares ${support ?? "none"}` };
    }
  }
  // Q11 (P2-23): without a sandbox, a writer role's run goes only to an
  // engine that enforces permissions per call. Unknown is not yes.
  if (role.writerClass === "writer" && engine.perCallEnforcement !== true) {
    return { code: "no-enforcement", detail: engine.perCallEnforcement === null
      ? "the role writes code; the engine has not passed Hattera's permission check (Settings, Model routing, Permission checks)"
      : "the role writes code; the engine did not pass Hattera's permission check, or the owner said it does not enforce permissions per call" };
  }
  if (constraints.approvalMode && !engine.approvalModes?.includes(constraints.approvalMode)) {
    return { code: "approval-incompatible", detail: `the engine has no ${constraints.approvalMode} approval mode` };
  }
  if (constraints.avoid?.accounts?.includes(entry.instanceId)) return { code: "failed-before", detail: "an earlier attempt of this work failed on this account" };
  if (constraints.avoid?.entries?.some((avoided) => sameKey(avoided, entry))) return { code: "failed-before", detail: "an earlier attempt of this work found the account does not know this model" };
  const { refusal } = headroom;
  if (refusal && (refusal.until === null || refusal.until > now)) return { code: "quota-limited", detail: refusalDetail(refusal, headroom.usedPercent) };
  const clash = diversityClash(entry, role, constraints, true);
  if (clash) return { code: "diversity", detail: clash };
  return null;
}

function refusalDetail(refusal: QuotaRefusal, usedPercent: number | null): string {
  const until = refusal.until === null ? null : new Date(refusal.until).toISOString();
  if (refusal.reason === "lead-reserve") {
    return `the rest of the account's window${usedPercent === null ? "" : ` (${usedPercent}% used)`} is kept for the lead${until ? ` until it resets at ${until}` : ""}`;
  }
  return until ? `the account is limited until ${until}` : "the account is limited, with no reset known: a new allowance read or a run that succeeds there lifts it";
}

/** A diversity rule this entry breaks (required ones only, or preferred ones
 * only), described; null when none. An unknown vendor matches nothing. */
function diversityClash(entry: PoolEntry, role: RolePolicy, constraints: RouteConstraints, required: boolean): string | null {
  for (const rule of role.diversity) {
    if (rule.required !== required) continue;
    for (const run of constraints.related ?? []) {
      if (run.roleId !== rule.differentFrom) continue;
      const same = rule.level === "vendor" ? entry.vendor !== null && entry.vendor === run.vendor
        : rule.level === "account" ? entry.instanceId === run.instanceId
          : entry.model === run.model;
      if (same) return `same ${rule.level} as the ${rule.differentFrom} run`;
    }
  }
  return null;
}

interface Built {
  list: CandidateList;
  scored: Scored[];
  context: RankContext;
  /** The tiers candidates came from, in the pool's order. */
  tiers: string[];
  /** The tier opened for want of any candidate at or below the default. */
  availability: string | null;
  /** Allowed tiers above the default that stayed closed to the run. */
  closed: string[];
  /** Why the requested tier is closed to the run; null when it is open or
   * none was asked. */
  closedTier: string | null;
}

/** Scores the pool entries of `tiers`, or lists why each cannot serve. */
function scoreTiers(world: RouterWorld, role: RolePolicy, constraints: RouteConstraints, tiers: readonly string[], engines: ReadonlyMap<string, EngineCapability>): { scored: Scored[]; excluded: Exclusion[] } {
  const scored: Scored[] = [];
  const excluded: Exclusion[] = [];
  const requester = constraints.requesterVendor ?? null;
  for (const entry of world.pool.entries) {
    // A model the owner has not admitted is not in the pool: it is neither
    // a candidate nor an exclusion.
    const tier = entry.tier;
    if (entry.status === "offered" || tier === null || !tiers.includes(tier)) continue;
    const key = keyOf(entry);
    const facts = world.models(key);
    const headroom = world.quota.headroom(key);
    const out = exclusionOf(entry, engines.get(entry.instanceId), facts, headroom, role, constraints, world.now);
    if (out) {
      excluded.push({ key, vendor: entry.vendor, tier, ...out });
      continue;
    }
    const price = facts?.price ?? null;
    const preferredClash = diversityClash(entry, role, constraints, false);
    scored.push({
      entry,
      tier,
      tierIndex: world.pool.tiers.indexOf(tier),
      verified: facts?.verified ?? false,
      headroom: headroomClass(headroom, world.now),
      priceBasis: price?.basis ?? "unknown",
      meteredCost: price?.basis === "metered" && price.usdPerMTok ? price.usdPerMTok.input + price.usdPerMTok.output : null,
      diversityPenalty: preferredClash !== null,
      ownVendor: requester !== null && entry.vendor === requester,
      reasons: preferredClash ? [`diversity-preferred: ${preferredClash}`] : [],
    });
  }
  return { scored, excluded };
}

/** The tier ranked first: a reviewing role's highest high-risk tier on a
 * high-risk brief; else the role's default, or one tier below it for a
 * low-complexity brief when that tier is open. */
function targetTierIndex(role: RolePolicy, profile: RouteProfile, open: readonly string[], poolTiers: readonly string[]): number {
  const defaultIndex = poolTiers.indexOf(role.defaultTier);
  const risk = open.filter((tier) => riskTiersOf(role, profile).includes(tier)).map((tier) => poolTiers.indexOf(tier));
  if (risk.length) return Math.max(...risk);
  const below = poolTiers[defaultIndex - 1];
  return profile.complexity === "low" && below !== undefined && open.includes(below) ? defaultIndex - 1 : defaultIndex;
}

/** The refusal for a tier above the default that no evidence opened. */
function closedTierText(role: RolePolicy, tier: string, availability: string | null): string {
  return `Tier ${tier} is above the ${role.roleId} role's default tier (${role.defaultTier}). Work above the default tier needs evidence: a run of the same work that failed on its own report (delegate again with previous_run). Sharpen the brief or split the work first; a reason alone is not enough.${availability ? ` Nothing at or below the default can run now, so tier ${availability} is open instead.` : ""}`;
}

function build(world: RouterWorld, role: RolePolicy, profile: RouteProfile, constraints: RouteConstraints, uses: { accounts: ReadonlyMap<string, number>; vendors: ReadonlyMap<string, number> }): Built {
  const poolTiers = world.pool.tiers;
  const engines = new Map(world.engines.map((engine) => [engine.instanceId, engine]));
  const open = openTiersFor(role, profile, constraints, poolTiers);
  const closed = allowedTiersFor(role, profile, poolTiers).filter((tier) => !open.includes(tier));
  const base = scoreTiers(world, role, constraints, open, engines);
  const scored = [...base.scored];
  const excluded = [...base.excluded];
  // A low-complexity brief takes a free model wherever the role may run:
  // it costs nothing, so it is the cheapest capable executor even in a tier
  // above the default. Only free entries of closed tiers join; the tiers
  // themselves stay closed (not for a reviewing role's high-risk brief,
  // which aims at review strength).
  if (profile.complexity === "low" && !riskTiersOf(role, profile).length) {
    const free = scoreTiers(world, role, constraints, closed, engines).scored.filter((item) => item.priceBasis === "free");
    scored.push(...free);
  }
  // Availability: when no entry of the open tiers can serve, the nearest
  // closed tier above the default that has a candidate opens. The tiers
  // passed on the way are listed with their exclusions.
  let availability: string | null = null;
  if (!scored.length) {
    for (const tier of closed) {
      const next = scoreTiers(world, role, constraints, [tier], engines);
      excluded.push(...next.excluded);
      if (next.scored.length) {
        scored.push(...next.scored);
        availability = tier;
        break;
      }
    }
  }
  const opened = availability ? [...open, availability] : open;
  // A requested tier narrows candidates and exclusions to that tier.
  const asked = profile.tier;
  const closedTier = asked !== undefined && closed.includes(asked) && asked !== availability ? closedTierText(role, asked, availability) : null;
  const tiers = asked === undefined ? opened : opened.filter((tier) => tier === asked);
  const inTiers = (tier: string) => tiers.includes(tier);
  const kept = asked === undefined ? scored : scored.filter((item) => inTiers(item.tier));
  const keptExcluded = asked === undefined ? excluded : excluded.filter((item) => inTiers(item.tier));
  // A ready engine with no models has no pool entry to exclude: it is
  // excluded on its own, so "available, no models" is never silent (P1-19).
  const pooled = new Set(world.pool.entries.map((entry) => entry.instanceId));
  for (const engine of world.engines) {
    if (engine.state !== "ready" || engine.catalog?.models !== 0 || pooled.has(engine.instanceId)) continue;
    keptExcluded.push({ key: { instanceId: engine.instanceId, model: "", variant: "" }, vendor: null, tier: "", code: "no-models", detail: noModelsDetail(engine) });
  }
  const defaultTierIndex = poolTiers.indexOf(role.defaultTier);
  // A reviewing role's high-risk brief aims at review strength, so a low
  // complexity does not put free models of lower tiers before it.
  const riskAimed = opened.some((tier) => riskTiersOf(role, profile).includes(tier));
  const context: RankContext = { defaultTierIndex, targetTierIndex: targetTierIndex(role, profile, opened, poolTiers), freeFirst: profile.complexity === "low" && !riskAimed,
    accountUses: uses.accounts, vendorUses: uses.vendors };
  kept.sort((a, b) => {
    for (const { compare } of RANKING) {
      const order = compare(a, b, context);
      if (order) return order;
    }
    return byKey(a, b, context);
  });
  const candidates = kept.map((item, index): Candidate => ({
    key: keyOf(item.entry),
    vendor: item.entry.vendor,
    tier: item.tier,
    rank: index + 1,
    verified: item.verified,
    headroom: item.headroom,
    priceBasis: item.priceBasis,
    reasons: [...item.reasons, ...(item.tierIndex > defaultTierIndex ? [`above the default tier (${role.defaultTier})`] : [])],
  }));
  keptExcluded.sort((a, b) => compareText(a.key.instanceId, b.key.instanceId) || compareText(a.key.model, b.key.model) || compareText(a.key.variant, b.key.variant));
  return {
    list: { roleId: role.roleId, candidates, excluded: keptExcluded, poolVersion: world.pool.version, quotaSnapshotAt: world.quota.snapshotAt() },
    scored: kept,
    context,
    tiers,
    availability,
    closed: closed.filter((tier) => tier !== availability),
    closedTier,
  };
}

/** Why the role may not run on the tier the profile asks for; null when it
 * asks none or the role may. A tier the role may run on only with evidence
 * is refused by routeRefusal, which reads the pool. */
export function tierRefusal(role: RolePolicy, profile: RouteProfile, poolTiers: readonly string[]): string | null {
  if (profile.tier === undefined) return null;
  const allowed = allowedTiersFor(role, profile, poolTiers);
  if (allowed.includes(profile.tier)) return null;
  const highRiskOnly = !profile.highRisk && reviewsWork(role) && role.highRiskTiers.includes(profile.tier);
  return `The ${role.roleId} role does not run on tier ${profile.tier}${highRiskOnly ? " unless the brief is marked high-risk" : ""}; it runs on ${allowed.join(", ") || "no tier of this pool"}.`;
}

/** Why the run may not use the tier the profile asks for, reading the pool:
 * a tier the role may not run on, or one above its default that no
 * evidence opened. Null when it asks none or may. */
export function routeRefusal(world: RouterWorld, role: RolePolicy, profile: RouteProfile = {}, constraints: RouteConstraints = {}): string | null {
  return tierRefusal(role, profile, world.pool.tiers) ?? build(world, role, profile, constraints, NO_USES).closedTier;
}

const NO_USES = { accounts: new Map<string, number>(), vendors: new Map<string, number>() };

/** Ranked candidates for one run of `role`, with every exclusion's code. */
export function candidates(world: RouterWorld, role: RolePolicy, profile: RouteProfile = {}, constraints: RouteConstraints = {}): CandidateList {
  return build(world, role, profile, constraints, NO_USES).list;
}

// ── Decision ────────────────────────────────────────────────────────────

export type RouteRequester =
  | { kind: "lead"; botId: string; runId?: string }
  | { kind: "person" }
  | { kind: "system"; component: string };

export interface DecideRequest {
  role: RolePolicy;
  profile?: RouteProfile;
  constraints?: Omit<RouteConstraints, "requesterVendor">;
  requestedBy: RouteRequester;
  /** The vendor of the requester's own selection; null when unknown. */
  requesterVendor?: string | null;
  /** An explicit choice; the top candidate when absent. */
  pick?: PoolKey;
  reason?: string;
  /** For a refusal the lead reads (P1-14): name each entry by this label
   * and name no vendor, engine or exclusion detail, so the text carries no
   * brand. Absent, refusals name entries by instance and model. */
  brandFree?: (key: PoolKey) => string;
}

/** What the decision records beyond the router's own top pick. The first
 * three need a reason: an override of the top candidate; a tier above the
 * role's default that evidence opened (a failed run of the same work);
 * the requester's own vendor over an equal one. `above-default-availability`
 * needs none: nothing at or below the default could serve, so the nearest
 * tier above it opened. */
export type RouteConcern = "override" | "above-default-tier" | "own-vendor" | "above-default-availability";

/** A decision before it is recorded (the store adds id and time). */
export interface RouteDecisionDraft {
  roleId: string;
  requestedBy: RouteRequester;
  profile: RouteProfile;
  constraints: RouteConstraints;
  /** The role policy the decision applied, without its bot list. */
  policy: Omit<RolePolicy, "bots" | "botsSource">;
  poolVersion: number;
  quotaSnapshotAt: number | null;
  candidates: Candidate[];
  excluded: Exclusion[];
  chosen: PoolKey & { vendor: string | null; tier: string };
  chosenBy: "router-top" | "lead-override";
  reason: string | null;
  concerns: RouteConcern[];
  decidedAt: number;
}

export type RouteRefusalCode = "tier-not-allowed" | "evidence-required" | "no-candidates" | "not-a-candidate" | "reason-required";

export type Decided =
  | { ok: true; decision: RouteDecisionDraft }
  | { ok: false; code: RouteRefusalCode; error: string; alternatives: Candidate[]; excluded: Exclusion[] };

const MAX_ALTERNATIVES = 5;

function decideOne(world: RouterWorld, request: DecideRequest, uses: { accounts: Map<string, number>; vendors: Map<string, number> }): Decided {
  const profile = request.profile ?? {};
  const constraints: RouteConstraints = { ...request.constraints, requesterVendor: request.requesterVendor ?? null };
  const { list, scored, context, tiers, availability, closed, closedTier } = build(world, request.role, profile, constraints, uses);
  const alternatives = list.candidates.slice(0, MAX_ALTERNATIVES);
  const refuse = (code: RouteRefusalCode, error: string): Decided => ({ ok: false, code, error, alternatives, excluded: list.excluded });
  const roleName = `the ${request.role.roleId} role`;
  const brandFree = request.brandFree;
  const name = brandFree ?? keyText;
  const tierRefused = tierRefusal(request.role, profile, world.pool.tiers);
  if (tierRefused) return refuse("tier-not-allowed", tierRefused);
  if (closedTier) return refuse("evidence-required", closedTier);
  if (!scored.length) {
    return refuse("no-candidates", `No pool entry can serve ${roleName} now${list.excluded.length ? `: ${list.excluded.map((excluded) => `${name(excluded.key)} (${excluded.code})`).join(", ")}` : ""}.`);
  }
  const pickIndex = request.pick ? scored.findIndex((item) => sameKey(item.entry, request.pick!)) : 0;
  if (pickIndex < 0) {
    const pick = request.pick!;
    const out = list.excluded.find((excluded) => sameKey(excluded.key, pick));
    if (out) return refuse("not-a-candidate", `${name(pick)} is excluded (${brandFree ? out.code : `${out.code}: ${out.detail}`}). Pick one of the candidates.`);
    // A pick in an allowed tier above the default that no evidence opened.
    const pickTier = world.pool.entries.find((entry) => entry.status === "in_pool" && sameKey(entry, pick))?.tier ?? null;
    if (pickTier !== null && closed.includes(pickTier)) return refuse("evidence-required", closedTierText(request.role, pickTier, availability));
    return refuse("not-a-candidate", `${name(pick)} is not in the pool for ${roleName}'s tiers (${tiers.join(", ")}). Pick one of the candidates.`);
  }
  const chosen = scored[pickIndex]!;
  const concerns: RouteConcern[] = [];
  const explain: string[] = [];
  if (pickIndex > 0) {
    concerns.push("override");
    explain.push(`${name(keyOf(chosen.entry))} is not the top candidate (${name(keyOf(scored[0]!.entry))})`);
  }
  // Above the role's default: for want of anything else (no reason needed),
  // on a reviewing role's high-risk brief (the route itself), or on the
  // evidence of a failed run, which the reason must name.
  if (chosen.tierIndex > context.defaultTierIndex) {
    if (chosen.tier === availability) {
      concerns.push("above-default-availability");
    } else if (!riskTiersOf(request.role, profile).includes(chosen.tier)) {
      concerns.push("above-default-tier");
      explain.push(`tier ${chosen.tier} is above ${roleName}'s default tier (${request.role.defaultTier}): name the failed run that shows the default tier is not enough`);
    }
  }
  if (pickIndex > 0) {
    if (chosen.ownVendor) {
      // Everything before the pick ranks at least as high.
      const rival = scored.slice(0, pickIndex).find((item) => item.entry.vendor !== null && !item.ownVendor
        && item.tier === chosen.tier && cheaperOrEqual(item, chosen));
      if (rival) {
        concerns.push("own-vendor");
        explain.push(brandFree
          ? `it is your own vendor, while ${name(keyOf(rival.entry))} of another vendor is in the same tier, cheaper or equal, and ranks higher`
          : `it is your own vendor (${chosen.entry.vendor}), while ${keyText(keyOf(rival.entry))} of ${rival.entry.vendor} is in the same tier, cheaper or equal, and ranks higher`);
      }
    }
  }
  const reason = request.reason?.trim() || null;
  if (explain.length && !reason) {
    return refuse("reason-required", `${pickIndex > 0 ? "A pick other than the top candidate" : "This choice"} needs a reason: ${explain.join("; ")}.`);
  }
  uses.accounts.set(chosen.entry.instanceId, (uses.accounts.get(chosen.entry.instanceId) ?? 0) + 1);
  uses.vendors.set(chosen.entry.vendor ?? "", (uses.vendors.get(chosen.entry.vendor ?? "") ?? 0) + 1);
  const { bots: _bots, botsSource: _botsSource, ...policy } = request.role;
  return {
    ok: true,
    decision: {
      roleId: request.role.roleId,
      requestedBy: request.requestedBy,
      profile,
      constraints,
      policy,
      poolVersion: list.poolVersion,
      quotaSnapshotAt: list.quotaSnapshotAt,
      candidates: list.candidates,
      excluded: list.excluded,
      chosen: { ...keyOf(chosen.entry), vendor: chosen.entry.vendor, tier: chosen.tier },
      chosenBy: pickIndex === 0 ? "router-top" : "lead-override",
      reason,
      concerns,
      decidedAt: world.now,
    },
  };
}

/** One decision: the top candidate, or the requester's pick with a reason. */
export function decide(world: RouterWorld, request: DecideRequest): Decided {
  return decideOne(world, request, { accounts: new Map(), vendors: new Map() });
}

/** Decisions for runs that start together, in order: each later one ranks
 * accounts and vendors already chosen in the batch lower, after headroom and
 * price, so equal candidates spread. */
export function decideAll(world: RouterWorld, requests: readonly DecideRequest[]): Decided[] {
  const uses = { accounts: new Map<string, number>(), vendors: new Map<string, number>() };
  return requests.map((request) => decideOne(world, request, uses));
}
