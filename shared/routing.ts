// Types of the routing spine (Hattera v2 phase 1). The router filters engines
// by these facts, never by an engine's name: driver kinds and vendors are
// data here, carried along but never ranked.
import type { ApprovalMode } from "./approval-mode.ts";
import type { CheckState } from "./check-state.ts";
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
  /** Distinct vendors the instance's model catalog reports for its models
   * (catalog option `vendor`), sorted. Null when the catalog reports none. */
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
  /** The engine enforces permissions per call (Q11, P2-23): its stored
   * permission check passed, or the owner vouched for it (EngineEnforcement).
   * False when the check failed or the owner said no; null while it is
   * unchecked or the check could not finish, which routing never reads as
   * yes. */
  perCallEnforcement: boolean | null;
  images: boolean | null;
  /** Context window of the catalog's default model, when the catalog knows it. */
  contextWindow: number | null;
  agentsMcp: boolean | null;
  /** What the engine's one-shot text call can do (K-04): `any-model` runs
   * any model of its catalog by id. Null when the driver declares no
   * one-shot call; a role that needs one excludes it as `no-one-shot`. */
  oneShot: OneShotSupport | null;
  place: EnginePlace;
  /** Facts that rest on a schema rather than a seen run; empty otherwise. */
  provenance: Partial<Record<CapabilityFact, FactProvenance>>;
  /** What the last catalog probe gave (P1-19); null when nobody read it. An
   * available engine whose catalog has no models is excluded as `no-models`. */
  catalog?: CatalogState | null;
}

/** What a driver's one-shot text call can do, as it declares it (K-04). */
export const ONE_SHOT_SUPPORT = ["any-model"] as const;
export type OneShotSupport = (typeof ONE_SHOT_SUPPORT)[number];

/** The facts that can carry a provenance. */
export type CapabilityFact = Exclude<keyof EngineCapability, "instanceId" | "driverKind" | "state" | "reason" | "place" | "provenance" | "catalog">;

/** GET /api/routing/engines */
export interface EngineCapabilitiesResponse {
  engines: EngineCapability[];
}

/** Where a model fact came from (model-facts rule 1): the engine's own
 * catalog or API said it (`provider-listed`), a real run showed it
 * (`observed`), Hattera's own check showed it (`probed`), or the owner set
 * it (`owner`). Nothing is inferred from a model's name or id. */
export const FACT_SOURCES = ["provider-listed", "observed", "probed", "owner"] as const;
export type FactSource = (typeof FACT_SOURCES)[number];
/** A fact nobody stated has the source `unknown`. So does a stored fact
 * written before facts carried a source: it is read back as it was, never
 * as a trusted one. */
export type FactSourceOrUnknown = FactSource | "unknown";

const isFactSource = (value: unknown): value is FactSource => FACT_SOURCES.includes(value as FactSource);

/** What running a model costs, with where that came from: nothing, a
 * subscription's quota, or metered per token (with the price when the source
 * gives one, in US dollars per million tokens). `unknown` when nobody said.
 * Price only orders candidates; it never grants sign-in, pool membership or
 * writing. */
export type ModelPrice =
  | {
    basis: "free" | "subscription" | "metered";
    usdPerMTok?: { input: number; output: number };
    source: FactSourceOrUnknown;
    /** When the source last said so (epoch ms), when it dates its data:
     * a provider's catalog file carries the time it was fetched. A dated
     * `free` older than FREE_PRICE_MAX_AGE_MS reads as unknown. */
    asOf?: number;
  }
  | { basis: "unknown"; source: "unknown" };
export type ModelPriceBasis = ModelPrice["basis"];
export const UNKNOWN_PRICE: ModelPrice = Object.freeze({ basis: "unknown", source: "unknown" }) as ModelPrice;

const PRICE_BASES: readonly ModelPriceBasis[] = ["free", "subscription", "metered"];

/** How long a dated `free` stays free: 24 hours. Providers offer a model
 * free for a while (a beta) and then charge for it or drop it, and their
 * catalogs say so on their next refresh. 24 hours is Hattera's own
 * models.dev freshness window (CATALOG_MAX_AGE_MS): it allows for a day
 * offline while an expired beta cannot keep counting as free on old data.
 * Where Hattera fetches models.dev itself it does so about every 12 hours
 * (server/model-catalog/refresher.ts), so a model still listed free stays
 * free between refreshes.
 * How often a provider's own catalog file is refreshed is that provider's
 * business (for OpenCode, see server/drivers/acp/opencode-listed-prices.ts);
 * data it has not refreshed in a day simply stops counting as free. Only `free` expires: it is the one basis that admits a model to
 * free-first routing and to owner rules on price alone, so it is the one
 * whose staleness can bill. */
export const FREE_PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A stored or reported price, read strictly: a known basis keeps its
 * source only when the source is one of FACT_SOURCES, so a record from
 * before sources (or with a source nobody defined) reads as `unknown`
 * sourced. A `free` whose source dated it more than FREE_PRICE_MAX_AGE_MS
 * before `now` (or that far ahead of it) reads as UNKNOWN_PRICE: the provider has
 * not said it lately. Anything that is not a price at all reads as
 * UNKNOWN_PRICE. */
export function modelPriceOf(value: unknown, now: number = Date.now()): ModelPrice {
  if (!value || typeof value !== "object") return UNKNOWN_PRICE;
  const raw = value as { basis?: unknown; usdPerMTok?: unknown; source?: unknown; asOf?: unknown };
  if (!PRICE_BASES.includes(raw.basis as ModelPriceBasis)) return UNKNOWN_PRICE;
  const basis = raw.basis as Exclude<ModelPriceBasis, "unknown">;
  const source: FactSourceOrUnknown = isFactSource(raw.source) ? raw.source : "unknown";
  const asOf = typeof raw.asOf === "number" && Number.isFinite(raw.asOf) ? raw.asOf : undefined;
  if (basis === "free" && asOf !== undefined && (now - asOf > FREE_PRICE_MAX_AGE_MS || asOf - now > FREE_PRICE_MAX_AGE_MS)) return UNKNOWN_PRICE;
  const vector = raw.usdPerMTok as { input?: unknown; output?: unknown } | undefined;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return {
    basis,
    ...(vector && finite(vector.input) && finite(vector.output) ? { usdPerMTok: { input: vector.input, output: vector.output } } : {}),
    source,
    ...(asOf !== undefined ? { asOf } : {}),
  };
}

/** A yes or no about one model (it calls tools, it reads images), with
 * where that came from. Absent when nobody said. */
export interface ModelCapabilityFact {
  value: boolean;
  source: FactSource;
}

/** Whether one model can run without a sign-in, per model and from
 * evidence (model-facts rule 3): `none` runs with no key or sign-in at all
 * (the provider said so, or a run succeeded with no credential); `present`
 * needs one and the engine has it; `missing` needs one the engine does not
 * have (a run or Hattera's sign-in check failed on sign-in), so it waits as
 * `needs-auth` until a run or a sign-in check gets through on it; `unknown`
 * when nothing says. An engine whose own sign-in covers
 * every model reports no per-model fact: its state says it. */
export type ModelAuthValue = "none" | "present" | "missing" | "unknown";
export type ModelAuth =
  | { value: "none" | "present" | "missing"; source: FactSourceOrUnknown }
  | { value: "unknown"; source: "unknown" };
export const MODEL_AUTH: readonly ModelAuthValue[] = ["none", "present", "missing", "unknown"];
export const UNKNOWN_AUTH: ModelAuth = Object.freeze({ value: "unknown", source: "unknown" }) as ModelAuth;

/** A stored or reported auth fact, read strictly. The bare string form
 * stored before facts carried a source reads as that value with source
 * `unknown`; anything else that is not an auth fact reads as UNKNOWN_AUTH. */
export function modelAuthOf(value: unknown): ModelAuth {
  const raw = typeof value === "string" ? { value, source: undefined } : value && typeof value === "object" ? value as { value?: unknown; source?: unknown } : null;
  if (!raw || raw.value === "unknown" || !MODEL_AUTH.includes(raw.value as ModelAuthValue)) return UNKNOWN_AUTH;
  return { value: raw.value as Exclude<ModelAuthValue, "unknown">, source: isFactSource(raw.source) ? raw.source : "unknown" };
}

// ── Model pool (P1-05) ─────────────────────────────────────────────────

/** Why a suggested tier is what it is: a free model, a reported price, or no
 * price at all (a guess the owner should check). `owner` once they set it. */
export type PoolTierBasis = "free" | "price" | "no_price" | "owner";
export type PoolTierSource = "suggested" | "owner";
/** `offered`: the engine offers the model, but it is not in the pool until
 * the owner admits it, by hand or through an admission rule they wrote.
 * Price never admits a model on its own. */
export type PoolEntryStatus = "in_pool" | "offered" | "removed_by_owner";
export type PoolAddedReason = "seed" | "catalog_new" | "migration";
/** Who set an entry's vendor: the engine's catalog (refreshed on every
 * sync), or the owner (kept until the owner hands it back). */
export type PoolVendorSource = "engine" | "owner";

