// The lead-facing catalog (P1-14): what the lead reads before it delegates,
// and how what it passes back turns into a router decision.
//
// Rules (architecture-plan invariant 16, section 1c):
// - The lead sees candidates by tier, cost, capability and headroom, never by
//   brand: no model, engine instance or vendor name appears in route_preview.
//   Each candidate carries a short id the lead passes back to `delegate`;
//   accounts show as letters, so it can still spread parallel slices.
// - The text is compact: it is read on every dispatch and costs the lead's
//   context each time. It shows the top N candidates by rank (the owner's
//   cap, 12 by default) and how many more there are, plus exclusions
//   counted by code; 30 pool entries stay under 2,000 characters.
// - Each line carries facts the lead can use without a name (S1): cost or
//   free, context, image input, tool calls, reasoning, verified, and the
//   role's past work on the entry's model by what checked it (match-record.ts).
// - An ask routes by a role: the one named, or the one role the named bot
//   serves. A tier narrows the role's candidates (router.ts RouteProfile).
// - The router decides; nothing here ranks.
import { createHash } from "node:crypto";

import type { SelectableInstance } from "../default-model-selection.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { ModelIdentity, PoolKey, PoolResponse, RolePolicy } from "../../shared/routing.ts";
import { engineCapability, type CapabilityContext, type DeclaredCapabilities } from "./capabilities.ts";
import { candidates, catalogModelFacts, isComplexity, routeRefusal, type CatalogLookup, type Complexity, type Candidate, type CandidateList, type Decided, type QuotaHeadroom, type RelatedRun, type RouteDecisionDraft, type RouteProfile, type RouterWorld } from "./router.ts";
import { countsByEntry, matchRecord, type EntryCounts, type MatchFacts } from "./match-record.ts";
import { poolNames, reportedAs, type StandsFor } from "./model-identity.ts";
import { observedAuth, withObservedAuth, type AuthCheckRecord } from "./model-auth.ts";
import { parseRiskAsk, type Risk } from "./risk.ts";
import type { Run, SelectionSource } from "./runs.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ID_LENGTH = 5;
const ID_PATTERN = /^[0-9a-z]{5}$/;

/** A short, stable id for a pool key: the same key gives the same id in
 * every preview, so nothing has to be remembered between calls. */
export function candidateId(key: PoolKey): string {
  const digest = createHash("sha256").update(`${key.instanceId}\u0000${key.model}\u0000${key.variant}`).digest();
  return BigInt(`0x${digest.subarray(0, 8).toString("hex")}`).toString(36).padStart(ID_LENGTH, "0").slice(-ID_LENGTH);
}

/** What the lead passes back: a candidate id, or an instance and model. */
export interface PickInput {
  id?: string;
  instanceId?: string;
  model?: string;
  variant?: string;
}

/** The pool key a lead's pick names. */
export function resolvePick(pool: PoolResponse, pick: PickInput): Parsed<PoolKey> {
  const id = pick.id?.trim().toLowerCase();
  if (id) {
    const matches = ID_PATTERN.test(id) ? pool.entries.filter((entry) => candidateId(entry) === id) : [];
    if (matches.length === 1) return { ok: true, value: { instanceId: matches[0]!.instanceId, model: matches[0]!.model, variant: matches[0]!.variant } };
    return { ok: false, error: matches.length
      ? `Candidate id ${id} matches more than one pool entry; pass selection with instance_id and model instead.`
      : `No pool entry has the candidate id ${id}. Call route_preview for the current ids.` };
  }
  const instanceId = pick.instanceId?.trim();
  const model = pick.model?.trim();
  if (!instanceId || !model) return { ok: false, error: "selection needs a candidate id from route_preview, or instance_id and model" };
  return { ok: true, value: { instanceId, model, variant: pick.variant?.trim() ?? "" } };
}

/** Which role a lead's ask routes by: the named role, else the one role the
 * named bot serves; null when neither says (no role, or several). */
