// The router (P1-13): the one place that chooses a model for work, for every
// caller. Pure functions over the pool, engine capabilities, a role policy
// and quota headroom; no I/O, no clock of its own, and no engine, vendor or
// model named anywhere (invariant 16). Nothing here reads a price, a name's
// text or a model's opinion.
//
// The owner's levels decide (shared/routing.ts LEVELS, PoolResponse.groups):
// each holds an ordered list of entries from any providers, side by side.
//
// Where work starts (saidStart): the level it was said to be, else its
// role's, else normal. High-risk work starts at hard at least. A level below
// normal is used only when something independent will judge the result
// (RouteProfile.judged), whoever names the entry. Work whose brief settles open
// points is normal at least, and work that keeps coming back wrong from the
// model that would take it starts at the next level above (afterResults). What a
// first failed check found, the model that did the work fixes (makerFixes). A
// second one (afterFailures) moves the work once, to the nearest level above
// that holds an entry which can run it now; with none, to another model beside
// it, else it stays. The level it reached stays with the work, and a model whose
// result failed does not get that work again while another can run. While
// the levels are Hattera's own, a failed check moves nothing.
//
// Which entry (build): in the start level, the first that can run and has
// what the work needs, so the next provider in the level takes over at a
// limit; work handed out at the same time goes to the account that has the
// least of it, in the list's order. An older version runs only while its
// newer one cannot. When none in the level can run: the levels above,
// nearest first, then those below. An empty level reads the same way. What
// stands in no level gets no work by itself: nobody said what it is good for.
// When nothing in the levels can run, the work waits for a limit to end
// (hold.ts) or is refused with what the owner can do. Only while no level
// holds a model at all does work go to what is there. A person may choose any
// model for a conversation (usable.ts), which never comes here.
//
// A check of finished work (reviewOrder) follows the same order: what cannot
// run is out, then the level sets the lowest that may take it (the work's own,
// never below normal), then the models that are left. Only between those does
// it matter who made the work: another maker's model first, then another
// model, then the one that did the work, on another bot. Nothing later in that
// order overrules something earlier.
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
import { DEFAULT_LEVEL, LEVELS, modelAuthOf, modelPriceOf, perLevel, type EngineCapability, type EngineState, type Level, type MatchCounts, type ModelAuth, type ModelIdentity, type ModelPrice, type PoolEntry, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { harder, HIGH_RISK_LEVEL, levelName, levelsFrom, raiseReason, withOpenPoints, type LevelRaise } from "./levels.ts";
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
  /** The same for a role's work at one level, whatever model did it. */
  levelRecord?(roleId: string, level: Level): MatchCounts | null;
  /** Whether a role's work given at this level keeps coming back wrong from
   * this model (learned-levels.ts), by what of its last results; null when it
   * does not. Absent where results change nothing, as for a chat. */
  learned?(roleId: string, level: Level, key: PoolKey): { misses: number; of: number } | null;
  quota: QuotaHeadroom;
  now: number;
}

/** What is known of the work before it runs. */
export interface RouteProfile {
  /** How hard it was said to be; absent when nobody said. */
  level?: Level;
  /** Why, in the one sentence that came with it. */
  levelReason?: string;
  /** The owner said it, in place of the requester. */
  levelBy?: "owner";
  /** How many open points its brief settles (decisions.ts). With any, the work
   * is normal at least, unless the owner chose the level. */
  openPoints?: number;
  /** The run's effective task risk is high (risk.ts: the lead's level, a
   * declared risk area, or a redo's floor). */
  highRisk?: boolean;
  /** Something judges the result before it counts: a check of the project's
   * that Hattera runs, a review by another bot, or the bot that handed the job
   * over, which reads the result and can send it back harder. */
  judged?: boolean;
  /** Hattera's own short text calls: facts for memory, titles, summaries. The
   * one exception to "a level below normal only when something judges the
   * result": the owner decided on 2026-12-15 that this work goes to the
   * cheapest model that can do it. Each call is one bounded text, what comes
   * of it is a note or a name that a person can change, and never work that
   * is handed on. Nothing else sets this (knowledge/extract-route.ts). */
  ownWork?: boolean;
  /** The owner chose the level for this work themselves (a routine) and reads
   * its results: it runs there or not at all, and says so. Nothing moves it
   * to another level without them. */
  only?: boolean;
}