/** The selection a pool entry stands for. `variant` is "" for the model
 * itself. */
export interface PoolKey {
  instanceId: string;
  model: string;
  variant: string;
}

/** A model that is known: who made it, and the maker's own published id. */
export interface KnownModel {
  known: true;
  maker: string;
  id: string;
  /** From the maker's own provider in the catalog, null when it does not
   * list the id: its name without notes on a mode, the maker's shortest name
   * that this one adds to, and its release date. */
  name: string | null;
  base: string | null;
  released: string | null;
  /** The engine reported it for a run; the engine's own listing says what the
   * name runs; or the name is an id the maker's own provider lists. */
  source: "engine-reported" | "engine-listing" | "maker-catalog";
}
/** Why it is not known which model a name or a run is. `not-reported`: the
 * engine did not say what ran. `alias`: the name moves with the newest model
 * and nothing says which that is. `maker-unknown`: the provider serving it is
 * not its maker's own, or is not known. `not-listed`: neither the engine nor
 * the maker's own provider lists the id. `not-recorded`: from before this was
 * stored. */
export const UNKNOWN_MODEL_REASONS = ["not-reported", "alias", "maker-unknown", "not-listed", "not-recorded"] as const;
export interface UnknownModel {
  known: false;
  why: (typeof UNKNOWN_MODEL_REASONS)[number];
}
/** Which model a name stands for or a run ran on (server/routing/
 * model-identity.ts, which alone compares two). */
export type ModelIdentity = KnownModel | UnknownModel;

export interface PoolEntry extends PoolKey {
  /** Which model the entry's name stands for, as the last sync could tell.
   * Information: it decides nothing about the entry. */
  identity?: ModelIdentity;
  /** The id the engine's own listing says the name runs, as it writes it. */
  resolvesTo?: string;
  /** The upstream provider serving the model: what the engine reports, or
   * the owner's own value. Null when neither says; vendor neutrality and
   * verifier diversity then do not apply to the entry. Data, never ranked. */
  vendor: string | null;
  vendorSource: PoolVendorSource;
  /** Null only for a model not in the pool whose price nobody reports: it
   * gets a tier when the owner admits it. */
  tier: string | null;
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
  /** Whether this model needs a key or sign-in (ModelAuth), with its
   * source; null when the catalog no longer lists it. */
  auth: ModelAuth | null;
  /** What runs and Hattera's sign-in checks showed of it, for the pool
   * page. Absent where nothing reads it (the router's own view), and when
   * `auth` is null. */
  authEvidence?: ModelAuthEvidence;
  /** The owner's admission rule that put the entry in the pool; null when
   * the owner admitted it by hand (or before rules were recorded). While
   * that rule exists, the entry goes back to `offered` once the rule no
   * longer matches the model. */
  admittedByRule: string | null;
  /** An entry the owner admitted by hand whose price left free: what it
   * became and when, until the owner acts on the entry (tier or status) or
   * it is listed free again. Null when nothing changed. */
  priceChange: PoolPriceChange | null;
  /** The entry's id now runs another model, by what its engine says it runs
   * (an alias moved on an update): what it ran and runs now, and when. Set
   * on an entry in the pool, or one a rule admitted and the change sent back
   * to offered, until the owner acts on the entry. Null when nothing
   * changed. */
  modelChange: PoolModelChange | null;
  /** Whether Hattera may run work on it now. Every model of a signed-in
   * account is, unless `whyNot` says otherwise; nothing has to be admitted
   * first. */
  usable: boolean;
  /** The first thing that stops it, or null when it is usable: the owner
   * removed it; its account charges per use, or nobody knows how it is paid
   * for, and the owner has not said yes to that account (PoolAccount); or it
   * cannot run now (`unavailableReason` says why). */
  whyNot: PoolNotUsable | null;
  /** It appeared in an engine Hattera already knew, and nobody has placed it
   * yet. It is usable at once. */
  isNew: boolean;
  /** For an entry in no group: the group Hattera would place it in, as in its
   * draft (PoolDraft). Null when it stands in one, or Hattera cannot tell. */
  suggestedGroup: Level | null;
  /** Who placed it in its level, or left it out of every one. Hattera never
   * moves what the owner placed, moved or left out. Null while nobody has. */
  placedBy: PlacedBy | null;
  /** The newer version of the same line that it stands right behind, in the
   * same level: it takes work only while that one cannot run. */
  olderThan: PoolKey | null;
  shownAs: ShownAs;
  /** Short names of the same model in the same account that this entry
   * stands for too. A choice stored under one keeps working. */
  alsoAs: string[];
}

export type PlacedBy = "owner" | "hattera";

/** The real model behind an entry, for every screen that names one. */
export interface ShownAs {
  /** The maker's name for the model; the exact id when the maker's list has
   * no name for it. Empty while nothing says which model it is: the screen
   * then says that it is the program's own choice. */
  name: string;
  exactId: string | null;
  /** What said so: the engine's report of its last finished run, the
   * engine's own listing, or the identity record; null when nothing did. */
  from: "run" | "listing" | "identity" | null;
  /** The last run and the listing name two different models. The run's is
   * shown. */
  disagrees: boolean;
}

/** How hard a piece of work is, hardest first. This is the one list of the
 * levels: whatever counts, orders or shows them reads it here. The lead or
 * the owner says it; not said is DEFAULT_LEVEL. */
export const LEVELS = ["extra_hard", "hard", "normal", "easy", "very_easy"] as const;
export type Level = (typeof LEVELS)[number];
export const DEFAULT_LEVEL: Level = "normal";
export const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level);

/** How many of Hattera's own changes GET shows. */
export const LEVEL_CHANGES_SHOWN = 20;

/** One value for every level, in their order. */
export const perLevel = <T>(value: (level: Level) => T): Record<Level, T> => Object.fromEntries(LEVELS.map((level) => [level, value(level)])) as Record<Level, T>;

/** The most characters of the owner's own text for a level. */
export const LEVEL_TEXT_MAX = 200;

/** The entries that are good enough for work of each level, from any
 * providers, each group in the order they are tried. Any level may be empty.
 * An entry is in at most one group; one in none is not placed. */
export type PoolGroups = Record<Level, PoolKey[]>;

/** The groups Hattera drafts until the owner has saved some. They rest on
 * what the makers publish about each model, looked up by which model it is,
 * account by account, and claim nothing between two makers. */
export interface PoolDraft {
  groups: PoolGroups;
  /** Hattera could not place these, each with why. */
  notPlaced: { key: PoolKey; why: string }[];
}

/** A new model, or a newer version that would take an older one's place,
 * that waits for the owner while `keepUpToDate` is off. */
export interface PoolWaiting {
  key: PoolKey;
  suggestedGroup: Level | null;
  /** The older version whose place it would take. */
  replaces: PoolKey | null;
}

/** One place Hattera gave by itself. */
export interface PoolLevelChange {
  id: string;
  at: number;
  key: PoolKey;
  /** The level it was in; null when it was in none. */
  from: Level | null;
  to: Level;
  undone: boolean;
}

export type PoolNotUsable = "removed" | "needs-yes" | "unavailable";

/** What every refusal answers with when only the owner's yes to spending money
 * on an account is missing: the choice stands to be sent again once they said
 * it (PoolPatch.accountYes). */
export interface MoneyQuestion {
  error: string;
  needsYes: { instanceId: string };
}

/** How an account is paid for. `unknown` when its engine does not say and
 * its models' listed prices do not settle it. */
export const ACCOUNT_BILLING = ["subscription", "free", "per-use", "unknown"] as const;
export type AccountBilling = (typeof ACCOUNT_BILLING)[number];

/** One account's billing and the owner's yes to spending money on it. */
export interface PoolAccount {
  instanceId: string;
  billing: AccountBilling;
  /** When the owner said yes to the whole account; null when they have not,
   * or took it back. */
  yesAt: number | null;
  /** The account charges per use, or nobody knows, and there is no yes: its
   * models wait, but for those the owner had admitted one by one before
   * accounts had a yes. */
  needsYes: boolean;
}

/** What an entry's id ran and runs now, in its engine's own words. */
export interface PoolModelChange {
  from: string;
  to: string;
  at: number;
}

/** What a price that was free became: another basis, `unknown` (nobody
 * lists it free any more, or the listing is too old), or `gone` (its
 * catalog no longer offers the model). */
export interface PoolPriceChange {
  from: "free";
  to: "metered" | "subscription" | "unknown" | "gone";
  at: number;
}

// ── Sign-in checks (model facts, rule 3) ──

/** What one sign-in check of a model showed: the engine answered on it
 * (`signed-in`), refused it for a missing or bad key or sign-in
 * (`refused`), or the check could not tell (`error`: the turn failed for
 * another reason, did not start, or ran out of time). Only the first two
 * change the model's sign-in fact. */
export type AuthCheckOutcome = "signed-in" | "refused" | "error";
export const AUTH_CHECK_OUTCOMES = ["signed-in", "refused", "error"] as const satisfies readonly AuthCheckOutcome[];