export function policyFor(ask: { role?: string; botId?: string }, roles: readonly RolePolicy[]): Parsed<RolePolicy | null> {
  if (ask.role) {
    const named = roles.find((role) => role.roleId === ask.role);
    return named ? { ok: true, value: named } : { ok: false, error: `There is no role ${ask.role}; the roles are ${roles.map((role) => role.roleId).join(", ")}.` };
  }
  const served = ask.botId ? roles.filter((role) => role.bots.includes(ask.botId!)) : [];
  return { ok: true, value: served.length === 1 ? served[0]! : null };
}

/** Why a route needs a role policyFor could not settle, in words the lead
 * can act on in one call: the roles the named teammate serves when it
 * serves several, else every role. `instead` adds what else would do. */
export function roleNeeded(ask: { botId?: string }, roles: readonly RolePolicy[], instead = ""): string {
  const served = ask.botId ? roles.filter((role) => role.bots.includes(ask.botId!)).map((role) => role.roleId) : [];
  const or = instead ? `, ${instead}` : "";
  if (served.length > 1) return `This teammate serves several routing roles (${served.join(", ")}): give role, the one this slice serves${or}.`;
  const all = roles.map((role) => role.roleId).join(", ");
  if (ask.botId) return `This teammate serves no routing role: give role, the one this slice serves (${all})${or}.`;
  return `Give role, the one this slice serves (${all})${or}.`;
}

/** The run a lead names as related to the slice it routes (related_run):
 * another role's delegated run on the same slice, so the role's diversity
 * rules apply (for example a verifier on a different vendor from the
 * builder's run). Its vendor is its pool entry's, null when unknown. */
export function relatedRunOf(runId: string, run: Run | null, pool: PoolResponse): Parsed<RelatedRun> {
  if (!run || run.kind !== "delegation") return { ok: false, error: `There is no delegated run ${runId}; related_run takes the run id from a delegated run's result.` };
  if (!run.roleId) return { ok: false, error: `Run ${runId} serves no role, so no diversity rule compares with it; leave related_run out.` };
  return { ok: true, value: { roleId: run.roleId, instanceId: run.requested.instanceId, model: run.requested.model, vendor: requesterVendorOf(pool, run.requested) } };
}

/** The vendor of the lead's own selection, for vendor neutrality: its pool
 * entry's vendor, or null when the pool does not know it. */
export function requesterVendorOf(pool: PoolResponse, selection: { instanceId: string; model: string } | undefined): string | null {
  if (!selection) return null;
  return pool.entries.find((entry) => entry.instanceId === selection.instanceId && entry.model === selection.model && entry.variant === "")?.vendor ?? null;
}

/** Pool keys a run has acknowledged: on that account the engine itself
 * reported running the entry's model (P1-06), by the entry's own id or by
 * another name of the same model, as an alias is reported by its full id. */
export function verifiedKeys(runs: readonly Run[], standsFor: StandsFor): (key: PoolKey) => boolean {
  const byAccount = new Map<string, Map<string, { model: string; identity: ModelIdentity }>>();
  const account = (instanceId: string, variant: string) => JSON.stringify([instanceId, variant]);
  for (const run of runs) {
    if (run.actualSource !== "engine_reported" || run.actualModel === null) continue;
    const at = account(run.requested.instanceId, run.requested.variant ?? "");
    const ran = byAccount.get(at) ?? new Map<string, { model: string; identity: ModelIdentity }>();
    byAccount.set(at, ran.set(JSON.stringify([run.actualModel, run.modelIdentity]), { model: run.actualModel, identity: run.modelIdentity }));
  }
  return (key) => {
    const stands = standsFor(key);
    return [...byAccount.get(account(key.instanceId, key.variant))?.values() ?? []].some((ran) => reportedAs(key.model, stands, ran));
  };
}

/** The router's world as it stands: the synced pool, each engine's
 * capabilities, catalog facts, quota headroom. */