/** A run of another role on the same slice, for diversity rules. */
export interface RelatedRun {
  roleId: string;
  instanceId: string;
  model: string;
  vendor: string | null;
  /** The run being routed checks this one's work: the bots that took part in
   * making it, none of which checks it, and the pool's models that did, or that
   * are not known to be others (`unsure`: Hattera could not tell;
   * independence.ts), which check it only when no other of its level can. Kept
   * on the decision, so the capacity queue and a retry of the check hold to it
   * too. `level` and `makers`: how hard that work was, and the makers of the
   * models that did it, for a check the lead hands out (checkOf). */
  made?: { bots: readonly string[]; models: readonly (ModelRef & { unsure?: true })[]; level?: Level; makers?: readonly string[] };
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
  /** The newest result that failed a check, while the model that made it has
   * not had its one try at fixing it (work-so-far.ts): that model takes the
   * fix, at the level it stands in, and the work does not move. Never given
   * together with `evidence` for the same run. */
  fix?: { runId: string; failed: PoolKey; identity?: ModelIdentity; level: Level };
  /** Every other model whose result for this same work failed a check. None of
   * them takes it again while another can. */
  failed?: readonly { key: PoolKey; identity?: ModelIdentity }[];
  /** The level earlier failed checks took this work to: it stays there until
   * another one. */
  reached?: Level;
  /** The lead rated this follow-up on its own (work-so-far.ts asRatedNow): the
   * failed checks of the work before it move neither it nor a redo of it. */
  anew?: true;
  /** This run checks finished work: the level that work was at, the makers of
   * the models that did it, and the names whose review of it failed
   * (reviewOrder). */
  review?: { level: Level; makers: readonly string[]; failed?: readonly ModelRef[] };
  /** The accounts of the runs handed out together with this one that have not
   * ended, one for each run. */
  alongside?: readonly string[];
}

// ── Outputs ─────────────────────────────────────────────────────────────

export const EXCLUSION_CODES = ["removed", "needs-yes", "not-ready", "no-models", "needs-auth", "no-one-shot", "capability", "tool-scope", "no-enforcement", "approval-incompatible", "quota-limited", "diversity", "failed-before", "newer-version", "failed-check", "too-easy", "not-placed"] as const;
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