export interface ModelAuthCheck {
  outcome: AuthCheckOutcome;
  detail: string;
  checkedAt: number;
  /** Hattera ran it on its own (the engine's credentials may have changed),
   * not the owner from the pool page. */
  automatic: boolean;
}

export interface ModelAuthEvidence {
  /** When a run or a check last refused the model's sign-in, while that is
   * the latest word on it; null otherwise. */
  refusedAt: number | null;
  /** The last sign-in check of the model, whatever it showed. */
  lastCheck: ModelAuthCheck | null;
  /** A check of the model is queued or running. */
  checking: boolean;
}

/** POST /api/routing/pool/auth-check: check one model's sign-in now. The
 * variant does not matter (sign-in is per model) and is accepted so a pool
 * key can be sent as it is. */
export interface AuthCheckRequest {
  instanceId: string;
  model: string;
  variant?: string;
}

export interface AuthCheckResponse {
  check: ModelAuthCheck;
  /** The pool after the check, with the model's sign-in fact as it now reads. */
  pool: PoolResponse;
}

/** Where a price fact came from, as the pool's admission rules name it: one
 * of the model-fact sources (FactSource). A price whose source is unknown
 * never matches a rule that names a price fact. The catalog carries it as
 * the price's `source`; the pool reads it there. */
export type PoolRulePriceSource = FactSource;
export const POOL_RULE_PRICE_SOURCES: readonly PoolRulePriceSource[] = FACT_SOURCES;
/** The price bases and sign-in values a rule can name. A price nobody
 * stated never matches a rule that names a basis or a source, except a rule
 * that names `unknown` itself: the owner's opt-in to admit a named engine's
 * unpriced models (their own provider, say). Such a rule names no source. */
export type PoolRulePriceBasis = ModelPriceBasis;
export const POOL_RULE_PRICE_BASES: readonly PoolRulePriceBasis[] = ["free", "subscription", "metered", "unknown"];
export type PoolRuleAuth = Exclude<ModelAuthValue, "unknown">;
export const POOL_RULE_AUTH: readonly PoolRuleAuth[] = ["none", "present", "missing"];

/** An owner's admission rule: a model one engine instance offers joins the
 * pool on its own, at `tier`, when every fact the rule names matches what
 * the engine's catalog says now. A null fact matches anything; a fact the
 * catalog does not report never matches a rule that names it. Rules match
 * generic facts only, never a model's id or a provider's name. */
export interface PoolAdmissionRule {
  id: string;
  instanceId: string;
  priceBasis: PoolRulePriceBasis | null;
  priceSource: PoolRulePriceSource | null;
  auth: PoolRuleAuth | null;
  tier: string;
  createdAt: number;
}

/** A rule as the owner writes it; absent facts match anything. */
export interface PoolAdmissionRuleInput {
  instanceId: string;
  priceBasis?: PoolRulePriceBasis | null;
  priceSource?: PoolRulePriceSource | null;
  auth?: PoolRuleAuth | null;
  tier: string;
}

/** GET /api/routing/pool */
export interface PoolResponse {
  version: number;
  /** The owner's labels from before the groups. Nothing chooses by them. */
  tiers: string[];
  entries: PoolEntry[];
  /** The groups work is chosen from now. */
  groups: PoolGroups;
  /** What the lead model is told each level is for: the owner's own words
   * where they wrote some, else Hattera's. */
  levelText: Record<Level, string>;
  /** Whose groups they are. Until the owner has saved some they are
   * Hattera's, and a failed check does not move work between them. */
  groupsBy: "owner" | "hattera";
  /** Null once the owner has saved groups; GET /api/routing/pool/draft makes
   * one at any time. */
  draft: PoolDraft | null;
  accounts: PoolAccount[];
  /** Hattera places new models by itself and says so; false: it asks first,
   * and each waits in `waiting`. */
  keepUpToDate: boolean;
  waiting: PoolWaiting[];
  /** The last places Hattera gave by itself, newest first, at most
   * LEVEL_CHANGES_SHOWN. */
  levelChanges: PoolLevelChange[];
  /** The owner's target share (0 to 1) of delegated runs on the highest
   * tier, or null when none is set. Shown against the current share in the
   * routing report; nothing recalibrates routing from it yet. Absent only
   * in records built without the store. */
  premiumTargetShare?: number | null;
  /** How many candidates the lead reads in route_preview (top N by rank).
   * Absent only in records built without the store (12 then). */
  leadListCap?: number;
  /** The owner's admission rules, oldest first. Absent only in records
   * built without the store. */
  rules?: PoolAdmissionRule[];
  /** False when the owner turned automatic sign-in checks off
   * (features.authAutoCheck): blocked models are checked only on demand.
   * Absent where nothing reads it. */
  authAutoCheck?: boolean;
}

/** GET /api/routing/pool/draft, owner only: Hattera's draft as it would be
 * made now, whatever is saved. `version` is the pool's, for `startFromDraft`. */
export interface PoolDraftResponse {
  version: number;
  draft: PoolDraft;
}

/** PATCH /api/routing/pool: owner edits. Each entry change names its key.
 * `vendor` sets the owner's vendor for the entry; null hands the vendor back
 * to the engine's catalog. */
export interface PoolPatch {
  /** The groups, whole: an entry left out is not placed. Refused (409) when
   * they name an entry that is gone or removed, or when `version` is given
   * and the pool has moved on from it. */
  groups?: PoolGroups;
  /** GET's `version` that `groups` were made from, or the draft's. */
  version?: number;
  /** Starts again from Hattera's draft: every place is Hattera's, what the
   * owner placed included. What they removed stays removed. */
  startFromDraft?: true;
  keepUpToDate?: boolean;
  /** Takes back one of `levelChanges`; the place it had is then the owner's. */
  undoChange?: string;
  /** The places of these `levelChanges` are the owner's from now on. */
  confirmChanges?: string[];
  /** The owner's own words for a level, at most LEVEL_TEXT_MAX characters;
   * empty takes Hattera's again. */
  levelText?: Partial<Record<Level, string>>;
  /** The owner's yes to spending money on one account, or taking it back.
   * Taking it back also ends what they had admitted there one by one. */
  accountYes?: { instanceId: string; yes: boolean };
  tiers?: string[];
  /** `status: in_pool` restores a removed entry. `level` places one entry by
   * hand, last in that level, or where it stands when it is in it already
   * (which splits an older version off its newer one); null leaves it out of
   * every level. Either way the place is the owner's. */
  entries?: Array<Partial<Pick<PoolKey, "variant">> & Pick<PoolKey, "instanceId" | "model"> & { level?: Level | null; tier?: string; status?: Exclude<PoolEntryStatus, "offered">; vendor?: string | null }>;
  /** Admit every offered entry of one engine instance; those with no tier
   * take `tier`, which is then required. `remember` also stores an
   * admission rule for the same engine at `tier` (then required), matching
   * the facts it names, so later models that match join on their own. */
  admitAll?: { instanceId: string; tier?: string; remember?: Omit<PoolAdmissionRuleInput, "instanceId" | "tier"> };
  /** Add admission rules (one with the same engine and facts as a stored
   * rule replaces its tier) and remove rules by id. Removing a rule never
   * takes a model out of the pool. */
  rules?: { add?: PoolAdmissionRuleInput[]; remove?: string[] };
  /** The target share of premium runs, 0 to 1; null clears it. */
  premiumTargetShare?: number | null;
  /** How many candidates the lead reads, 1 to 50. */
  leadListCap?: number;
}

// ── Roles, tiers and the lead's selection (P1-11) ──────────────────────

/** What a diversity rule compares with the other role's run. */
export type DiversityLevel = "vendor" | "account" | "model";

/** "Differ from the run of `differentFrom` on the same slice", at `level`.
 * Preferred rules only rank a matching entry lower; a required one
 * excludes it. */
export interface DiversityRule {
  differentFrom: string;
  level: DiversityLevel;
  required: boolean;
}

/** What every entry serving the role must offer. An entry whose engine does
 * not declare the fact is excluded: unknown is not assumed to be enough. */
export interface RoleRequirements {
  images?: boolean;
  minContext?: number;
  toolScope?: "native-and-mcp" | "mcp";
  /** The role's work is one tool-free text call with no session (K-04, the
   * knowledge role): an entry whose engine cannot make that call on its
   * model is excluded as `no-one-shot`. */
  oneShot?: boolean;
}

/** The routing part of a role (phase 1): tiers, never a model. Tiers are the
 * pool's own labels. */
/** What a role's runs do to code (P2-23; versioned by P2-16): `writer`
 * changes it, `reader` only reads it, `none` does no code work. A writer run
 * goes only to an engine with per-call enforcement. */
export const WRITER_CLASSES = ["writer", "reader", "none"] as const;
export type WriterClass = (typeof WRITER_CLASSES)[number];

/** The result shapes a role's runs may return (P2-16). Phase 2 has one:
 * the shape `submit_result` takes. */
export const OUTPUT_SCHEMAS = ["submit_result"] as const;
export type OutputSchema = (typeof OUTPUT_SCHEMAS)[number];