export function routerWorld(input: {
  engines: readonly SelectableInstance[];
  declared(instanceId: string): DeclaredCapabilities;
  context: CapabilityContext;
  pool: PoolResponse;
  runs: readonly Run[];
  /** Reads what the match record needs beyond `runs` (readMatchFacts). Read
   * only when a text shows past work: most routes never ask. */
  matchFacts(): MatchFacts;
  quota: QuotaHeadroom;
  now: number;
  /** The shared model catalog, for per-model facts. */
  catalog?: CatalogLookup;
  /** Runs whose sign-in outcomes count (model-auth.ts); `runs` when absent. */
  authRuns?: readonly Run[];
  /** What Hattera's sign-in checks showed (auth-check-store.ts). */
  authChecks?: readonly AuthCheckRecord[];
}): RouterWorld {
  const standsFor = poolNames(input.pool);
  const seen = observedAuth(input.authRuns ?? input.runs, input.authChecks, standsFor);
  let outcomes: ReturnType<typeof countsByEntry> | undefined;
  return {
    // Each entry's sign-in fact as runs and sign-in checks observed it, the same one the
    // router's needs-auth reads, so an explicit pick is held to it too.
    pool: withObservedAuth(input.pool, seen),
    engines: input.engines.map((engine) => engineCapability(engine, input.declared(engine.instanceId), input.context)),
    models: catalogModelFacts(input.engines, verifiedKeys(input.runs, standsFor), input.catalog, seen),
    outcomes: (key, roleId) => {
      if (!outcomes) {
        const facts = input.matchFacts();
        outcomes = countsByEntry(input.runs, matchRecord(input.runs, facts), facts);
      }
      return outcomes(key, roleId);
    },
    quota: input.quota,
    now: input.now,
  };
}

/** How the run's selection was made: the router's top, or the lead's own
 * pick (with its reason on the decision). */
export function selectionSourceOf(decision: RouteDecisionDraft): SelectionSource {
  return decision.chosenBy === "router-top" ? "router_top" : "lead";
}

// ── The text the lead reads ─────────────────────────────────────────────

