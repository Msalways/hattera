// The router (P1-13): the one place that chooses a model for work, for every
// caller. Pure functions over the pool, engine capabilities, a role policy
// and quota headroom; no I/O, no clock of its own, and no engine, vendor or
// model named anywhere (invariant 16). Nothing here reads a price, a name's
// text or a model's opinion.
//
// The owner's levels decide (shared/routing.ts LEVELS, PoolResponse.groups):
// each holds an ordered list of entries from any providers, side by side.
//
// Where work starts (startOf): the level it was said to be, normal when
// nobody said. High-risk work starts at hard at least. A level below normal
// is used only when something independent will judge the result
// (RouteProfile.judged). After a failed check (RouteConstraints.evidence)
// the work starts at the next level above that is not empty, once per
// failure; at the top, on another model there, else it stays. While the
// levels are Hattera's own, a failed check moves nothing.
//
// Which entry (build): in the start level, the first that can run and has
// what the work needs, so the next provider in the level takes over at a
// limit; work handed out at the same time goes to the account that has the
// least of it, in the list's order. An older version runs only while its
// newer one cannot. When none in the level can run: the levels above,
// nearest first, then those below, then what stands in no level. An empty
// level reads the same way.
//
// decide(): the first candidate, or the requester's pick, which must stand in
// the work's level or below it and carry a reason. Every decision says in
// words why this model took the work (`why`). The only refusal without a
// pick is that nothing can run at all, and it says what the owner can do.
//
// Quota seam: QuotaHeadroom is the interface this module reads headroom
// through. The spine adapts P1-12's ledger (quota.ts `routerHeadroom`) to it,
// with the owner's thresholds already applied; UNKNOWN_HEADROOM says
// "unknown" for every account, which excludes nothing.
import type { SelectableInstance } from "../default-model-selection.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { effectiveModelAuth, type ModelRef, type ObservedAuth } from "./model-auth.ts";
import { DEFAULT_LEVEL, LEVELS, modelAuthOf, modelPriceOf, type EngineCapability, type Level, type ModelAuth, type ModelIdentity, type ModelPrice, type PoolEntry, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { HIGH_RISK_LEVEL, levelName, levelsFrom } from "./levels.ts";
import type { EntryCounts } from "./match-record.ts";
import { notKnown, sameModel } from "./model-identity.ts";
import { NEEDS_YES } from "./usable.ts";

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

/** What is known of the work before it runs. */
export interface RouteProfile {
  /** How hard it was said to be; absent when nobody said. */
  level?: Level;
  /** Why, in the one sentence that came with it. */
  levelReason?: string;
  /** The run's effective task risk is high (risk.ts: the lead's level, a
   * declared risk area, or a redo's floor). */
  highRisk?: boolean;
  /** A check of the project's that Hattera runs, or an independent review,
   * will judge the result. */
  judged?: boolean;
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
  /** A run of the same work whose result failed a check, by the outcome
   * record (match-record.ts), never by the worker's word. `level`: the level
   * its work was at, for an entry that stands in none now. */
  evidence?: { runId: string; failed: PoolKey; identity?: ModelIdentity; level: Level };
  /** The accounts of the runs handed out together with this one that have not
   * ended, one for each run. */
  alongside?: readonly string[];
}

// ── Outputs ─────────────────────────────────────────────────────────────

export const EXCLUSION_CODES = ["removed", "needs-yes", "not-ready", "no-models", "needs-auth", "no-one-shot", "capability", "tool-scope", "no-enforcement", "approval-incompatible", "quota-limited", "diversity", "failed-before", "newer-version"] as const;
export type ExclusionCode = (typeof EXCLUSION_CODES)[number];

export type HeadroomClass = "ample" | "some" | "unknown" | "low";
export type PriceBasis = ModelPrice["basis"] | "unknown";

export interface Candidate {
  key: PoolKey;
  vendor: string | null;
  /** The level it stands in; null for none. */
  level: Level | null;
  /** Only on a decision from before levels: the tier it had then. */
  tier?: string;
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
  /** The level it stands in; null for none. */
  level: Level | null;
  /** Only on a decision from before levels: the tier it had then. */
  tier?: string;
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

// ── Candidates ──────────────────────────────────────────────────────────

/** One entry that can run the work now. */
interface Ready {
  entry: PoolEntry;
  level: Level | null;
  verified: boolean;
  headroom: HeadroomClass;
  priceBasis: PriceBasis;
  /** The role prefers another vendor, account or model than this one's. */
  clash: string | null;
}

function headroomClass(headroom: Headroom, now: number): HeadroomClass {
  if (headroom.resetsAt !== null && headroom.resetsAt - now <= RESET_SOON_MS) return "ample";
  if (headroom.usedPercent === null) return "unknown";
  if (headroom.low) return "low";
  return headroom.usedPercent < AMPLE_BELOW_PERCENT ? "ample" : "some";
}

const keyOf = (entry: PoolKey): PoolKey => ({ instanceId: entry.instanceId, model: entry.model, variant: entry.variant });
const keyText = (key: PoolKey) => `${key.instanceId} · ${key.model}${key.variant ? ` (${key.variant})` : ""}`;
const sameKey = (a: PoolKey, b: PoolKey) => a.instanceId === b.instanceId && a.model === b.model && a.variant === b.variant;

/** Why a ready engine serves nothing: its catalog has no models (P1-19). */
function noModelsDetail(engine: EngineCapability): string {
  const reason = engine.catalog?.reason;
  return `engine ${engine.instanceId} is available but lists no models${reason ? `: ${reason}` : ""}`;
}

/** The first reason an entry cannot serve the role, or null. */
function exclusionOf(entry: PoolEntry, engine: EngineCapability | undefined, facts: ModelFacts | null, headroom: Headroom,
  role: RolePolicy, constraints: RouteConstraints, now: number): { code: ExclusionCode; detail: string } | null {
  if (entry.whyNot === "removed") return { code: "removed", detail: "the owner removed it from the pool" };
  const made = constraints.related?.flatMap((run) => run.made?.models.filter((model) => model.instanceId === entry.instanceId && model.model === entry.model) ?? []) ?? [];
  if (made.length) return { code: "diversity", detail: made.every((model) => model.unsure) ? "could not tell whether it is another model than the one that did the work" : "it is the model that did the work; another model checks it" };
  if (!engine || engine.state !== "ready") return { code: "not-ready", detail: entry.unavailableReason ?? engine?.reason ?? `engine ${entry.instanceId} is not ready` };
  if (entry.whyNot === "needs-yes") return { code: "needs-yes", detail: NEEDS_YES };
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

const at = (level: Level) => LEVELS.indexOf(level);
/** The harder of two levels. */
const harder = (a: Level, b: Level): Level => (at(a) <= at(b) ? a : b);

type Groups = PoolResponse["groups"];
export const levelOf = (groups: Groups, key: PoolKey): Level | null => LEVELS.find((level) => groups[level].some((placed) => sameKey(placed, key))) ?? null;

/** Where the work starts, and why it is not simply where it was said to. */
interface Start {
  level: Level;
  notes: string[];
  /** Whether a failed check moved the work off the model it failed on. */
  moved: boolean;
  /** At the top after a failed check: the entry that failed. */
  leave: NonNullable<RouteConstraints["evidence"]> | null;
}

function startOf(pool: PoolResponse, profile: RouteProfile, evidence: RouteConstraints["evidence"]): Start {
  const said = profile.level ?? DEFAULT_LEVEL;
  const notes = [profile.level ? `the work was said to be ${levelName(said)}` : `nobody said how hard the work is, so it counts as ${levelName(said)}`];
  let level = said;
  if (profile.highRisk && harder(said, HIGH_RISK_LEVEL) !== said) {
    level = HIGH_RISK_LEVEL;
    notes.push(`it is high-risk, so it starts at ${levelName(level)}`);
  } else if (at(said) > at(DEFAULT_LEVEL) && !profile.judged) {
    level = DEFAULT_LEVEL;
    notes.push(`no check of the project's and no independent review will judge the result, so it starts at ${levelName(level)}`);
  }
  // A decision from before the levels stored other evidence.
  if (!evidence?.failed) return { level, notes, moved: false, leave: null };
  if (pool.groupsBy !== "owner") {
    notes.push(`run ${evidence.runId} failed a check, but the owner has not accepted the levels yet, so the work does not move up`);
    return { level, notes, moved: false, leave: null };
  }
  const failedAt = levelOf(pool.groups, evidence.failed) ?? evidence.level;
  const above = LEVELS.slice(0, at(failedAt)).reverse().find((found) => pool.groups[found].length > 0);
  if (above) {
    level = harder(above, level);
    notes.push(`run ${evidence.runId} failed a check at ${levelName(failedAt)}, so the work moves up to ${levelName(level)}`);
    return { level, notes, moved: true, leave: null };
  }
  notes.push(`run ${evidence.runId} failed a check at ${levelName(failedAt)}, and there is no level above it`);
  return { level: harder(failedAt, level), notes, moved: false, leave: evidence };
}

/** Splits entries into those that can run the work now and those that
 * cannot, each with why. */
function readyOf(world: RouterWorld, role: RolePolicy, constraints: RouteConstraints, entries: readonly PoolEntry[], level: Level | null, engines: ReadonlyMap<string, EngineCapability>): { ready: Ready[]; excluded: Exclusion[] } {
  const ready: Ready[] = [];
  const excluded: Exclusion[] = [];
  for (const entry of entries) {
    const key = keyOf(entry);
    const facts = world.models(key);
    const headroom = world.quota.headroom(key);
    const out = exclusionOf(entry, engines.get(entry.instanceId), facts, headroom, role, constraints, world.now);
    if (out) excluded.push({ key, vendor: entry.vendor, level, ...out });
    else ready.push({ entry, level, verified: facts?.verified ?? false, headroom: headroomClass(headroom, world.now), priceBasis: facts?.price.basis ?? "unknown", clash: diversityClash(entry, role, constraints, false) });
  }
  // An older version of a line takes work only while its newer one cannot.
  const current = ready.filter(({ entry }) => {
    const newer = entry.olderThan && ready.some((other) => sameKey(other.entry, entry.olderThan!));
    if (newer) excluded.push({ key: keyOf(entry), vendor: entry.vendor, level, code: "newer-version", detail: "its newer version stands before it and can run" });
    return !newer;
  });
  return { ready: current, excluded };
}

interface Built {
  list: CandidateList;
  ready: Ready[];
  start: Start;
  /** The level the first candidate stands in; null when it stands in none. */
  used: Level | null;
}

function build(world: RouterWorld, role: RolePolicy, profile: RouteProfile, constraints: RouteConstraints): Built {
  const { pool } = world;
  const engines = new Map(world.engines.map((engine) => [engine.instanceId, engine]));
  const start = startOf(pool, profile, constraints.evidence);
  const byKey = new Map(pool.entries.map((entry) => [keyText(entry), entry]));
  const beside = new Map<string, number>();
  for (const account of constraints.alongside ?? []) beside.set(account, (beside.get(account) ?? 0) + 1);
  const shared = (item: Ready) => beside.get(item.entry.instanceId) ?? 0;
  const placed = new Set<PoolEntry>();
  const levels = new Map(levelsFrom(start.level).map((level) => {
    const entries = pool.groups[level].map((key) => byKey.get(keyText(key))).filter((entry): entry is PoolEntry => entry !== undefined);
    for (const entry of entries) placed.add(entry);
    const found = readyOf(world, role, constraints, entries, level, engines);
    // Stable: the list's own order decides the rest.
    found.ready.sort((a, b) => Number(a.clash !== null) - Number(b.clash !== null) || shared(a) - shared(b));
    return [level, found] as const;
  }));
  if (start.leave) leaveFailed(pool, start, levels.get(start.level)!.ready);
  const used = [...levels].find(([, found]) => found.ready.length > 0)?.[0] ?? null;
  // Open to a pick: the work's level and those below it, and the level that
  // took the work when none of those can run it. The others are still told of
  // when they were passed on the way.
  const order = [...levels.keys()];
  const open = order.filter((level) => level === used || at(level) >= at(start.level));
  const told = order.filter((level, index) => open.includes(level) || used === null || index < order.indexOf(used));
  const ready = used === null ? [] : [used, ...open.filter((level) => level !== used)].flatMap((level) => levels.get(level)!.ready);
  const excluded = told.flatMap((level) => levels.get(level)!.excluded);
  if (used === null) {
    // Nothing in any level: what stands in none, in the order it was found.
    const rest = readyOf(world, role, constraints, pool.entries.filter((entry) => !placed.has(entry)), null, engines);
    ready.push(...rest.ready);
    excluded.push(...rest.excluded);
  }
  // A ready engine with no models has no pool entry to exclude: it is
  // excluded on its own, so "available, no models" is never silent (P1-19).
  const pooled = new Set(pool.entries.map((entry) => entry.instanceId));
  for (const engine of world.engines) {
    if (engine.state !== "ready" || engine.catalog?.models !== 0 || pooled.has(engine.instanceId)) continue;
    excluded.push({ key: { instanceId: engine.instanceId, model: "", variant: "" }, vendor: null, level: null, code: "no-models", detail: noModelsDetail(engine) });
  }
  const list = ready.map((item, index): Candidate => ({
    key: keyOf(item.entry), vendor: item.entry.vendor, level: item.level, rank: index + 1, verified: item.verified, headroom: item.headroom, priceBasis: item.priceBasis,
    reasons: item.clash ? [`diversity-preferred: ${item.clash}`] : [],
  }));
  return { list: { roleId: role.roleId, candidates: list, excluded, poolVersion: pool.version, quotaSnapshotAt: world.quota.snapshotAt() }, ready, start, used };
}

/** A failed check at the top level: another model there goes first, the one
 * after the entry that failed; with none, the work stays on that entry. */
function leaveFailed(pool: PoolResponse, start: Start, ready: Ready[]): void {
  const { failed, identity } = start.leave!;
  const was = identity?.known ? identity : pool.entries.find((entry) => sameKey(entry, failed))?.identity ?? notKnown("not-recorded");
  const order = pool.groups[start.level];
  const placeOf = (key: PoolKey) => order.findIndex((placed) => sameKey(placed, key));
  const after = (item: Ready) => (placeOf(item.entry) - placeOf(failed) + order.length) % order.length;
  const other = (item: Ready) => !sameKey(item.entry, failed) && sameModel(item.entry.identity ?? notKnown("not-recorded"), was) === "no";
  const next = ready.filter(other).sort((a, b) => after(a) - after(b))[0];
  const first = next ?? ready.find((item) => sameKey(item.entry, failed));
  start.moved = next !== undefined;
  start.notes.push(next ? "another model there takes it" : `none there is known to be another model, so it stays at ${levelName(start.level)}`);
  if (first) ready.sort((a, b) => Number(b === first) - Number(a === first));
}

/** The candidates for one run of `role`, first choice first, with every
 * exclusion's code. */
export function candidates(world: RouterWorld, role: RolePolicy, profile: RouteProfile = {}, constraints: RouteConstraints = {}): CandidateList {
  return build(world, role, profile, constraints).list;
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
  /** An explicit choice; the first candidate when absent. */
  pick?: PoolKey;
  reason?: string;
  /** For a refusal the lead reads (P1-14): name each entry by this label
   * and name no vendor, engine or exclusion detail, so the text carries no
   * brand. Absent, refusals name entries by instance and model. */
  brandFree?: (key: PoolKey) => string;
}

/** What a decision is beyond the first candidate of the work's level. The
 * first two need a reason: a pick other than the first candidate, and one of
 * the requester's own vendor over an entry of another vendor in the same
 * level. `moved-up`: a failed check moved the work. `fallback`: nothing in
 * the work's level could run, or the level is empty. */
export type RouteConcern = "override" | "own-vendor" | "moved-up" | "fallback";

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
  /** The level the work started at; null on a decision from before levels. */
  level: Level | null;
  chosen: PoolKey & { vendor: string | null; level: Level | null; tier?: string };
  chosenBy: "router-top" | "lead-override";
  reason: string | null;
  /** Why this model took the work, in words a person reads: by level and
   * place, naming no model, engine or vendor. Null on a decision from before
   * levels. */
  why: string | null;
  concerns: RouteConcern[];
  decidedAt: number;
}

export type RouteRefusalCode = "evidence-required" | "no-candidates" | "not-a-candidate" | "reason-required";

export type Decided =
  | { ok: true; decision: RouteDecisionDraft }
  | { ok: false; code: RouteRefusalCode; error: string; alternatives: Candidate[]; excluded: Exclusion[] };

const MAX_ALTERNATIVES = 5;

const SIGN_IN = "sign in to an engine, or turn one on";
const ANOTHER_ENGINE = "sign in to an engine that can do this work";
/** Each exclusion in words, and what the owner can do about it; null when it
 * ends by itself or belongs to this piece of work. */
const EXCLUDED: Record<ExclusionCode, { words: string; fix: string | null }> = {
  removed: { words: "removed by the owner", fix: "restore a model" },
  "needs-yes": { words: "waiting for the owner's yes to spending money", fix: "say yes to an account that charges for each use" },
  "not-ready": { words: "its engine is not ready", fix: SIGN_IN },
  "no-models": { words: "not offered by its engine now", fix: null },
  "needs-auth": { words: "its sign-in is missing", fix: SIGN_IN },
  "no-one-shot": { words: "its engine cannot make a single text call", fix: ANOTHER_ENGINE },
  capability: { words: "it lacks something the work needs", fix: ANOTHER_ENGINE },
  "tool-scope": { words: "its engine cannot limit tools", fix: ANOTHER_ENGINE },
  "no-enforcement": { words: "its engine has not passed the permission check", fix: "run the permission check of an engine" },
  "approval-incompatible": { words: "its engine lacks this approval level", fix: ANOTHER_ENGINE },
  "quota-limited": { words: "at its limit", fix: "wait for the limit to reset, or add another account" },
  diversity: { words: "too close to the work it would check", fix: "sign in to an account with another model" },
  "failed-before": { words: "it could not start this work before", fix: null },
  "newer-version": { words: "its newer version runs", fix: null },
};
const wordsOf = (excluded: readonly Exclusion[]) => [...new Set(excluded.map((found) => EXCLUDED[found.code].words))].join("; ");
const sentences = (parts: readonly string[]) => parts.map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}.`).join(" ");

/** Why the chosen entry took the work, from where it started. */
function whyChosen(pool: PoolResponse, built: Built, chosen: Ready, constraints: RouteConstraints, picked: boolean): string {
  const { start, used, list } = built;
  const said = [...start.notes];
  if (picked) return sentences([...said, `the requester picked this one${chosen.level ? `, from ${levelName(chosen.level)}` : ""}`]);
  if (used !== start.level) {
    const walk = levelsFrom(start.level);
    const tried = walk.slice(0, used === null ? undefined : walk.indexOf(used)).filter((level) => pool.groups[level].length > 0);
    if (!tried.includes(start.level)) said.push(`${levelName(start.level)} is empty`);
    if (tried.length) said.push(`nothing in ${tried.map(levelName).join(", ")} can run now (${wordsOf(list.excluded.filter((found) => found.level !== null && tried.includes(found.level)))})`);
    said.push(used === null ? "so a model that stands in no level took it" : `so ${levelName(used)} took it`);
  }
  if (chosen.level !== null && !start.leave) {
    const order = pool.groups[chosen.level];
    const before = order.slice(0, order.findIndex((key) => sameKey(key, chosen.entry)));
    const isBefore = (key: PoolKey) => before.some((placed) => sameKey(placed, key));
    const out = list.excluded.filter((found) => found.code !== "newer-version" && isBefore(found.key));
    if (out.length) said.push(`${out.length} before it in the level cannot run now (${wordsOf(out)})`);
    const passed = built.ready.filter((item) => isBefore(item.entry));
    if (passed.some((item) => item.clash !== null) && chosen.clash === null) said.push("the role prefers another one than the work it goes with");
    if (passed.some((item) => (item.clash === null) === (chosen.clash === null)) && constraints.alongside?.length) said.push("work handed out at the same time already runs on the accounts before it");
  }
  return sentences(said);
}

/** One decision: the first candidate, or the requester's pick with a reason. */
export function decide(world: RouterWorld, request: DecideRequest): Decided {
  const profile = request.profile ?? {};
  const constraints: RouteConstraints = { ...request.constraints, requesterVendor: request.requesterVendor ?? null };
  const built = build(world, request.role, profile, constraints);
  const { list, ready, start, used } = built;
  const refuse = (code: RouteRefusalCode, error: string): Decided => ({ ok: false, code, error, alternatives: list.candidates.slice(0, MAX_ALTERNATIVES), excluded: list.excluded });
  const { brandFree } = request;
  const name = brandFree ?? keyText;
  if (!ready.length) {
    const fixes = [...new Set(list.excluded.map((found) => EXCLUDED[found.code].fix).filter((fix) => fix !== null))];
    return refuse("no-candidates", `No model can do the ${request.role.roleId} role's work now${list.excluded.length ? `: ${list.excluded.map((excluded) => `${name(excluded.key)} (${excluded.code})`).join(", ")}` : ""}. The owner can ${(fixes.length ? fixes : [SIGN_IN]).join("; or ")} (Settings, AI, Model routing).`);
  }
  const pickIndex = request.pick ? ready.findIndex((item) => sameKey(item.entry, request.pick!)) : 0;
  if (pickIndex < 0) {
    const pick = request.pick!;
    const out = list.excluded.find((excluded) => sameKey(excluded.key, pick));
    if (out) return refuse("not-a-candidate", `${name(pick)} is excluded (${brandFree ? out.code : `${out.code}: ${out.detail}`}). Pick one of the candidates.`);
    const level = levelOf(world.pool.groups, pick);
    if (level !== null) return refuse("evidence-required", `${name(pick)} is in ${levelName(level)}, above this work's level (${levelName(start.level)}). Work goes above its level only after a run of it failed a check (delegate again with previous_run), or when the owner changes its level. A reason alone is not enough.`);
    return refuse("not-a-candidate", world.pool.entries.some((entry) => sameKey(entry, pick)) ? `${name(pick)} stands in no level, so it takes work only when nothing else can run; the owner places it. Pick one of the candidates.` : `${name(pick)} is not in the model pool. Pick one of the candidates.`);
  }
  const chosen = ready[pickIndex]!;
  const concerns: RouteConcern[] = [];
  const explain: string[] = [];
  if (pickIndex > 0) {
    concerns.push("override");
    explain.push(`${name(keyOf(chosen.entry))} is not the first candidate (${name(keyOf(ready[0]!.entry))})`);
    const requester = constraints.requesterVendor ?? null;
    const rival = requester !== null && chosen.entry.vendor === requester
      ? ready.slice(0, pickIndex).find((item) => item.level === chosen.level && item.entry.vendor !== null && item.entry.vendor !== requester) : undefined;
    if (rival) {
      concerns.push("own-vendor");
      explain.push(brandFree ? `it is your own vendor, while ${name(keyOf(rival.entry))} of another vendor stands before it in the same level`
        : `it is your own vendor (${chosen.entry.vendor}), while ${keyText(keyOf(rival.entry))} of ${rival.entry.vendor} stands before it in the same level`);
    }
  }
  if (start.moved) concerns.push("moved-up");
  if (pickIndex === 0 && used !== start.level) concerns.push("fallback");
  const reason = request.reason?.trim() || null;
  if (explain.length && !reason) return refuse("reason-required", `A pick other than the first candidate needs a reason: ${explain.join("; ")}.`);
  const { bots: _bots, botsSource: _botsSource, ...policy } = request.role;
  return {
    ok: true,
    decision: {
      roleId: request.role.roleId, requestedBy: request.requestedBy, profile, constraints, policy, poolVersion: list.poolVersion, quotaSnapshotAt: list.quotaSnapshotAt,
      candidates: list.candidates, excluded: list.excluded, level: start.level,
      chosen: { ...keyOf(chosen.entry), vendor: chosen.entry.vendor, level: chosen.level },
      chosenBy: pickIndex === 0 ? "router-top" : "lead-override", reason, why: whyChosen(world.pool, built, chosen, constraints, pickIndex > 0), concerns, decidedAt: world.now,
    },
  };
}