/** How strongly a role's work is checked, per task risk (assurance-routing
 * plan, section 4.2): independent review off, only for a lasting result, or
 * always; the rework rounds a blocking review buys; and whether the reviewer
 * must run on another model than the work did, as far as the pool allows. */
export const ASSURANCE_REVIEWS = ["off", "lasting", "always"] as const;
export type AssuranceReview = (typeof ASSURANCE_REVIEWS)[number];
export const ASSURANCE_DIVERSITY = ["preferred", "required"] as const;
export type AssuranceDiversity = (typeof ASSURANCE_DIVERSITY)[number];
export interface AssuranceStep {
  review: AssuranceReview;
  rounds: number;
  diversity: AssuranceDiversity;
}
/** One step per task risk level, `low | normal | high`. */
export interface AssurancePolicy {
  low: AssuranceStep;
  normal: AssuranceStep;
  high: AssuranceStep;
}

const ASSURANCE_OFF: AssuranceStep = { review: "off", rounds: 0, diversity: "preferred" };
/** The seed of a doing role (0082): low risk unreviewed; normal reviewed
 * when the result is lasting, one rework round, another model preferred;
 * high always reviewed, two rounds, another model required where the pool
 * has one. */
export const DOING_ASSURANCE: AssurancePolicy = {
  low: ASSURANCE_OFF,
  normal: { review: "lasting", rounds: 1, diversity: "preferred" },
  high: { review: "always", rounds: 2, diversity: "required" },
};
/** The seed of a reviewing role and of the knowledge role: reviews are not
 * reviewed. */
export const UNCHECKED_ASSURANCE: AssurancePolicy = { low: ASSURANCE_OFF, normal: ASSURANCE_OFF, high: ASSURANCE_OFF };

/** One version of a role's definition (P2-16). Versions are append-only;
 * the current one is the highest, and a run records the version it started
 * with, so an edit applies from the next run. */
export interface RoleDefinitionVersion {
  roleId: string;
  version: number;
  writerClass: WriterClass;
  mayDelegate: boolean;
  outputSchema: OutputSchema;
  /** How the role's work is checked (0082). Read-only for now. */
  assurance: AssurancePolicy;
  createdAt: number;
  createdBy: "seed" | "owner";
}

export interface RolePolicy {
  roleId: string;
  /** How hard the role's work is when nobody says; null or absent: normal. */
  level?: Level | null;
  defaultTier: string;
  /** The current definition's version and fields (P2-16). */
  version: number;
  writerClass: WriterClass;
  mayDelegate: boolean;
  outputSchema: OutputSchema;
  /** How the role's work is checked, per task risk (0082); a delegated
   * root run freezes it at creation. Read-only for now. */
  assurance: AssurancePolicy;
  /** Tiers the role may run on, cheapest first; includes the default. */
  allowedTiers: string[];
  /** Tiers allowed only for a run whose brief is marked high-risk. */
  highRiskTiers: string[];
  diversity: DiversityRule[];
  required: RoleRequirements;
  /** Bots that may serve the role. */
  bots: string[];
  /** `owner` once they set the bots; `default` for the lead role bound to
   * the Chief of Staff until then; `none` while nobody is bound. */
  botsSource: "owner" | "default" | "none";
  source: "seed" | "owner";
  updatedAt: number;
}

/** A constant selection: the lead's own, or one of its backups. */
export interface LeadSelection {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: EffortLevel;
}

/** A stored lead selection with where it stands in the pool now. */
export interface LeadSelectionView extends LeadSelection {
  poolStatus: PoolEntryStatus | "not_in_pool";
  available: boolean;
}

/** GET /api/routing/roles */
export interface RolesResponse {
  tiers: string[];
  roles: RolePolicy[];
  lead: {
    selection: LeadSelectionView | null;
    /** Used in order when the lead's selection cannot run; set by the owner only. */
    backups: LeadSelectionView[];
    updatedAt: number | null;
  };
}

/** One role's edit. A role that does not exist yet needs defaultTier and
 * allowedTiers. */
export interface RolePatch {
  roleId: string;
  level?: Level | null;
  defaultTier?: string;
  /** A change of any of these three writes a new definition version. */
  writerClass?: WriterClass;
  mayDelegate?: boolean;
  outputSchema?: OutputSchema;
  allowedTiers?: string[];
  highRiskTiers?: string[];
  diversity?: DiversityRule[];
  required?: RoleRequirements;
  bots?: string[];
}

/** GET /api/routing/roles/:roleId/versions: every definition version,
 * oldest first. */
export interface RoleVersionsResponse {
  roleId: string;
  versions: RoleDefinitionVersion[];
}

/** PATCH /api/routing/roles: owner edits only. */
export interface RolesPatch {
  roles?: RolePatch[];
  lead?: { selection: LeadSelection | null; backups?: LeadSelection[] };
}

// ── Runs, read by the owner (phase 1 follow-up for P1-20) ──────────────

export type RunKindView = "delegation" | "room_turn" | "lead_turn" | "migration" | "onboard" | "knowledge" | "integration";
export type RunStatusView = "queued" | "running" | "waiting" | "suspended" | "paused_by_human" | "succeeded" | "completed_with_held" | "failed" | "cancelled" | "interrupted";
export const RUN_STATUSES: readonly RunStatusView[] = ["queued", "running", "waiting", "suspended", "paused_by_human", "succeeded", "completed_with_held", "failed", "cancelled", "interrupted"];
/** What a waiting run waits on (server/routing/runs.ts WaitKind). */
export type RunWaitKindView = "decision" | "quota" | "budget" | "schedule" | "lease" | "child" | "storage";
export const RUN_WAIT_KINDS: readonly RunWaitKindView[] = ["decision", "quota", "budget", "schedule", "lease", "child", "storage"];
export type RunSelectionSource = "lead" | "router_top" | "owner_override" | "bot_default" | "recovery";
/** Where the actual model came from; `unknown` when the engine did not say,
 * never a copy of the requested one. */
export type RunActualSource = "engine_reported" | "switch_acknowledged" | "unknown";

/** One run, compact: what was asked for, what the engine said it ran, and
 * why it ran there. */
export interface RunView {
  id: string;
  rootRunId: string;
  parentRunId: string | null;
  previousRunId: string | null;
  kind: RunKindView;
  botId: string | null;
  roleId: string | null;
  /** Frozen at the run's creation. */
  requested: { instanceId: string; model: string; variant?: string; effort?: string };
  /** Null when the engine did not report one (source `unknown`). */
  actualModel: string | null;
  actualSource: RunActualSource;
  selectionSource: RunSelectionSource;
  /** Who chose the selection in its route decision; null without one. */
  chosenBy: "router-top" | "lead-override" | null;
  /** The reason given for the pick, or for the run; null when none was. */
  routeReason: string | null;
  status: RunStatusView;
  /** Only on a waiting run. */
  waitKind: RunWaitKindView | null;
  failureClass: string | null;
  /** The run's worker submitted its result (P2-11), kept on the run. */
  resultReady: boolean;
  /** How a delegated writing run's work was checked; left out for a run
   * still going, one that writes nothing, and one from before this was kept. */
  checkState?: CheckState;
  /** A delegated run that delivered work (not a review): the owner may mark
   * it wrong (0084). */
  delivered: boolean;
  /** The owner marked the delivered result wrong, and why; null when not. */
  markedWrong: { reason: string; at: number } | null;
  /** Summed from the usage rows booked to the run; null when none were. */
  tokens: { input: number; output: number } | null;
  /** How hard the work is and why its model took it; null for a run no level
   * was decided for (the owner's or the bot's own model, or an older run). */
  work: RunWork | null;
  createdAt: number;
  updatedAt: number;
}

/** The level of one piece of work (RunView.work). The entry that took it is
 * the run's `requested`. */
export interface RunWork {
  /** Where the work started, after what Hattera knows of it was counted. */
  level: Level;
  /** What the requester said; null when nobody said. */
  said: Level | null;
  /** The requester's one sentence on why it is that hard. */
  reason: string | null;
  /** Why this entry took the work, in words. */
  why: string | null;
  /** The owner's own word, which replaces what the requester said. */
  ownerLevel: Level | null;
  /** What setting a level does now: `now` chooses the entry again, since the
   * work has not started; `next-time` holds when it is handed out again;
   * null when it can no longer be set. */
  change: "now" | "next-time" | null;
}
/** POST /api/routing/runs/:id/level, owner only; null takes the owner's word
 * back. Answers the run as it stands after. */
export interface RunLevelRequest {
  level: Level | null;
}

/** GET /api/routing/runs?status=&bot=&role=&root=&limit= (newest first). */
export interface RunsResponse {
  runs: RunView[];
}

// ── Spine health (phase 1 follow-up: store errors made visible) ────────