/** Accounts as letters in instance order: A, B, ... Z, AA, AB, ... */
function accountLetters(pool: PoolResponse): Map<string, string> {
  const instances = [...new Set(pool.entries.map((entry) => entry.instanceId))].sort();
  const letter = (index: number): string => (index >= 26 ? letter(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + (index % 26));
  return new Map(instances.map((instanceId, index) => [instanceId, letter(index)]));
}

const money = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2).replace(/0+$/, "")}`;

/** How many candidates the lead reads when the owner set no cap. */
export const DEFAULT_LEAD_LIST_CAP = 12;
const yesNo = (value: boolean | null | undefined, yes: string, no: string) => (value === true ? yes : value === false ? no : `${yes}?`);

/** A role's past work on an entry's model, each number with its letter; the
 * legend under the list says what each counts. Letters, not words: the list
 * is read on every dispatch and stays under 2,000 characters. */
function pastText(past: EntryCounts): string {
  const parts = [`${past.passed}p${past.passedByReviewOnly ? `(${past.passedByReviewOnly}r)` : ""}`, `${past.failed}f`, `${past.blocked}b`, `${past.notChecked}u${past.selfReviewed ? `(${past.selfReviewed}s)` : ""}`,
    ...(past.workerFailed ? [`${past.workerFailed}g`] : []), ...(past.modelNotReported ? [`${past.modelNotReported}m?`] : [])];
  return `past:${parts.join("/")}`;
}
/** Says exactly what each number counts (match-record.ts, MATCH_COUNT_OF). */
const PAST_LEGEND = "past: this role's work on the model. p passed: tests covered the change and passed, or another bot on another model approved it (r: that alone; the tests may be ones the work itself changed); f failed: tests failed, its own review sent it back, or it was marked wrong or given out to fix; b blocked by a review, accepted over it or not; u unchecked: finished otherwise, never a pass (s: approved only by its own bot or model); g: the worker said it failed; m?: of these, model uncertain. In no number: work that was stopped or holds another model's commits.";
const withLegend = (lines: string[]): string[] => (lines.some((line) => line.includes(" past:")) ? [...lines, PAST_LEGEND] : lines);

function candidateFields(world: RouterWorld, candidate: Candidate, letters: Map<string, string>, requesterVendor: string | null, withTier: boolean, roleId: string | null): string {
  const facts = world.models(candidate.key);
  const price = facts?.price ?? null;
  const cost = price?.basis === "metered" && price.usdPerMTok ? `${money(price.usdPerMTok.input)}/${money(price.usdPerMTok.output)}`
    : price?.basis === "subscription" ? "sub" : price && price.basis !== "unknown" ? price.basis : "cost?";
  const window = facts?.contextWindow ?? null;
  const context = window === null ? "ctx?" : window >= 1_000_000 ? `${Math.round(window / 100_000) / 10}m` : `${Math.round(window / 1000)}k`;
  // The model's own image input when the catalog knows it, else its engine's.
  const images = facts?.images ?? world.engines.find((engine) => engine.instanceId === candidate.key.instanceId)?.images;
  const outcome = roleId ? world.outcomes?.(candidate.key, roleId) ?? null : null;
  const notes = [
    ...(candidate.verified ? ["verified"] : []),
    ...(requesterVendor !== null && candidate.vendor === requesterVendor ? ["yours"] : []),
    ...(candidate.reasons.some((reason) => reason.startsWith("diversity-preferred")) ? ["diversity"] : []),
    ...(candidate.reasons.some((reason) => reason.startsWith("above the default tier")) ? ["above-default"] : []),
    ...(outcome ? [pastText(outcome)] : []),
  ];
  return [
    String(candidate.rank),
    candidateId(candidate.key),
    ...(withTier ? [candidate.tier] : []),
    cost,
    context,
    images === true ? "img" : images === false ? "no-img" : "img?",
    yesNo(facts?.tools, "tools", "no-tools"),
    yesNo(facts?.reasoning, "think", "no-think"),
    candidate.headroom === "unknown" ? "quota?" : candidate.headroom,
    letters.get(candidate.key.instanceId) ?? "?",
    ...notes,
  ].join(" ");
}

function excludedLine(list: CandidateList): string | null {
  if (!list.excluded.length) return null;
  const counts = new Map<string, number>();
  for (const excluded of list.excluded) counts.set(excluded.code, (counts.get(excluded.code) ?? 0) + 1);
  return `Excluded: ${[...counts].map(([code, count]) => `${count} ${code}`).join(", ")}.`;
}

/** route_preview's answer: candidates by tier, best first. */
export function previewText(world: RouterWorld, role: RolePolicy, profile: RouteProfile, list: CandidateList, requesterVendor: string | null): string {
  const asked = [
    ...(profile.tier ? [`tier ${profile.tier} asked`] : []),
    ...(profile.highRisk ? ["high-risk brief"] : []),
    ...(profile.complexity ? [`${profile.complexity} complexity`] : []),
  ];
  const head = `Role ${role.roleId}, default tier ${role.defaultTier}${asked.length ? ` (${asked.join(", ")})` : ""}.`;
  const excluded = excludedLine(list);
  if (!list.candidates.length) return [`${head} No pool entry can serve it now.`, ...(excluded ? [excluded] : [])].join("\n");
  const letters = accountLetters(world.pool);
  const lines = [`${head} Candidates, best first: rank id cost context images tools reasoning headroom account [notes].`];
  const cap = world.pool.leadListCap ?? DEFAULT_LEAD_LIST_CAP;
  let tier: string | null = null;
  for (const candidate of list.candidates.slice(0, cap)) {
    if (candidate.tier !== tier) {
      tier = candidate.tier;
      lines.push(`${tier}:`);
    }
    lines.push(candidateFields(world, candidate, letters, requesterVendor, false, role.roleId));
  }
  if (list.candidates.length > cap) lines.push(`${list.candidates.length - cap} more candidates rank below these; the list shows the top ${cap}.`);
  if (excluded) lines.push(excluded);
  return [...withLegend(lines), "delegate with no selection takes rank 1. To take another, pass selection {\"id\"} and a reason. A tier above the default needs a failed run's redo (previous_run), not a reason."].join("\n");
}

/** A refused route: the router's words, then up to five candidates in the
 * preview's form. */
export function refusalText(world: RouterWorld, refused: Extract<Decided, { ok: false }>, requesterVendor: string | null, roleId: string | null = null): string {
  const letters = accountLetters(world.pool);
  const lines = [refused.error];
  if (refused.alternatives.length) {
    lines.push("Candidates: rank id tier cost context images tools reasoning headroom account [notes].");
    for (const candidate of refused.alternatives) lines.push(candidateFields(world, candidate, letters, requesterVendor, true, roleId));
  }
  return withLegend(lines).join("\n");
}

/** How a refusal the lead reads names an entry (router brandFree). */
export const leadLabel = (key: PoolKey): string => `id ${candidateId(key)}`;

// ── route_preview ───────────────────────────────────────────────────────

export interface PreviewAsk {
  role?: string;
  toBotId?: string;
  tier?: string;
  /** The risk the slice would carry (risk.ts); `high` opens a reviewing
   * role's high-risk tiers, as on delegate. */
  risk?: Risk;
  riskReason?: string;
  complexity?: Complexity;
  /** Another role's run on the same slice (relatedRunOf). */
  relatedRun?: string;
  /** The registered project the slice works in, by id or name: the
   * related run must be in it, as delegate checks (run-project.ts). */
  project?: string;
}

/** The internal route's body (camelCase, as agents-call.ts sends it). */
export function parsePreviewAsk(body: unknown): Parsed<PreviewAsk> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const ask: PreviewAsk = {};
  for (const key of ["role", "toBotId", "tier", "relatedRun", "project"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string" || !raw[key].trim() || raw[key].length > 128) return { ok: false, error: `${key} must be a short string` };
    ask[key] = raw[key].trim();
  }
  const risk = parseRiskAsk(raw);
  if (!risk.ok) return risk;
  if (risk.value) {
    ask.risk = risk.value.risk;
    if (risk.value.reason) ask.riskReason = risk.value.reason;
  }
  if (raw.complexity !== undefined && !isComplexity(raw.complexity)) return { ok: false, error: "complexity is low, medium or high" };
  if (isComplexity(raw.complexity)) ask.complexity = raw.complexity;
  return { ok: true, value: ask };
}

/** route_preview: the ranked candidates for the role an ask names, as the
 * lead reads them. `requesterSelection` is the lead's own selection;
 * `related` the run the ask's related_run names; `approvalMode` the level
 * the run would ask for, when known (P2-23), as delegate passes it. */
export function previewRoute(world: RouterWorld, roles: readonly RolePolicy[], ask: PreviewAsk, requesterSelection: { instanceId: string; model: string } | undefined, related?: RelatedRun,
  approvalMode?: ApprovalMode): Parsed<string> {
  const policy = policyFor({ ...(ask.role ? { role: ask.role } : {}), ...(ask.toBotId ? { botId: ask.toBotId } : {}) }, roles);
  if (!policy.ok) return policy;
  if (!policy.value) {
    return { ok: false, error: roleNeeded(ask.toBotId ? { botId: ask.toBotId } : {}, roles) };
  }
  const profile: RouteProfile = { ...(ask.risk === "high" ? { highRisk: true } : {}), ...(ask.complexity ? { complexity: ask.complexity } : {}), ...(ask.tier ? { tier: ask.tier } : {}) };
  const requesterVendor = requesterVendorOf(world.pool, requesterSelection);
  const constraints = { requesterVendor, ...(related ? { related: [related] } : {}), ...(approvalMode ? { approvalMode } : {}) };
  // A tier the role may not run on, or one above its default that nothing
  // opened (a preview has no failed run to stand on).
  const refused = routeRefusal(world, policy.value, profile, constraints);
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: previewText(world, policy.value, profile, candidates(world, policy.value, profile, constraints), requesterVendor) };
}