export function headroomClass(headroom: Headroom, now: number): HeadroomClass {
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

type Groups = PoolResponse["groups"];
export const levelOf = (groups: Groups, key: PoolKey): Level | null => LEVELS.find((level) => groups[level].some((placed) => sameKey(placed, key))) ?? null;

/** Where the work starts, and why it is not simply where it was said to. */
interface Start {
  level: Level;
  /** The easiest level a pick may come from. */
  floor: Level;
  notes: string[];
  /** Whether a failed check moved the work off the model it failed on. */
  moved: boolean;
  /** The level's order was changed to leave the model that failed. */
  reordered: boolean;
  /** What Hattera raised by itself, in order. */
  raised: LevelRaise[];
}

/** Whether Hattera may start this work at a harder level by itself: not where
 * the owner chose the level, nor for its own small text calls. */
const mayRaise = (profile: RouteProfile): boolean => profile.levelBy !== "owner" && !profile.only && !profile.ownWork;

/** The level the work is at before any check of it failed. */
function saidStart(role: RolePolicy, profile: RouteProfile): Start {
  const said = profile.level ?? role.level ?? DEFAULT_LEVEL;
  const notes = [profile.level ? `${profile.levelBy === "owner" ? "the owner said the work is" : "the work was said to be"} ${levelName(said)}`
    : role.level && role.level !== DEFAULT_LEVEL ? `nobody said how hard the work is, so it counts as ${levelName(said)}, as the ${role.roleId} role's work does`
      : `nobody said how hard the work is, so it counts as ${levelName(said)}`];
  const floor = profile.highRisk ? HIGH_RISK_LEVEL : profile.judged || profile.ownWork || profile.only ? LEVELS.at(-1)! : DEFAULT_LEVEL;
  const counted = mayRaise(profile) ? withOpenPoints(said, profile.openPoints ?? 0) : said;
  const level = harder(counted, floor);
  const raised: LevelRaise[] = [];
  if (level !== harder(said, floor)) {
    raised.push({ from: said, to: level, because: "open-points", points: profile.openPoints! });
    notes.push(`${raiseReason(raised[0]!)}, so it counts as ${levelName(level)}`);
  } else if (level !== said) {
    notes.push(profile.highRisk ? `it is high-risk, so it starts at ${levelName(level)}`
      : `no check of the project's and no review by another bot will judge the result, so it starts at ${levelName(level)}`);
  }
  return { level, floor, notes, moved: false, reordered: false, raised };
}

/** What checked results change: when such work keeps coming back wrong from the
 * model that would take it now (the one picked, else the first), it starts at the nearest level above where that
 * model stands that holds another model which can run. Work with failed checks
 * of its own follows those, so its first fix stays with the model that did it.
 * Nothing moves while the levels are Hattera's own. */
function afterResults(world: RouterWorld, role: RolePolicy, profile: RouteProfile, constraints: RouteConstraints, start: Start, levels: Record<Level, Found>, may: (level: Level) => boolean, pick: PoolKey | undefined): void {
  const { evidence, fix, failed, reached } = constraints;
  if (!world.learned || world.pool.groupsBy !== "owner" || !mayRaise(profile) || evidence || fix || failed?.length || reached) return;
  const stands = levelsFrom(start.level).filter((level) => !profile.highRisk || may(level)).find((level) => levels[level].ready.length > 0);
  if (!stands) return;
  const { entry } = (pick && levels[stands].ready.find((item) => sameKey(item.entry, pick))) ?? levels[stands].ready[0]!;
  const found = world.learned(role.roleId, start.level, keyOf(entry));
  const another = (item: Ready) => sameModel(item.entry.identity ?? notKnown("not-recorded"), entry.identity ?? notKnown("not-recorded")) !== "yes";
  const next = found ? LEVELS.slice(0, at(stands)).reverse().find((level) => levels[level].ready.some(another)) : undefined;
  if (!found || !next) return;
  const raise: LevelRaise = { from: start.level, to: next, because: "results", key: keyOf(entry), ...found };
  start.raised.push(raise);
  start.notes.push(`${raiseReason(raise)}, so it starts at ${levelName(next)}`);
  start.level = next;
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

/** What stands in no level. It may take work only while no level holds a model
 * at all. Else it is left out, and never as something to wait for: a limit of
 * its account that ends changes nothing. A cause the owner can end is kept. */
function inNoLevel(world: RouterWorld, role: RolePolicy, constraints: RouteConstraints, placed: ReadonlySet<PoolEntry>, engines: ReadonlyMap<string, EngineCapability>): Found {
  const found = readyOf(world, role, constraints, world.pool.entries.filter((entry) => !placed.has(entry)), null, engines);
  if (placed.size === 0) return found;
  const notPlaced = { level: null, code: "not-placed" as const, detail: EXCLUDED["not-placed"].words };
  return { ready: [], excluded: [...found.ready.map(({ entry }) => ({ key: keyOf(entry), vendor: entry.vendor, ...notPlaced })),
    ...found.excluded.map((out) => (comesBack(out, world.engines) ? { key: out.key, vendor: out.vendor, ...notPlaced } : out))] };
}

interface Built {
  list: CandidateList;
  ready: Ready[];
  start: Start;
  /** The level the first candidate stands in; null when it stands in none. */
  used: Level | null;
}

type Found = { ready: Ready[]; excluded: Exclusion[] };

function build(world: RouterWorld, role: RolePolicy, profile: RouteProfile, constraints: RouteConstraints, pick?: PoolKey): Built {
  const { pool } = world;
  const engines = new Map(world.engines.map((engine) => [engine.instanceId, engine]));
  const byKey = new Map(pool.entries.map((entry) => [keyText(entry), entry]));
  const beside = new Map<string, number>();
  for (const account of constraints.alongside ?? []) beside.set(account, (beside.get(account) ?? 0) + 1);
  const shared = (item: Ready) => beside.get(item.entry.instanceId) ?? 0;
  const placed = new Set<PoolEntry>();
  const levels = Object.fromEntries(LEVELS.map((level) => {
    const entries = pool.groups[level].map((key) => byKey.get(keyText(key))).filter((entry): entry is PoolEntry => entry !== undefined);
    for (const entry of entries) placed.add(entry);
    const found = readyOf(world, role, constraints, entries, level, engines);
    // Stable: the list's own order decides the rest.
    found.ready.sort((a, b) => Number(a.clash !== null) - Number(b.clash !== null) || shared(a) - shared(b));
    return [level, found];
  })) as Record<Level, Found>;
  if (constraints.review) {
    const loose = inNoLevel(world, role, constraints, placed, engines);
    return reviewOrder(world, role, constraints.review, constraints.related ?? [], profile.highRisk === true, levels, loose);
  }
  const start = saidStart(role, profile);
  afterResults(world, role, profile, constraints, start, levels, highRiskMay(pool, levels), pick);
  afterFailures(pool, start, levels, constraints);
  // High-risk work goes to hard or above, else to normal, and never lower.
  const may = highRiskMay(pool, levels);
  // Below its floor work goes only when nothing from there up can run it.
  const floorHolds = LEVELS.slice(0, at(start.floor) + 1).some((level) => levels[level].ready.length > 0);
  makerFixes(start, levels, constraints.fix, (level) => at(level) <= at(start.floor) || (!floorHolds && (!profile.highRisk || may(level))));
  const order = (profile.only ? [start.level] : levelsFrom(start.level)).filter((level) => !profile.highRisk || may(level));
  const used = order.find((level) => levels[level].ready.length > 0) ?? null;
  // Open to a pick: the work's level and those below it, never below what the
  // work may go to, and the level that took the work when none of those can
  // run it. The others are still told of when they were passed on the way.
  const open = order.filter((level) => level === used || (at(level) >= at(start.level) && at(level) <= at(start.floor)));
  const told = order.filter((level, index) => open.includes(level) || used === null || index < order.indexOf(used));
  const ready = used === null ? [] : [used, ...open.filter((level) => level !== used)].flatMap((level) => levels[level].ready);
  const excluded = told.flatMap((level) => levels[level].excluded);
  if (used === null && !profile.only) {
    // Nothing in any level: what stands in none, in the order it was found.
    const rest = inNoLevel(world, role, constraints, placed, engines);
    if (profile.highRisk) excluded.push(...[...LEVELS.filter((level) => !may(level)).flatMap((level) => levels[level].ready), ...rest.ready].map(tooEasy));
    else ready.push(...rest.ready);
    excluded.push(...rest.excluded);
  }
  // A ready engine with no models has no pool entry to exclude: it is
  // excluded on its own, so "available, no models" is never silent (P1-19).
  const pooled = new Set(pool.entries.map((entry) => entry.instanceId));
  for (const engine of world.engines) {
    if (engine.state !== "ready" || engine.catalog?.models !== 0 || pooled.has(engine.instanceId)) continue;
    excluded.push({ key: { instanceId: engine.instanceId, model: "", variant: "" }, vendor: null, level: null, code: "no-models", detail: noModelsDetail(engine) });
  }
  return { list: listOf(world, role, ready, excluded), ready, start, used };
}

/** Whether high-risk work, or its review, may run in a level: normal or above.
 * Until the owner has saved levels, an install may hold only easier ones:
 * then also the strongest that has a model which can run. */
function highRiskMay(pool: PoolResponse, levels: Record<Level, Found>): (level: Level | null) => boolean {
  const strongest = pool.groupsBy === "owner" ? undefined : LEVELS.find((level) => levels[level].ready.length > 0);
  const lowest = Math.max(at(DEFAULT_LEVEL), strongest ? at(strongest) : 0);
  return (level) => level !== null && at(level) <= lowest;
}
const tooEasy = (item: Ready): Exclusion => ({ key: keyOf(item.entry), vendor: item.entry.vendor, level: item.level, code: "too-easy", detail: EXCLUDED["too-easy"].words });

const listOf = (world: RouterWorld, role: RolePolicy, ready: readonly Ready[], excluded: Exclusion[]): CandidateList => ({
  roleId: role.roleId, excluded, poolVersion: world.pool.version, quotaSnapshotAt: world.quota.snapshotAt(),
  candidates: ready.map((item, index): Candidate => ({
    key: keyOf(item.entry), vendor: item.entry.vendor, level: item.level, rank: index + 1, verified: item.verified, headroom: item.headroom, priceBasis: item.priceBasis,
    reasons: item.clash ? [`diversity-preferred: ${item.clash}`] : [],
  })),
});

/** Exclusions that end on their own: a quota resets, an engine comes back, a
 * model is offered again, an earlier failure is specific to this pick's
 * moment. Every other exclusion only changes when the owner acts: they
 * removed the entry; it needs a sign-in; the engine lacks a capability, tool
 * scope, enforcement, approval mode or one-shot call the role needs. */
const PASSING_EXCLUSIONS: ReadonlySet<ExclusionCode> = new Set(["quota-limited", "not-ready", "no-models", "failed-before"]);
/** Engine states a person set or must end: such an engine does not come back
 * on its own. */
const OWNER_STATES: ReadonlySet<EngineState> = new Set(["signed-out", "refused", "disabled"]);
/** Whether an entry that cannot run now is left out for a cause that ends on
 * its own. */
export const comesBack = (out: Pick<Exclusion, "code" | "key">, engines: RouterWorld["engines"]): boolean =>
  PASSING_EXCLUSIONS.has(out.code) && !engines.some((engine) => engine.instanceId === out.key.instanceId && OWNER_STATES.has(engine.state));

/** How an entry stands to the work it would check: 0 another maker's model, 1
 * another model, 2 not known to be another, 3 the one that did the work. */
function opinionOf(entry: PoolEntry, related: readonly RelatedRun[], makers: readonly string[]): 0 | 1 | 2 | 3 {
  const made = related.flatMap((run) => run.made?.models.filter((model) => model.instanceId === entry.instanceId && model.model === entry.model) ?? []);
  if (made.length) return made.every((model) => model.unsure) ? 2 : 3;
  return entry.identity?.known === true && makers.length > 0 && !makers.includes(entry.identity.maker) ? 0 : 1;
}
const OPINION = ["another maker's model takes it, for a second opinion", "no other maker's model can, so another model takes it",
  "no model known to be another can, so this one takes it, on another bot in a chat of its own; whether it is the model that did the work is not known",
  "no other model can, so the model that did the work checks it, on another bot in a chat of its own"] as const;

/** Who checks finished work. The level comes first: the work's own, never
 * below normal, and hard at least for high-risk work. What stands lower is
 * out, however free it is or whichever model it runs; a level with nothing
 * that can run or comes back on its own reads as the nearest above that has,
 * else the nearest below. While what stands there is only limited for now,
 * nothing lower takes its place: the check waits (review-start.ts). Between
 * the entries that are left, a model of another maker first, since a second
 * opinion is what a second provider is for, then another model, and with none
 * the one that did the work (opinionOf); then the nearest level, and the order
 * in it. An older version comes after every current model. */
function reviewOrder(world: RouterWorld, role: RolePolicy, review: NonNullable<RouteConstraints["review"]>, related: readonly RelatedRun[], highRisk: boolean, levels: Record<Level, Found>, loose: Found): Built {
  const { pool } = world;
  const wanted = harder(review.level, highRisk ? HIGH_RISK_LEVEL : DEFAULT_LEVEL);
  const stands = (found: Level) => levels[found].ready.length > 0 || levels[found].excluded.some((out) => comesBack(out, world.engines));
  const standing = levelsFrom(wanted).find(stands);
  const level = standing ?? wanted;
  const notes = [`it reviews work that was ${levelName(review.level)}${highRisk ? " and high-risk" : ""}`];
  if (level !== wanted) notes.push(`nothing in ${levelName(wanted)}${at(level) > at(wanted) ? " or above" : ""} can do it, so it looks in ${levelName(level)}`);
  const order = levelsFrom(level);
  const opinion = (item: Ready) => opinionOf(item.entry, related, review.makers);
  const failedBefore = (item: Ready) => review.failed?.some((name) => name.instanceId === item.entry.instanceId && name.model === item.entry.model) ?? false;
  const rank = (item: Ready) => [Number(failedBefore(item)), Number(Boolean(item.entry.olderThan)), opinion(item), Number(item.clash !== null), item.level === null ? order.length : order.indexOf(item.level)];
  const all = [...order.flatMap((found) => levels[found].ready), ...loose.ready].map((item, index) => ({ item, rank: [...rank(item), index] }));
  all.sort((a, b) => a.rank.map((value, index) => value - b.rank[index]!).find((difference) => difference !== 0) ?? 0);
  const may = highRiskMay(pool, levels);
  // What stands in no level is there only while no level holds anything (inNoLevel).
  const allowed = (item: Ready) => (!highRisk || may(item.level)) && (item.level === null || at(item.level) <= at(level));
  const ready = all.map(({ item }) => item).filter(allowed);
  const excluded = [...order.flatMap((found) => levels[found].excluded), ...loose.excluded,
    ...all.filter(({ item }) => !allowed(item)).map(({ item }) => tooEasy(item))];
  const first = ready[0];
  if (first) {
    notes.push(OPINION[opinion(first)]);
    if (first.entry.olderThan) notes.push("only an older version can run now");
  }
  const start: Start = { level, floor: LEVELS.at(-1)!, notes, moved: false, reordered: true, raised: [] };
  return { list: listOf(world, role, ready, excluded), ready, start, used: first && first.level !== null ? level : null };
}

/** What a check the lead hands out is told of the work it is about, or null
 * when the run checks none: it is as hard as that work was, or as the lead says
 * when that is harder. */
export const checkOf = (related: RelatedRun | undefined, said: Level | undefined): RouteConstraints["review"] | null =>
  (related?.made?.level ? { level: said ? harder(said, related.made.level) : related.made.level, makers: related.made.makers ?? [] } : null);

/** What failed checks of this same work change: the level it is at, and that
 * a model whose result failed does not get the work again while another can
 * run. A first failure is fixed by the model that did it (makerFixes); a second
 * one (`evidence`) moves the work to the nearest level above where that
 * model stands that holds an entry which can run it now. With none, the next
 * entry beside it that is known to be another model takes it, else it stays
 * on the model it has. Nothing moves while the levels are Hattera's own. */
function afterFailures(pool: PoolResponse, start: Start, levels: Record<Level, Found>, constraints: RouteConstraints): void {
  const { evidence, reached } = constraints;
  // A decision from before the levels stored other evidence.
  const failure = evidence?.failed ? evidence : undefined;
  const failures = [...(failure ? [{ key: failure.failed, ...(failure.identity ? { identity: failure.identity } : {}) }] : []), ...(constraints.failed ?? [])];
  if (!failures.length && !reached) return;
  if (pool.groupsBy !== "owner") {
    if (failure) start.notes.push(`run ${failure.runId} failed a check, but the owner has not accepted the levels yet, so the work does not move up`);
    return;
  }
  const identityOf = (entry: Pick<PoolEntry, "identity"> | undefined) => entry?.identity ?? notKnown("not-recorded");
  const were = failures.map(({ key, identity }) => ({ key, model: identity?.known ? identity : identityOf(pool.entries.find((entry) => sameKey(entry, key))) }));
  const failedHere = (item: Ready) => were.some(({ key, model }) => sameKey(item.entry, key) || sameModel(identityOf(item.entry), model) === "yes");
  const another = (item: Ready) => were.every(({ key, model }) => !sameKey(item.entry, key) && sameModel(identityOf(item.entry), model) === "no");
  const standsAt = failure ? levelOf(pool.groups, failure.failed) ?? failure.level : null;
  const runs = (level: Level) => levels[level].ready.some((item) => !failedHere(item));
  if (reached && harder(reached, start.level) !== start.level) {
    start.level = reached;
    if (!failure) start.notes.push(`an earlier run of it failed a check, so it stays at ${levelName(reached)}`);
  }
  if (failure && standsAt) {
    const above = LEVELS.slice(0, at(standsAt)).reverse();
    const next = above.find(runs);
    if (next) {
      start.level = harder(next, start.level);
      start.moved = true;
      start.notes.push(`run ${failure.runId} failed a check at ${levelName(standsAt)}, so the work moves up to ${levelName(start.level)}`);
    } else {
      start.level = harder(standsAt, start.level);
      start.notes.push(`run ${failure.runId} failed a check at ${levelName(standsAt)}, and ${above.some((level) => pool.groups[level].length > 0) ? "nothing above it can run now" : "there is no level above it"}`);
    }
  }
  // Another can run the work: an entry of a level above those that failed, or
  // one beside them that is known to be another model.
  const failedAt = were.map(({ key }) => levelOf(pool.groups, key) ?? start.level).reduce(harder);
  const goesOn = LEVELS.slice(0, at(start.level) + 1).some((level) => (at(level) < at(failedAt) ? runs(level) : levels[level].ready.some(another)));
  for (const level of LEVELS) {
    const found = levels[level];
    const held = found.ready.filter(failedHere);
    if (!held.length) continue;
    const others = found.ready.filter(another);
    const rest = found.ready.filter((item) => !held.includes(item) && !others.includes(item));
    if (goesOn) {
      found.excluded.push(...held.map((item) => ({ key: keyOf(item.entry), vendor: item.entry.vendor, level, code: "failed-check" as const, detail: "its result for this work failed a check" })));
      held.length = 0;
    }
    const order = pool.groups[level];
    const placeOf = (key: PoolKey) => order.findIndex((entry) => sameKey(entry, key));
    const after = (item: Ready) => (placeOf(item.entry) - placeOf(failures[0]!.key) + order.length) % order.length;
    found.ready = [...others.sort((a, b) => after(a) - after(b)), ...held, ...rest];
    if (level !== start.level) continue;
    start.reordered = true;
    if (!start.moved && failure) {
      start.moved = others.length > 0;
      start.notes.push(others.length ? "another model there takes it" : `none there is known to be another model, so it stays at ${levelName(level)}`);
    }
  }
}

/** The model that did the work fixes what the check found, once, before a
 * stronger one is asked: it knows the work, and one finding does not say that
 * the work is too hard for it. The work keeps its level, whichever level that
 * model stands in. While it cannot run, or may not (`may`), the next at the
 * work's level takes the fix. Work now said to be harder goes there. */
function makerFixes(start: Start, levels: Record<Level, Found>, fix: RouteConstraints["fix"], may: (level: Level) => boolean): void {
  if (!fix) return;
  start.level = harder(fix.level, start.level);
  if (start.level !== fix.level) return;
  const stands = LEVELS.find((level) => levels[level].ready.some((item) => sameKey(item.entry, fix.failed)));
  if (!stands || !may(stands)) {
    start.notes.push(`run ${fix.runId} failed a check, and the model that did it cannot run now, so another fixes it`);
    return;
  }
  const maker = levels[stands].ready.find((item) => sameKey(item.entry, fix.failed))!;
  for (const level of [stands, fix.level]) levels[level].ready = levels[level].ready.filter((item) => item !== maker);
  levels[fix.level].ready.unshift(maker);
  start.reordered = true;
  start.notes.push(`run ${fix.runId} failed a check, so the model that did it fixes it, once, before the work moves up`);
}

/** Which entries of each level can do the role's work now, for telling what a
 * level holds. Choosing is `decide`'s. */
export function readyByLevel(world: RouterWorld, role: RolePolicy, constraints: RouteConstraints = {}): Record<Level, PoolEntry[]> {
  const engines = new Map(world.engines.map((engine) => [engine.instanceId, engine]));
  return perLevel((level) => {
    const entries = world.pool.groups[level].flatMap((key) => world.pool.entries.filter((entry) => sameKey(entry, key)));
    return readyOf(world, role, constraints, entries, level, engines).ready.map(({ entry }) => entry);
  });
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
  /** What Hattera raised the level for by itself, in order; absent when it
   * raised nothing. */
  raised?: LevelRaise[];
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
  "too-easy": { words: "it stands below the lowest level this work may go to", fix: "put a model in the work's level or above" },
  "failed-check": { words: "its result for this work failed a check", fix: null },
  "not-placed": { words: "it stands in no level", fix: "put a model in a level" },
};
const wordsOf = (excluded: readonly Exclusion[]) => [...new Set(excluded.map((found) => EXCLUDED[found.code].words))].join("; ");
/** When the first limit that keeps an entry out ends, when one says so. */
function limitEnds(world: RouterWorld, excluded: readonly Exclusion[]): string {
  const ends = excluded.filter((found) => found.code === "quota-limited").flatMap((found) => world.quota.headroom(found.key).refusal?.until ?? []);
  return ends.length ? ` The first limit ends at ${new Date(Math.min(...ends)).toISOString()}.` : "";
}
const sentences = (parts: readonly string[]) => parts.map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}.`).join(" ");

/** Why the chosen entry took the work, from where it started. */
function whyChosen(pool: PoolResponse, built: Built, chosen: Ready, constraints: RouteConstraints, picked: boolean): string {
  const { start, used, list } = built;
  const said = [...start.notes];
  if (constraints.review && !picked) return sentences(said);
  if (picked) return sentences([...said, `the requester picked this one${chosen.level ? `, from ${levelName(chosen.level)}` : ""}`]);
  if (used !== start.level) {
    const walk = levelsFrom(start.level);
    const tried = walk.slice(0, used === null ? undefined : walk.indexOf(used)).filter((level) => pool.groups[level].length > 0);
    if (used !== null && !tried.includes(start.level)) said.push(`${levelName(start.level)} is empty`);
    if (tried.length) said.push(`nothing in ${tried.map(levelName).join(", ")} can run now (${wordsOf(list.excluded.filter((found) => found.level !== null && tried.includes(found.level)))})`);
    said.push(used === null ? "no level holds a model yet, so one that stands in none took it" : `so ${levelName(used)} took it`);
  }
  if (chosen.level !== null && !(start.reordered && chosen.level === start.level)) {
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
  const built = build(world, request.role, profile, constraints, request.pick);
  const { list, ready, start, used } = built;
  const refuse = (code: RouteRefusalCode, error: string): Decided => ({ ok: false, code, error, alternatives: list.candidates.slice(0, MAX_ALTERNATIVES), excluded: list.excluded });
  const { brandFree } = request;
  const name = brandFree ?? keyText;
  if (!ready.length) {
    const fixes = [...new Set(list.excluded.map((found) => EXCLUDED[found.code].fix).filter((fix) => fix !== null))];
    // An account can list dozens of models nobody placed: counted, not named.
    const loose = list.excluded.filter((excluded) => excluded.code === "not-placed").length;
    const out = [...list.excluded.filter((excluded) => excluded.code !== "not-placed").map((excluded) => `${name(excluded.key)} (${excluded.code})`), ...(loose ? [`${loose} in no level`] : [])];
    return refuse("no-candidates", `No model can do the ${request.role.roleId} role's work now${out.length ? `: ${out.join(", ")}` : ""}.${limitEnds(world, list.excluded)} The owner can ${(fixes.length ? fixes : [SIGN_IN]).join("; or ")} (Settings, AI, Model routing).`);
  }
  const reason = request.reason?.trim() || null;
  const picked = request.pick ? ready.findIndex((item) => sameKey(item.entry, request.pick!)) : 0;
  // A pick that was right for the easier level the work was given at, and came
  // with no reason: Hattera raised the level, so it takes the level's first
  // candidate. Refusing would cost the requester a whole call more.
  const outgrown = picked > 0 && !reason && start.raised.length > 0 && (ready[picked]!.level === null || at(ready[picked]!.level!) > at(start.level));
  const pickIndex = outgrown ? 0 : picked;
  if (outgrown) start.notes.push("the one picked for it stands below that and came with no reason, so the first choice takes it");
  if (pickIndex < 0) {
    const pick = request.pick!;
    const out = list.excluded.find((excluded) => sameKey(excluded.key, pick));
    if (out) return refuse("not-a-candidate", `${name(pick)} is excluded (${brandFree ? out.code : `${out.code}: ${out.detail}`}). Pick one of the candidates.`);
    const level = levelOf(world.pool.groups, pick);
    if (level !== null && at(level) > at(start.floor)) {
      return refuse("not-a-candidate", `${name(pick)} is in ${levelName(level)}, below ${levelName(start.floor)}: ${profile.highRisk ? "high-risk work never runs there" : "work runs there only when a check of the project's or a review by another bot will judge the result, and nothing will judge this"}. Pick one of the candidates.`);
    }
    if (level !== null) return refuse("evidence-required", `${name(pick)} is in ${levelName(level)}, above this work's level (${levelName(start.level)}). Work goes above its level only after it failed a check twice (delegate again with previous_run), or when the owner changes its level. A reason alone is not enough.`);
    return refuse("not-a-candidate", world.pool.entries.some((entry) => sameKey(entry, pick)) ? `${name(pick)} stands in no level, so no work is handed to it; the owner can place it. Pick one of the candidates.` : `${name(pick)} is not in the model pool. Pick one of the candidates.`);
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
  if (explain.length && !reason) return refuse("reason-required", `A pick other than the first candidate needs a reason: ${explain.join("; ")}.`);
  const { bots: _bots, botsSource: _botsSource, ...policy } = request.role;
  return {
    ok: true,
    decision: {
      roleId: request.role.roleId, requestedBy: request.requestedBy, profile, constraints, policy, poolVersion: list.poolVersion, quotaSnapshotAt: list.quotaSnapshotAt,
      candidates: list.candidates, excluded: list.excluded, level: start.level,
      chosen: { ...keyOf(chosen.entry), vendor: chosen.entry.vendor, level: chosen.level },
      chosenBy: pickIndex === 0 ? "router-top" : "lead-override", reason, why: whyChosen(world.pool, built, chosen, constraints, pickIndex > 0), ...(start.raised.length ? { raised: start.raised } : {}), concerns, decidedAt: world.now,
    },
  };
}