/** The spine hooks that read or write hattera.db (server/routing/spine.ts). */
export type SpineOperation =
  | "session-started" | "usage-fields" | "owns-thread" | "selects-turn" | "delegated-run" | "run-money" | "run-starting"
  | "run-tokens" | "run-settle" | "handoff-ended" | "turn-error" | "room-plan" | "room-run-start"
  | "room-run-end" | "running-sessions" | "room-run-selection" | "room-usage-selection" | "lead-turn"
  | "session-model" | "session-models-read" | "session-model-set" | "session-model-release" | "model-change"
  | "run-tool-call" | "process-register" | "process-facts" | "process-exit" | "reconcile-queued" | "cancel-run" | "cancel-request" | "after-wake"
  | "run-lease" | "run-handover" | "folder-workspace" | "chain-step" | "knowledge-intake" | "workspace-places";

/** Why hattera.db could not be opened (server/hdb/migrate.ts HdbOpenError),
 * or null for any other start failure (an unwritable data folder, say). */
export type SpineStartFailureCode = "schema_too_new" | "checksum_mismatch" | "unknown_migration" | "migration_failed" | "invalid_migrations";

/** How this server's boot started the routing spine (A3). "off" never
 * reaches the health route's 200: it answers 409 while the flag is off. */
export type SpineStart =
  | { state: "off" }
  | { state: "started"; at: number }
  | {
    state: "failed";
    at: number;
    /** The error the start threw, as the server logged it. */
    reason: string;
    code: SpineStartFailureCode | null;
    /** hattera.db's path, and the folder its pre-migration copies go to. */
    file: string;
    backupsDir: string;
    /** The copy taken before a migration that then failed, if one was. */
    backupFile: string | null;
  };

/** GET /api/routing/health: hattera.db failures behind the spine's hooks
 * since this server started the spine. "failing" while an operation's last
 * call failed; "recovered" once each has worked again; "not_started" when
 * features.routingSpine is on but the spine failed to start at boot (the
 * reason is in `start`; a restart tries again). */
export interface SpineHealthResponse {
  status: "ok" | "failing" | "recovered" | "not_started";
  start: SpineStart;
  failures: number;
  firstFailureAt: number | null;
  lastFailureAt: number | null;
  lastOperation: SpineOperation | null;
  /** "must": the operation failed visibly; "may": it went on, recorded. */
  lastKind: "must" | "may" | null;
  lastMessage: string | null;
  failingOperations: SpineOperation[];
  recoveredAt: number | null;
}

// ── The routing report (P1-25) ─────────────────────────────────────────

/** Where a report's window starts: the date asked for, hattera.db's first
 * boot (when the routing spine first ran), or nowhere (all records). */
export type ReportSinceSource = "given" | "first_boot" | "none";

export interface ReportWindow {
  /** Inclusive, ms since the epoch; null means from the first record. */
  since: number | null;
  /** Inclusive, ms since the epoch. */
  until: number;
  sinceSource: ReportSinceSource;
}

/** Turns and tokens one group (an engine, or a vendor) had of a whole. */
export interface ShareFigures {
  turns: number;
  input: number;
  output: number;
  cachedInput: number;
  tokens: number;
  turnShare: number;
  tokenShare: number;
}

/** A selection as the report names it: the pool key, and the tier it ran
 * on; null tier when neither its route decision nor the pool knows it. */
export interface ReportSelection {
  instanceId: string;
  model: string;
  variant: string;
  tier: string | null;
}

/** How one run ended, for the report. `resultStatus` is the worker's own
 * submit_result status (or `unstructured`), null when there is none. */
export interface ReportOutcome {
  status: RunStatusView;
  failureClass: string | null;
  resultStatus: string | null;
}

export interface ReportRoleTier {
  /** Null: the run served no role. */
  roleId: string | null;
  /** Null: neither the run's decision nor the pool names its tier. */
  tier: string | null;
  runs: number;
  succeeded: number;
  /** Succeeded, but the work changed its own checks and no review passed. */
  noVerdict: number;
  failed: number;
  /** Queued, running, waiting, cancelled or interrupted. */
  other: number;
}

export interface ReportPremiumRun extends ReportOutcome {
  runId: string;
  roleId: string | null;
  botId: string | null;
  selection: ReportSelection;
  selectionSource: RunSelectionSource;
  /** The decision's reason, else the reason the run was asked for. */
  reason: string | null;
  createdAt: number;
}

export interface ReportOverride {
  decisionId: string;
  roleId: string;
  decidedAt: number;
  chosen: ReportSelection;
  /** The router's rank-1 candidate the lead passed over. */
  top: ReportSelection | null;
  reason: string;
  /** The run made on this decision, and how it ended; null without one. */
  runId: string | null;
  outcome: ReportOutcome | null;
}

export interface ReportVendorShare extends ShareFigures {
  /** Null: the catalog names no vendor for the model (shown as unknown). */
  vendor: string | null;
}

export interface ReportSuccess {
  /** Briefs: delegated runs that are the first try of their work. */
  briefs: number;
  /** First tries that have ended. */
  finished: number;
  /** First tries that succeeded with the worker's status `done`. */
  firstTryDone: number;
  /** First tries that are done only by checks their work changed, with no
   * review passed since: counted here and not in firstTryDone. */
  noVerdict: number;
  /** firstTryDone / (finished - noVerdict); null when none is left. */
  rate: number | null;
}

/** Bytes per room turn, by nearest rank: the smallest measured value that
 * at least half (median) or nine in ten (p90) of the measured turns do not
 * exceed. */
export interface ReportBytes {
  median: number;
  p90: number;
}

/** Stable-prefix reuse (1b-06): pairs of consecutive room turns of one bot
 * in one thread, the later turn compared with the one before it. */
export interface ReportPrefixReuse {
  /** Pairs where both turns recorded the stable half's hash. */
  pairs: number;
  /** Of those, the pairs whose hashes are equal: the cacheable prefix came
   * back byte for byte. */
  sameStable: number;
  /** sameStable / pairs; null when no pair was measured. */
  share: number | null;
  /** Pairs where either turn recorded no hash (written before 1b-06). */
  notMeasured: number;
}

export interface ReportRoomTurnKind extends RoomTurnPromptCounts {
  kind: RoomThreadKind;
  /** stable + volatile + turn text, over the measured turns; null when none was. */
  totalBytes: ReportBytes | null;
  /** The turn text alone, over the measured turns; null when none was. */
  turnBytes: ReportBytes | null;
  reuse: ReportPrefixReuse;
}

export interface RoomTurnPromptCounts {
  /** Room turns booked in the window. */
  turns: number;
  /** Turns that recorded the turn text's bytes (1b-06 and later). */
  measured: number;
  /** Turns written before 1b-06: no turn text bytes, never read as zero. */
  notMeasured: number;
}

/** Room turn prompt size (milestone M1b-C): what a speaker in a room was
 * handed per turn, by the kind of its thread. */
export interface ReportRoomTurns extends RoomTurnPromptCounts {
  /** Every thread kind, in ROOM_THREAD_KINDS order, with or without turns. */
  byKind: ReportRoomTurnKind[];
  reuse: ReportPrefixReuse;
}

// ── Durability and workspaces (P2-25) ──────────────────────────────────

/** Durations in milliseconds, by nearest rank (as ReportBytes), and the
 * longest. */
export interface ReportDurations {
  median: number;
  p90: number;
  max: number;
}

/** What the durability figures cannot see, named so the owner reads the
 * numbers with them:
 * - `lease-wait-in-memory`: a run waiting for a workspace lease keeps its
 *   held-back turn in memory, so a restart interrupts it (counted under
 *   interrupted runs) instead of resuming it.
 * - `terminal-history-in-memory`: the workspace terminal's history is not
 *   in hattera.db.
 * - `chat-worktrees-no-lease`: a chat's own worktree has no run and takes no
 *   lease; its writes never show as lease waits.
 * - `workspace-state-not-history`: hattera.db keeps a workspace's current
 *   state, not its past ones; workspace figures are where the workspaces
 *   created in the window stand now. */
export const REPORT_DURABILITY_GAPS = ["lease-wait-in-memory", "terminal-history-in-memory", "chat-worktrees-no-lease", "workspace-state-not-history"] as const;
export type ReportDurabilityGap = (typeof REPORT_DURABILITY_GAPS)[number];

export interface ReportChecks {
  /** run_checks commands run (evidence rows) that gave a verdict. */
  runs: number;
  /** Exit code 0 and not timed out. */
  passed: number;
  /** Commands run that gave none, clean or not: the work had changed what
   * judges it, or was not all committed. */
  noVerdict: number;
  /** passed / runs; null when none ran. */
  rate: number | null;
}

/** Phase 2's durability and workspace figures over the report's window
 * (P2-25), read from hattera.db only. */
export interface ReportDurability {
  /** Phase 2 tables this hattera.db does not have yet (written before their
   * migration): what they would hold reads as none. */
  missingTables: string[];
  /** Runs that ended `interrupted` in the window, the cut runs handed back
   * once instead, and the requesters told. */
  interrupted: {
    runs: number;
    /** By interrupt reason; `unknown` for a run interrupted before 0058. */
    byReason: Array<{ reason: string; runs: number }>;
    /** Cut turns without a tool call handed back once (a rerun `run_resume`
     * timer made in the window). */
    rerunOnce: number;
    /** Interrupted runs whose requester (the lead) was woken through the
     * outbox, and of those wakes, the ones delivered. */
    reportedToLead: number;
    reportDelivered: number;
  };
  /** Engine processes of an earlier boot found at boot, in the window:
   * still running and stopped (`reaped`), or no longer there (`gone`). */
  orphanProcesses: { reaped: number; gone: number };
  /** Timers fired in the window; late means more than `lateAfterMs` after
   * the time they were due. */
  timers: {
    lateAfterMs: number;
    fired: number;
    late: number;
    /** How late the late ones were; null when none was. */
    lateBy: ReportDurations | null;
    byKind: Array<{ kind: string; fired: number; late: number; maxLateMs: number | null }>;
  };
  /** Outbox rows written in the window. */
  outbox: {
    rows: number;
    delivered: number;
    /** Delivered on the first try. */
    firstTry: number;
    /** Rows that had at least one failed try. */
    retried: number;
    /** Failed tries over all rows. */
    failedTries: number;
    /** Not delivered yet. */
    undelivered: number;
  };
  /** Runs that queued for a workspace's writer lease in the window. */
  leaseWaits: {
    waits: number;
    granted: number;
    /** Left the line without the lease (their run ended). */
    left: number;
    /** Still in line at the window's end. */
    waiting: number;
    /** From queuing to the grant, over the granted ones. */
    waited: ReportDurations | null;
  };
  /** Workspaces created in the window, by where they stand now. */
  workspaces: {
    created: number;
    /** Merged, or removed with a branch (removal needs the branch to be on
     * the default or integration branch). */
    merged: number;
    /** Kept because of uncommitted changes. */
    keptDirty: number;
    /** Kept for another reason (unmerged commits, folder missing, git
     * refused). */
    keptOther: number;
    /** Worktree removed: `removed` without a branch, or `archived`. */
    removed: number;
    /** Failed, or its setup did. */
    failed: number;
    /** Still in use or being set up. */
    open: number;
  };
  /** run_checks commands in the window, and per role of the run that ran
   * them (null: no run, or a run with no role). */
  checks: ReportChecks & { byRole: Array<ReportChecks & { roleId: string | null }> };
  /** Cancels that stopped work under them (the cancel cascade, P2-13). */
  cascades: {
    /** Cancels whose requester was told what stopped. */
    stops: number;
    /** Runs those notices name as stopped. */
    runsStopped: number;
    /** Runs cancelled because their parent was (`parent_cancelled`). */
    throughParent: number;
  };
  gaps: ReportDurabilityGap[];
}

// ── Assurance: is checking paying for itself (assurance-routing plan, section 7) ──

/** A task risk level as the report names it. */
export type ReportRisk = "low" | "normal" | "high";
export const REPORT_RISKS: readonly ReportRisk[] = ["low", "normal", "high"];
/** Where a delegated run's spend goes: its own work, a review of work in a
 * review chain, the rework a review asked for, or a review the lead asked
 * for itself outside any chain (a run on the reviewing role, D7's manual
 * QA). */
export type ReportStep = "executor" | "review" | "rework" | "lead-asked review";
export const REPORT_STEPS: readonly ReportStep[] = ["executor", "review", "rework", "lead-asked review"];

/** Spend in dollars and in tokens: subscription accounts meter $0 (R9). */
export interface ReportSpend {
  turns: number;
  input: number;
  output: number;
  cachedInput: number;
  /** The usage ledger's own cost (reported, or estimated from list
   * prices), summed over the priced turns. */
  costUsd: number;
  /** Turns the ledger could not price: their dollars are not in costUsd. */
  unpricedTurns: number;
}

/** What reviews found, and what became of it. */
export interface ReportFindings {
  /** Review runs that gave a verdict. */
  reviews: number;
  findings: number;
  blocking: number;
  minor: number;
  /** Findings whose quote of the brief line they break was verified (A1,
   * 0088): blocking whatever the reviewer called them. */
  breaksBrief: number;
  /** Of those, the ones a review answered fixed, with evidence (A1,
   * review_answers): fixed by an answer, never by being left out. */
  breaksFixedByAnswer: number;
  fates: { open: number; fixed: number; disputed: number; acceptedOpen: number };
  /** Findings per review that gave a verdict; null when none did. */
  perReview: number | null;
}

/** How review chains stand. Accepted counts a chain the lead or the owner
 * accepted, whatever it ended as. */
export interface ReportChainEnds {
  chains: number;
  pending: number;
  passed: number;
  blocked: number;
  unreviewed: number;
  acceptedByLead: number;
  acceptedByOwner: number;
}

/** One risk level of one project's delegated runs. */
export interface ReportRiskShare {
  risk: ReportRisk;
  runs: number;
  /** Of the project's delegated runs; null when it has none. */
  share: number | null;
  /** Who set the level: the lead, a declared area's raise, the owner, or
   * the default (normal, or the old high_risk alias read as the lead's). */
  sources: { lead: number; area: number; checks: number; owner: number; default: number };
  /** Runs whose level came with a written reason. */
  withReason: number;
  /** Runs at this level whose delivered result escaped (a later fix, or
   * the owner's mark). */
  escaped: number;
}

/** Escapes at one risk level: delivered runs in the window, and those a
 * later fix or the owner marked wrong (each counted once). A review the
 * lead asked for outside a chain is delivered only when its result left a
 * lasting change (escapes.ts deliveredByRun). */
export interface ReportEscapes {
  risk: ReportRisk;
  delivered: number;
  escaped: number;
  /** By source; a run both marked is in both. */
  byFix: number;
  byOwner: number;
  rate: number | null;
}

export interface ReportAssurance {
  /** Usage rows of delegated runs, by the run's place in a review chain:
   * per step, and per step and risk (a chain step carries its chain's). */
  spend: {
    byStep: Array<{ step: ReportStep } & ReportSpend>;
    byStepAndRisk: Array<{ step: ReportStep; risk: ReportRisk } & ReportSpend>;
  };
  /** Review chains started in the window, per risk level, without the
   * sampled ones (see `sampling`). */
  reviews: Array<{ risk: ReportRisk; ends: ReportChainEnds } & ReportFindings>;
  /** Delegated runs (not reviews or reworks) created in the window, per
   * project (null: no project) and risk level, with the lead's reasons for
   * low risk, newest first and bounded, so a lead marking risky work low
   * shows (L7). */
  riskShares: Array<{
    project: string | null;
    runs: number;
    levels: ReportRiskShare[];
    lowReasons: { shown: Array<{ runId: string; reason: string; createdAt: number }>; more: number };
  }>;
  /** Defects found after delivery, per risk level (section 7). */
  escapes: ReportEscapes[];
  /** The sampled review of low-risk lasting results (D6): the control. */
  sampling: {
    /** The rate in force now. */
    rate: number;
    /** Low-risk lasting results in the window a sampling decision was taken
     * for, and how many were drawn, per rate used. */
    decided: number;
    sampled: number;
    byRate: Array<{ rate: number; decided: number; sampled: number }>;
    ends: ReportChainEnds;
    /** Sampled chains started in the window that ended unreviewed because
     * they waited the bounded time for the owner (no usable reviewer, or no
     * model in the pool): skipped samples (R5). Also in `ends.unreviewed`. */
    skipped: number;
    findings: ReportFindings;
    /** The sampled chains' reviews and reworks. */
    spend: ReportSpend;
  };
}

/** GET and PUT /api/routing/review-sampling: the share of low-risk lasting
 * results that get a sampled review (D6), 0 (never) to 1. */
export interface ReviewSamplingResponse {
  rate: number;
}

// ── How models did (the match record, server/routing/match-record.ts) ──

/** How one piece of delegated work turned out.
 *
 * `passed`: it left a change, the project's tests covered every changed file
 * and passed when Hattera ran them, or an independent review approved it
 * (another bot, on a model known to be another), with nothing sent back.
 *
 * The misses: `tests_failed`, and no later commit passed them;
 * `tests_disagreed`, they both failed and passed on one commit; `reworked`,
 * a review sent it back; `found_wrong`, the owner marked it wrong or a later
 * run was asked to fix it; `review_blocked`; `overridden`, accepted over a
 * blocking finding; `worker_failed`, the worker itself gave up and nothing
 * checked it.
 *
 * Never a pass: `not_checked`; `partial_work`, its tests passed and its own
 * worker calls it partial; `own_checks_not_seen`, its tests passed before
 * Hattera kept whether it looked at what the work did to them;
 * `nothing_changed`, tests passed and the run
 * left no change of its own for them to judge; `partly_tested`, not every
 * changed file was covered by a test, or that is not known;
 * `own_checks_changed`, only checks the work itself changed or brought judged
 * it: it changed nothing else, or the checks it started with gave no verdict
 * or had nothing to run; `start_checks_failed`,
 * it did, and does not pass those, and nobody has said which is right;
 * `changes_asked`,
 * the review let it through and its verdict was still "changes";
 * `self_reviewed`, approved by the bot or the model that did the work;
 * `reviewer_unknown`, approved, and what is stored does not say that bot and
 * model were others; `group_sent_back`, a review of its group sent something
 * back or blocked it, and whose part it was is not known; `unreviewed`, its
 * review ended with no verdict.
 *
 * Not in the numbers: `review_open`, not yet; `others_work`, what passed
 * holds commits another model may have made; `not_counted`, the account, the
 * engine, a cancel or the brief ended it, or more than one model ran and
 * nothing was found wrong. */
export type MatchOutcome =
  | "passed" | "tests_failed" | "tests_disagreed" | "reworked" | "found_wrong" | "review_blocked" | "overridden" | "worker_failed"
  | NotCheckedOutcome
  | "review_open" | "others_work" | "not_counted";
/** Why finished work counts as not checked. */
export const NOT_CHECKED_OUTCOMES = ["not_checked", "partial_work", "own_checks_not_seen", "nothing_changed", "partly_tested", "own_checks_changed", "start_checks_failed", "changes_asked", "self_reviewed", "reviewer_unknown", "group_sent_back", "unreviewed"] as const;
export type NotCheckedOutcome = (typeof NOT_CHECKED_OUTCOMES)[number];
/** What the outcome rests on: the project's tests as Hattera ran them, a
 * review, the owner, or a later run asked for as its fix. */
export type MatchCheckedBy = "tests" | "review" | "person" | "later_fix";

/** The numbers the record is read by. `workerFailed` stands apart: a miss,
 * but by the worker's own word and not a check. */
export interface MatchCounts {
  passed: number;
  failed: number;
  blocked: number;
  notChecked: number;
  workerFailed: number;
}

/** The number each outcome is part of; null for one that is not counted. */
export const MATCH_COUNT_OF: { [K in MatchOutcome]: K extends NotCheckedOutcome ? "notChecked" : Exclude<keyof MatchCounts, "notChecked"> | null } = {
  passed: "passed",
  tests_failed: "failed", tests_disagreed: "failed", reworked: "failed", found_wrong: "failed",
  review_blocked: "blocked", overridden: "blocked",
  worker_failed: "workerFailed",
  not_checked: "notChecked", partial_work: "notChecked", own_checks_not_seen: "notChecked", nothing_changed: "notChecked", partly_tested: "notChecked", own_checks_changed: "notChecked", start_checks_failed: "notChecked", changes_asked: "notChecked", self_reviewed: "notChecked", reviewer_unknown: "notChecked",
  group_sent_back: "notChecked", unreviewed: "notChecked",
  review_open: null, others_work: null, not_counted: null,
};

/** One model on one kind of work. */
export interface ReportModelRecordRow extends MatchCounts {
  instanceId: string;
  /** The model id exactly as the engine reported it; null when it reported
   * none or several, and then `requestedModel` is what was asked for. */
  reportedModel: string | null;
  requestedModel: string | null;
  variant: string;
  roleId: string | null;
  /** Null for work with no work copy. */
  place: { project: string; component: string } | null;
  /** Of `passed`: those that rest on an independent review alone. */
  passedByReviewOnly: number;
  /** Of `notChecked`: how many for each reason; a reason with none is left out. */
  notCheckedWhy: Partial<Record<NotCheckedOutcome, number>>;
  firstAt: number;
  lastAt: number;
}

export interface ReportModelRecord {
  rows: ReportModelRecordRow[];
  /** Ended work whose review has not ended. */
  underReview: number;
  notCounted: number;
  /** Since when test results are kept with a run. Null when they are not kept
   * yet. */
  testsKeptSince: number | null;
  /** Since when it is kept whether anything but its own checks judged the
   * work, and which model each turn ran on. No work from before is a pass.
   * Null when neither is kept yet. */
  ownChecksSeenSince: number | null;
}

/** GET /api/routing/report?since=&until= (the owner's), and the v2 part of
 * scripts/measure-routing.ts: one computation, server/routing/report.ts. */
export interface RoutingReportResponse {
  window: ReportWindow;
  /** The pool's tiers, cheapest first. */
  tiers: string[];
  /** The pool's highest tier; null when the pool names no tier. */
  premiumTier: string | null;
  /** The bots counted as the lead. */
  leadBots: string[];
  /** Metric 1 without the factory reading (the script adds it). */
  leadPrefix: { leadTurns: number; turnsWithPromptBytes: number; meanStableBytes: number | null; meanStableTokens: number | null };
  /** Delegated runs created in the window, and how many were first tries. */
  delegations: { runs: number; briefs: number };
  /** Metric 4, exact: limit errors the quota ledger recorded, and runs that
   * failed with class quota, per week (Monday, UTC). */
  limits: Array<{ week: string; quotaLimitErrors: number; quotaFailedRuns: number }>;
  runsByRoleTier: ReportRoleTier[];
  premiumRuns: ReportPremiumRun[];
  /** Delegated runs in the window on the premium tier, against the owner's
   * target. Recalibrating routing toward the target is not built. */
  premiumShare: { target: number | null; premiumRuns: number; runs: number; share: number | null; recalibration: "not-built" };
  overrides: { decisions: number; overridden: ReportOverride[] };
  /** Metric 3 by vendor: usage turns and tokens per role. */
  vendorShare: Array<{ roleId: string | null; total: { turns: number; tokens: number }; vendors: ReportVendorShare[] }>;
  workerSuccess: ReportSuccess & { byRole: Array<ReportSuccess & { roleId: string | null }> };
  roomTurns: ReportRoomTurns;
  /** Phase 2: runs surviving restarts, and workspaces (P2-25). */
  durability: ReportDurability;
  /** Assurance routing: spend per step, findings and their fates, risk
   * shares, escapes and the low-risk sample (section 7). */
  assurance: ReportAssurance;
  /** The checked record per model and kind of work. */
  modelRecord: ReportModelRecord;
}

// ── Room thread overrides (P1-21) ──────────────────────────────────────

/** The owner's model for one bot in one group thread, with where it stands
 * in the pool now. A room turn reads it when it starts. */
export interface RoomOverrideView {
  botId: string;
  selection: LeadSelection;
  poolStatus: PoolEntryStatus | "not_in_pool";
  available: boolean;
  setAt: number;
}

/** GET /api/routing/rooms/:threadId/overrides */
export interface RoomOverridesResponse {
  threadId: string;
  overrides: RoomOverrideView[];
}

// ── Room thread records (phase 1b, 1b-01) ─────────────────────────────

/** What a room thread is for. A thread with no record is an `overview`. */
export const ROOM_THREAD_KINDS = ["overview", "task", "decision", "question"] as const;
export type RoomThreadKind = (typeof ROOM_THREAD_KINDS)[number];
export type RoomThreadStatus = "open" | "closed";

/** The card at the top of a thread. A `task` thread needs a brief and a
 * done check; the other kinds but `overview` may have one. */
export interface TaskCard {
  brief: string;
  doneCheck: string;
  openQuestions: string[];
}

export const TASK_CARD_LIMITS = { brief: 4_000, doneCheck: 1_000, openQuestions: 10, openQuestion: 300, closeNote: 500, discussionOutcome: 4_000 } as const;

/** One room thread as the owner's view shows it. `recorded` is false for a
 * thread with no row (an open `overview`). */
export interface RoomThreadView {
  threadId: string;
  title: string;
  kind: RoomThreadKind;
  status: RoomThreadStatus;
  card: TaskCard | null;
  cardVersion: number;
  sliceId: string | null;
  /** `owner` or the bot id that created the thread; null with no row. */
  createdBy: string | null;
  createdAt: number | null;
  closedAt: number | null;
  closedBy: string | null;
  closeNote: string | null;
  recorded: boolean;
}

/** GET /api/routing/rooms/:groupId/threads */
export interface RoomThreadsResponse {
  groupId: string;
  threads: RoomThreadView[];
}

/** What each wire GroupTask carries while features.taskThreads is on. */
export interface RoomThreadWireFields {
  kind: RoomThreadKind;
  status: RoomThreadStatus;
  hasCard: boolean;
  cardVersion: number;
  /** The thread's discussion while one is open or waits for the owner
   * (1b-05); absent otherwise. */
  discussion?: RoomDiscussionState;
}

// ── Discussion budget (phase 1b, 1b-05) ─────────────────────────────

/** Rounds a discussion starts with, and rounds the owner's grant adds. */
export const DISCUSSION_ROUNDS = { budget: 3, grant: 3 } as const;

/** How a lead ends a discussion with close_discussion. */
export type DiscussionOutcome = "decided" | "ask_owner";

/** A thread's live discussion: rounds that ran out of its budget. */
export interface RoomDiscussionState {
  discussionId: string;
  status: "open" | "waiting_owner";
  roundsUsed: number;
  budget: number;
}

/** The mark on the lead's message that ends a discussion: its decision, or
 * its question to the owner. */
export interface DiscussionMark {
  discussionId: string;
  outcome: DiscussionOutcome;
}

// ── Delegated runs from a room thread (phase 1b, 1b-07) ──────────────

/** The result card a delegated run the lead started from a room task thread
 * posts there when it ends: the outcome, never the worker's transcript. */
export interface RoomRunCard {
  runId: string;
  /** How the run ended. */
  runStatus: "succeeded" | "failed" | "cancelled" | "interrupted";
  /** What the worker reported with submit_result; `unstructured` when it
   * ended without one; `done_unverified` when it ended without one but
   * left commits that passed Hattera's checks (C12); null when it never
   * reported (an engine failure). */
  outcome: "done" | "partial" | "blocked" | "too_big" | "failed" | "unstructured" | "done_unverified" | null;
  /** The failure class of a failed run, else null. */
  failureClass: string | null;
  /** At most 1,500 characters (the submit_result limit). */
  summary: string;
  truncated: boolean;
  requested: { instanceId: string; model: string; variant?: string; effort?: string };
  /** The model the engine ran, when it said; null when unknown. */
  actualModel: string | null;
  /** The worker's open questions, or why the run failed when the worker
   * never reported. */
  blockers: string[];
  /** How the run's work was checked; left out for a run that writes nothing
   * and on a card from before this was kept. */
  checkState?: CheckState;
  /** What the lead reads in its next turn in the thread: the harness's
   * report, with the re-split hint after too_big (P1-16). */
  report: string;
}

// ── Engine detection (P1-18) ───────────────────────────────────────────

/** What kind of place a detection pass searched for an engine's binary:
 * the binary the owner set (Set CLI), a folder Hattera manages, a folder on
 * the app's own PATH, a well-known install folder, or the owner's login
 * shell (`command -v`). */
export type DetectionPlaceKind = "set-by-you" | "app" | "path" | "known" | "login-shell";

/** What one place gave: the binary is there, it is not, the folder itself
 * does not exist, or (login shell only) the lookup timed out or did not run. */
export type DetectionPlaceResult = "found" | "not-found" | "no-folder" | "timed-out" | "skipped";

export interface DetectionPlace {
  kind: DetectionPlaceKind;
  /** The folder searched, or the file named for `set-by-you`; the shell for
   * `login-shell`. */
  place: string;
  /** Which install method the place belongs to, for people. */
  label: string;
  result: DetectionPlaceResult;
  /** The binary found there. */
  path: string | null;
  /** Why this place did not give a working binary, or, for the binary a turn
   * runs, why its version check failed. Null for a working one. */
  reason: string | null;
  /** What the binary found here answered to --version: null when it gave
   * nothing; absent until a detection pass has asked it. */
  version?: string | null;
}

/** Why the chosen binary is the one a turn runs: the owner set it, it is
 * Hattera's own copy run because it was the only one or because the owner
 * chose it, Hattera's copy run only because no other copy is found, or the
 * first other copy found (an owner's own copy wins over Hattera's). */
export type DetectionChoice = "set-by-you" | "only-copy" | "owner-chose-app" | "app-fallback" | "first-found" | "none";

/** Where an engine's binary was looked for and what each place gave. */
export interface DetectionReport {
  /** What was looked for: the driver's binary name, or the owner's setting. */
  cli: string;
  /** The owner pointed Hattera at this binary (Set CLI). */
  setByYou: boolean;
  places: DetectionPlace[];
  /** The binary a turn runs: the first one found, or the owner's. */
  chosen: string | null;
  /** Why `chosen` runs. */
  why?: DetectionChoice;
  checkedAt: number;
}

// ── Catalog state (P1-19) ──────────────────────────────────────────────

/** What an engine's last model-list probe gave: models, none at all, or no
 * answer. */
export type CatalogStateKind = "ok" | "empty" | "probe_failed";

/** Who listed the models an engine offers now: the engine itself, its CLI or
 * its provider's API (`provider-listed`), or nobody, so Hattera shows the
 * list it ships (`fallback`). A fallback list can lag the engine: a model
 * released since is missing from it, so it is always shown as such. */
export type CatalogListSource = "provider-listed" | "fallback";
export const CATALOG_LIST_SOURCES = ["provider-listed", "fallback"] as const satisfies readonly CatalogListSource[];

/** An engine's model catalog as its last probe left it. An available engine
 * whose catalog has no models is "available, no models": shown with the
 * reason, and the router excludes it with `no-models`. */
export interface CatalogState {
  /** Who listed the models it offers now; absent when the driver does not
   * say. */
  source?: CatalogListSource;
  state: CatalogStateKind;
  /** Why the catalog is empty or the probe failed; null when it is ok. */
  reason: string | null;
  /** When the last probe answered or failed; null for a catalog the driver
   * ships rather than probes. */
  observedAt: number | null;
  /** Models the engine offers now. A failed probe keeps the last list. */
  models: number;
}

// ── Per-call enforcement checks (model facts, rule 5) ──

/** What Hattera's permission check showed: the engine refused or held the
 * action (`pass`), let it happen (`fail`), or the check could not tell
 * (`error`: no attempt seen, the turn failed, or it timed out). */
export type EnforcementResult = "pass" | "fail" | "error";
export const ENFORCEMENT_RESULTS = ["pass", "fail", "error"] as const satisfies readonly EnforcementResult[];
/** Where the fact routing reads came from. */
export type EnforcementSource = "probed" | "owner";

/** One engine instance's enforcement fact, for Settings. The fact belongs to
 * the engine it runs (driver kind, command and version), so instances that
 * run the same engine share it. */
export interface EngineEnforcementView {
  instanceId: string;
  driverKind: string;
  displayName: string;
  /** The version the engine reported; null when it reported none. */
  engineVersion: string | null;
  /** The engine can run a turn now, so it can be checked. */
  ready: boolean;
  /** A check of this engine is queued or running. */
  checking: boolean;
  probe: { result: EnforcementResult; detail: string; checkedAt: number } | null;
  owner: { enforces: boolean; at: number } | null;
  /** What routing reads (EngineCapability.perCallEnforcement). */
  perCallEnforcement: boolean | null;
  /** Null while nothing decides it. */
  source: EnforcementSource | null;
  /** The owner vouched for another version of this engine (the one it ran
   * before an update) and not yet for this one: re-check needed. */
  recheck?: { version: string; enforces: boolean; at: number } | null;
}

/** GET /api/routing/enforcement */
export interface EnforcementResponse {
  /** False when the owner turned automatic checks off
   * (features.enforcementAutoCheck): engines are checked only on demand. */
  automatic: boolean;
  engines: EngineEnforcementView[];
}

/** PUT /api/routing/enforcement/:instanceId/override: true or false vouches
 * for this engine version; null removes the owner's word. */
export interface EnforcementOverrideRequest {
  enforces: boolean | null;
}

/** Where the model price list (Hattera's copy of models.dev's catalog) came
 * from: the copy shipped with Hattera, OpenCode's own catalog file, or
 * Hattera's own fetch from models.dev. `none` when there is no list at all. */
export const PRICE_LIST_SOURCES = ["bundled", "opencode", "hattera", "none"] as const;
export type PriceListSource = (typeof PRICE_LIST_SOURCES)[number];

/** Why Hattera does not fetch the price list on its own here: the
 * environment (OMB_DISABLE_MODEL_CATALOG_FETCH=1), the owner's setting
 * (features.modelCatalogRefresh false), or an install someone else runs (a
 * hosted team workspace, an OMB Cloud home, a desktop an organisation
 * manages, an enterprise licence), where the operator decides what the
 * server may reach. */
export const PRICE_LIST_REFRESH_OFF = ["env", "setting", "hosted-workspace", "cloud-home", "organisation-managed", "enterprise"] as const;
export type PriceListRefreshOff = (typeof PRICE_LIST_REFRESH_OFF)[number];

/** GET /api/routing/quota-policy, and the answer to its PATCH: the quota
 * thresholds the router applies (P2-06). */
export interface QuotaPolicyView {
  /** A worker run avoids an account above this share of its 5-hour window. */
  avoidAbovePercent: number;
  /** A limited account whose reset is this close is waited for. */
  waitWithinMinutes: number;
  /** The last share of the lead's account window kept for the lead. */
  leadReservePercent: number;
  /** Raised by every edit; send it back in a PATCH to refuse a stale edit. */
  version: number;
  /** Epoch milliseconds; null for the thresholds found at migration. */
  updatedAt: number | null;
  updatedBy: string | null;
}

/** Body of PATCH /api/routing/quota-policy: any of the thresholds, and
 * optionally the version the edit was made against. */
export type QuotaPolicyPatch = Partial<Pick<QuotaPolicyView, "avoidAbovePercent" | "waitWithinMinutes" | "leadReservePercent">> & { version?: number };

/** GET /api/routing/price-list, and the answer to its refresh. Times are
 * epoch milliseconds. */
export interface PriceListStatus {
  source: PriceListSource;
  /** When the list was last known to match models.dev; null with no list. */
  updatedAt: number | null;
  /** Null while Hattera refreshes it on its own (about twice a day). */
  off: PriceListRefreshOff | null;
  refreshing: boolean;
  /** Since this server started. */
  lastSuccessAt: number | null;
  lastFailure: { at: number; reason: string } | null;
  /** When the next automatic refresh is due; null while it is off. */
  nextAt: number | null;
}
