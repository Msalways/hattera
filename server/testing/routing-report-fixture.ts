// A hand-made hattera.db for the routing report (P1-25): 30 runs in a
// two-week window and two before it, their route decisions, quota limit
// errors, bot roles, a pool with two vendors and one the catalog does not
// name, and usage rows. EXPECTED is the table every figure must match,
// counted by hand from the list below (the comments carry the count).
//
// Engines, models, vendors and tiers are neutral placeholders; the tier
// names are not the seed's, to show the report takes them from the pool.
import type { UsageRow } from "../usage-ledger.ts";
import { openHdb } from "../hdb/open.ts";
import { createRouteDecisionStore } from "../routing/route-decisions.ts";
import type { Candidate, RouteDecisionDraft } from "../routing/router.ts";
import { createRunStore, type Run, type SelectionSource } from "../routing/runs.ts";
import type { RoutingReportResponse } from "../../shared/routing.ts";

export const TIERS = ["low", "mid", "top"];
const POOL = {
  a1: { instanceId: "inst-a", model: "model-a1", vendor: "vendor-v1", tier: "low" },
  a2: { instanceId: "inst-a", model: "model-a2", vendor: "vendor-v1", tier: "mid" },
  b1: { instanceId: "inst-b", model: "model-b1", vendor: "vendor-v2", tier: "mid" },
  b2: { instanceId: "inst-b", model: "model-b2", vendor: "vendor-v2", tier: "top" },
  c1: { instanceId: "inst-c", model: "model-c1", vendor: null, tier: "top" },
  c2: { instanceId: "inst-c", model: "model-c2", vendor: null, tier: "low" },
} as const;
type Key = keyof typeof POOL;

export const LEAD_BOT = "lead-bot";
export const BOT_ROLES: Array<[string, string]> = [["builder-1", "builder"], ["builder-2", "builder"], ["verifier-1", "verifier"], ["mech-1", "mechanical"]];

/** hattera.db's first boot: the window's start when none is given. */
export const FIRST_BOOT = Date.parse("2026-10-01T00:00:00.000Z");
export const WINDOW = { since: Date.parse("2026-11-02T00:00:00.000Z"), until: Date.parse("2026-11-16T00:00:00.000Z") };

type Outcome = "done" | "partial" | "unstructured" | "worker_reported" | "queued" | "running" | "cancelled" | `fail:${string}`;

interface Spec {
  name: string;
  at: string;
  role: string | null;
  bot: string;
  key: Key;
  /** Routed through the router; `override` is the lead's reason for passing
   * over `top`. No decision: the lead's explicit pick outside a role. */
  decision?: { top: Key; override?: string };
  source?: SelectionSource;
  /** Why the run was asked for (its first transition). */
  reason?: string;
  previous?: string;
  outcome: Outcome;
}

const SPECS: Spec[] = [
  // Before the window: never counted.
  { name: "P1", at: "2026-10-30T10:00:00.000Z", role: "builder", bot: "builder-1", key: "b2", decision: { top: "a2", override: "old override" }, outcome: "done" },
  { name: "P2", at: "2026-10-30T11:00:00.000Z", role: "mechanical", bot: "mech-1", key: "a1", decision: { top: "a1" }, outcome: "fail:quota" },
  // Week of 2026-11-02.
  { name: "R01", at: "2026-11-03T09:00:00.000Z", role: "builder", bot: "builder-1", key: "a2", decision: { top: "a2" }, outcome: "done" },
  { name: "R02", at: "2026-11-03T09:10:00.000Z", role: "builder", bot: "builder-1", key: "a2", decision: { top: "a2" }, outcome: "done" },
  { name: "R03", at: "2026-11-03T09:20:00.000Z", role: "builder", bot: "builder-2", key: "b1", decision: { top: "b1" }, outcome: "partial" },
  { name: "R04", at: "2026-11-03T09:30:00.000Z", role: "builder", bot: "builder-2", key: "b1", decision: { top: "b1" }, outcome: "fail:quota" },
  { name: "R05", at: "2026-11-03T09:40:00.000Z", role: "builder", bot: "builder-2", key: "a2", decision: { top: "a2" }, source: "recovery", previous: "R04", outcome: "done" },
  { name: "R06", at: "2026-11-04T09:00:00.000Z", role: "builder", bot: "builder-1", key: "b2", decision: { top: "a2", override: "large refactor across modules" }, source: "lead", outcome: "done" },
  { name: "R07", at: "2026-11-04T09:10:00.000Z", role: "builder", bot: "builder-1", key: "c1", decision: { top: "a2", override: "needs the long context" }, source: "lead", outcome: "worker_reported" },
  { name: "R08", at: "2026-11-04T09:20:00.000Z", role: "builder", bot: "builder-1", key: "a2", decision: { top: "a2" }, previous: "R07", outcome: "done" },
  { name: "R09", at: "2026-11-04T10:00:00.000Z", role: "verifier", bot: "verifier-1", key: "b1", decision: { top: "b1" }, outcome: "done" },
  { name: "R10", at: "2026-11-04T10:10:00.000Z", role: "verifier", bot: "verifier-1", key: "b1", decision: { top: "b1" }, outcome: "done" },
  { name: "R11", at: "2026-11-05T10:00:00.000Z", role: "verifier", bot: "verifier-1", key: "c1", decision: { top: "b1", override: "high-risk auth change" }, source: "lead", outcome: "done" },
  { name: "R12", at: "2026-11-05T11:00:00.000Z", role: "mechanical", bot: "mech-1", key: "a1", decision: { top: "a1" }, outcome: "done" },
  { name: "R13", at: "2026-11-05T11:10:00.000Z", role: "mechanical", bot: "mech-1", key: "c2", decision: { top: "c2" }, outcome: "unstructured" },
  { name: "R14", at: "2026-11-05T11:20:00.000Z", role: "mechanical", bot: "mech-1", key: "a1", decision: { top: "a1" }, outcome: "fail:quota" },
  { name: "R15", at: "2026-11-06T09:00:00.000Z", role: null, bot: "loose-bot", key: "b2", source: "lead", reason: "owner asked for the strongest model", outcome: "done" },
  // Week of 2026-11-09.
  { name: "R16", at: "2026-11-10T09:00:00.000Z", role: "builder", bot: "builder-1", key: "a2", decision: { top: "a2" }, outcome: "done" },
  { name: "R17", at: "2026-11-10T09:10:00.000Z", role: "builder", bot: "builder-2", key: "a2", decision: { top: "a2" }, outcome: "done" },
  { name: "R18", at: "2026-11-10T09:20:00.000Z", role: "builder", bot: "builder-2", key: "b1", decision: { top: "b1" }, outcome: "fail:quota" },
  { name: "R19", at: "2026-11-10T09:30:00.000Z", role: "builder", bot: "builder-2", key: "a2", decision: { top: "a2" }, source: "recovery", previous: "R18", outcome: "fail:quota" },
  { name: "R20", at: "2026-11-10T09:40:00.000Z", role: "builder", bot: "builder-2", key: "c2", decision: { top: "c2" }, source: "recovery", previous: "R19", outcome: "done" },
  { name: "R21", at: "2026-11-11T09:00:00.000Z", role: "builder", bot: "builder-1", key: "b2", decision: { top: "a2", override: "security-sensitive migration" }, source: "lead", outcome: "running" },
  { name: "R22", at: "2026-11-11T09:10:00.000Z", role: "builder", bot: "builder-1", key: "a2", decision: { top: "a2" }, outcome: "queued" },
  { name: "R23", at: "2026-11-11T10:00:00.000Z", role: "verifier", bot: "verifier-1", key: "b1", decision: { top: "b1" }, outcome: "done" },
  { name: "R24", at: "2026-11-11T10:10:00.000Z", role: "verifier", bot: "verifier-1", key: "b1", decision: { top: "b1" }, outcome: "fail:invalid_request" },
  { name: "R25", at: "2026-11-12T10:00:00.000Z", role: "verifier", bot: "verifier-1", key: "a2", decision: { top: "b1", override: "different vendor from the builder" }, source: "lead", outcome: "done" },
  { name: "R26", at: "2026-11-12T11:00:00.000Z", role: "mechanical", bot: "mech-1", key: "a1", decision: { top: "a1" }, outcome: "done" },
  { name: "R27", at: "2026-11-12T11:10:00.000Z", role: "mechanical", bot: "mech-1", key: "a1", decision: { top: "a1" }, outcome: "done" },
  { name: "R28", at: "2026-11-12T11:20:00.000Z", role: "mechanical", bot: "mech-1", key: "c2", decision: { top: "c2" }, outcome: "cancelled" },
  { name: "R29", at: "2026-11-13T09:00:00.000Z", role: null, bot: "loose-bot", key: "c1", source: "lead", reason: "try the other engine", outcome: "fail:auth" },
  { name: "R30", at: "2026-11-13T09:10:00.000Z", role: null, bot: "loose-bot", key: "a1", source: "lead", outcome: "done" },
];

/** Quota limit errors: three in the first week, one in the second, one before. */
const LIMIT_ERRORS = ["2026-10-29T08:00:00.000Z", "2026-11-03T09:30:00.000Z", "2026-11-04T12:00:00.000Z", "2026-11-05T11:20:00.000Z", "2026-11-10T09:20:00.000Z"];

type UsageInput = Pick<UsageRow, "botId" | "instanceId" | "model" | "input" | "output"> & { at: string; run?: string; promptBytes?: { stable: number; volatile: number } };
const USAGE: UsageInput[] = [
  // Before the window.
  { at: "2026-10-30T09:00:00.000Z", botId: LEAD_BOT, ...pick("b2"), input: 9_000, output: 9_000, promptBytes: { stable: 99_000, volatile: 0 } },
  // The lead: no run; vendor-v2 four times, the unnamed vendor once.
  { at: "2026-11-03T08:00:00.000Z", botId: LEAD_BOT, ...pick("b2"), input: 1_000, output: 200, promptBytes: { stable: 8_000, volatile: 100 } },
  { at: "2026-11-04T08:00:00.000Z", botId: LEAD_BOT, ...pick("b2"), input: 2_000, output: 300, promptBytes: { stable: 8_000, volatile: 100 } },
  { at: "2026-11-10T08:00:00.000Z", botId: LEAD_BOT, ...pick("b2"), input: 1_500, output: 500, promptBytes: { stable: 12_000, volatile: 0 } },
  { at: "2026-11-11T08:00:00.000Z", botId: LEAD_BOT, ...pick("b2"), input: 500, output: 500 },
  { at: "2026-11-12T08:00:00.000Z", botId: LEAD_BOT, ...pick("c1"), input: 1_000, output: 0, promptBytes: { stable: 4_000, volatile: 0 } },
  // Builders: by run, and one row of a builder with no run (its bound role).
  { at: "2026-11-03T09:05:00.000Z", botId: "builder-1", ...pick("a2"), run: "R01", input: 1_000, output: 200 },
  { at: "2026-11-03T09:06:00.000Z", botId: "builder-1", ...pick("a2"), run: "R01", input: 500, output: 100 },
  { at: "2026-11-04T09:05:00.000Z", botId: "builder-1", ...pick("b2"), run: "R06", input: 3_000, output: 1_000 },
  { at: "2026-11-04T09:15:00.000Z", botId: "builder-1", ...pick("c1"), run: "R07", input: 2_000, output: 0 },
  { at: "2026-11-05T15:00:00.000Z", botId: "builder-2", ...pick("a2"), input: 400, output: 100 },
  { at: "2026-11-04T10:05:00.000Z", botId: "verifier-1", ...pick("b1"), run: "R09", input: 600, output: 100 },
  // No role: an unbound bot's own turn, and the run of an explicit pick.
  { at: "2026-11-06T08:00:00.000Z", botId: "loose-bot", ...pick("a1"), input: 300, output: 0 },
  { at: "2026-11-06T09:05:00.000Z", botId: "loose-bot", ...pick("b2"), run: "R15", input: 800, output: 200 },
];

function pick(key: Key): { instanceId: string; model: string } {
  return { instanceId: POOL[key].instanceId, model: POOL[key].model };
}

const candidate = (key: Key, rank: number): Candidate => ({
  key: { ...pick(key), variant: "" }, vendor: POOL[key].vendor, tier: POOL[key].tier, rank, verified: true, headroom: "ample", priceBasis: "unknown", reasons: [],
});

export interface ReportFixture {
  /** Run ids by spec name (R01 to R30, P1, P2). */
  ids: Record<string, string>;
  /** Route decision ids by the spec name of their run. */
  decisionIds: Record<string, string>;
  usage: UsageRow[];
}

/** Writes hattera.db into `dataDir` and returns the usage rows that go with
 * it (the caller books them where its reader looks). */
export function buildReportFixture(dataDir: string): ReportFixture {
  let clock = 0;
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", now: () => new Date(FIRST_BOOT) });
  try {
    const { db } = hdb;
    // The first boot is the window's default start; set it before the runs.
    db.prepare("UPDATE boots SET started_at = ?").run(FIRST_BOOT);
    db.prepare("UPDATE pool_meta SET tiers_json = ? WHERE id = 1").run(JSON.stringify(TIERS));
    const insertEntry = db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES (?, ?, '', ?, ?, 'owner', 'owner', 'in_pool', 'host', 1, 'seed', 1)`);
    for (const entry of Object.values(POOL)) insertEntry.run(entry.instanceId, entry.model, entry.vendor, entry.tier);
    const bind = db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES (?, ?, 1)");
    for (const [bot, role] of BOT_ROLES) bind.run(role, bot);
    const observe = db.prepare("INSERT INTO quota_observations (account, window, used_percent, resets_at, source, detail, observed_at) VALUES (?, 'limit', NULL, NULL, 'limit_error', 'limit', ?)");
    for (const at of LIMIT_ERRORS) observe.run("inst-b", Date.parse(at));

    // Each run is created at its spec's time; its transitions follow a
    // millisecond apart.
    const runs = createRunStore(hdb, () => clock++);
    const decisions = createRouteDecisionStore(hdb);
    const ids: Record<string, string> = {};
    const decisionIds: Record<string, string> = {};
    for (const spec of SPECS) {
      clock = Date.parse(spec.at);
      const chosen = POOL[spec.key];
      let decisionId: string | undefined;
      if (spec.decision && spec.role) {
        const draft: RouteDecisionDraft = {
          roleId: spec.role,
          requestedBy: { kind: "lead", botId: LEAD_BOT },
          profile: {},
          constraints: {},
          policy: { roleId: spec.role, defaultTier: "mid", allowedTiers: TIERS, highRiskTiers: [], diversity: [], required: {}, source: "seed", updatedAt: 1 },
          poolVersion: 1,
          quotaSnapshotAt: null,
          candidates: spec.decision.override ? [candidate(spec.decision.top, 1), candidate(spec.key, 2)] : [candidate(spec.key, 1)],
          excluded: [],
          chosen: { ...pick(spec.key), variant: "", vendor: chosen.vendor, tier: chosen.tier },
          chosenBy: spec.decision.override ? "lead-override" : "router-top",
          reason: spec.decision.override ?? null,
          concerns: spec.decision.override ? ["override"] : [],
          decidedAt: clock,
        };
        decisionId = decisions.record(draft).id;
        decisionIds[spec.name] = decisionId;
      }
      const run: Run = runs.create({
        kind: "delegation",
        requested: pick(spec.key),
        selectionSource: spec.source ?? "router_top",
        botId: spec.bot,
        ...(spec.role ? { roleId: spec.role } : {}),
        threadId: `thread-${spec.name}`,
        ...(decisionId ? { routeDecisionId: decisionId } : {}),
        ...(spec.reason ? { reason: spec.reason } : {}),
        ...(spec.previous ? { previousRunId: ids[spec.previous] } : {}),
      });
      ids[spec.name] = run.id;
      finish(runs, run.id, spec.outcome);
    }
    return {
      ids,
      decisionIds,
      usage: USAGE.map(({ run, at, ...row }) => ({
        ...row, at, botName: row.botId, threadId: `thread-${row.botId}`, driverKind: "fake-driver", costUsd: null, trigger: { kind: "owner" },
        ...(run ? { runId: ids[run] } : {}),
      })),
    };
  } finally {
    hdb.close();
  }
}

function finish(runs: ReturnType<typeof createRunStore>, id: string, outcome: Outcome): void {
  if (outcome === "queued") return;
  if (outcome === "cancelled") {
    runs.transition(id, "cancelled", { reason: "the owner stopped it" });
    return;
  }
  runs.transition(id, "running", { reason: "dispatched" });
  if (outcome === "running") return;
  if (outcome === "done" || outcome === "partial" || outcome === "unstructured") {
    runs.transition(id, "succeeded", { result: { status: outcome, summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] } });
  } else if (outcome === "worker_reported") {
    runs.transition(id, "failed", { failureClass: "worker_reported", result: { status: "failed", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] } });
  } else {
    runs.transition(id, "failed", { failureClass: outcome.slice("fail:".length) });
  }
}

const sel = (key: Key) => ({ ...pick(key), variant: "", tier: POOL[key].tier });

/** The expected report over WINDOW, counted by hand from SPECS, LIMIT_ERRORS
 * and USAGE. */
export function expectedReport({ ids, decisionIds }: Pick<ReportFixture, "ids" | "decisionIds">): RoutingReportResponse {
  const at = (name: string) => Date.parse(SPECS.find((spec) => spec.name === name)!.at);
  return {
    window: { since: WINDOW.since, until: WINDOW.until, sinceSource: "given" },
    tiers: TIERS,
    premiumTier: "top",
    leadBots: [LEAD_BOT],
    // Five lead turns in the window, four with bytes: (8,000 + 8,000 +
    // 12,000 + 4,000) / 4 = 8,000 bytes, 2,000 tokens.
    leadPrefix: { leadTurns: 5, turnsWithPromptBytes: 4, meanStableBytes: 8_000, meanStableTokens: 2_000 },
    // 30 runs; R05, R08, R19 and R20 redo earlier work.
    delegations: { runs: 30, briefs: 26 },
    // Limit errors 3 and 1; quota failures R04, R14, then R18, R19.
    limits: [
      { week: "2026-11-02", quotaLimitErrors: 3, quotaFailedRuns: 2 },
      { week: "2026-11-09", quotaLimitErrors: 1, quotaFailedRuns: 2 },
    ],
    runsByRoleTier: [
      { roleId: "builder", tier: "low", runs: 1, succeeded: 1, failed: 0, other: 0 }, // R20
      // R01 R02 R03 R05 R08 R16 R17 succeeded; R04 R18 R19 failed; R22 queued.
      { roleId: "builder", tier: "mid", runs: 11, succeeded: 7, failed: 3, other: 1 },
      { roleId: "builder", tier: "top", runs: 3, succeeded: 1, failed: 1, other: 1 }, // R06, R07, R21
      // R12 R13 R26 R27 succeeded; R14 failed; R28 cancelled.
      { roleId: "mechanical", tier: "low", runs: 6, succeeded: 4, failed: 1, other: 1 },
      { roleId: "verifier", tier: "mid", runs: 5, succeeded: 4, failed: 1, other: 0 }, // R24 failed
      { roleId: "verifier", tier: "top", runs: 1, succeeded: 1, failed: 0, other: 0 }, // R11
      { roleId: null, tier: "low", runs: 1, succeeded: 1, failed: 0, other: 0 }, // R30
      { roleId: null, tier: "top", runs: 2, succeeded: 1, failed: 1, other: 0 }, // R15, R29
    ],
    premiumRuns: [
      { runId: ids.R06!, roleId: "builder", botId: "builder-1", selection: sel("b2"), selectionSource: "lead", reason: "large refactor across modules", createdAt: at("R06"), status: "succeeded", failureClass: null, resultStatus: "done" },
      { runId: ids.R07!, roleId: "builder", botId: "builder-1", selection: sel("c1"), selectionSource: "lead", reason: "needs the long context", createdAt: at("R07"), status: "failed", failureClass: "worker_reported", resultStatus: "failed" },
      { runId: ids.R11!, roleId: "verifier", botId: "verifier-1", selection: sel("c1"), selectionSource: "lead", reason: "high-risk auth change", createdAt: at("R11"), status: "succeeded", failureClass: null, resultStatus: "done" },
      { runId: ids.R15!, roleId: null, botId: "loose-bot", selection: sel("b2"), selectionSource: "lead", reason: "owner asked for the strongest model", createdAt: at("R15"), status: "succeeded", failureClass: null, resultStatus: "done" },
      { runId: ids.R21!, roleId: "builder", botId: "builder-1", selection: sel("b2"), selectionSource: "lead", reason: "security-sensitive migration", createdAt: at("R21"), status: "running", failureClass: null, resultStatus: null },
      { runId: ids.R29!, roleId: null, botId: "loose-bot", selection: sel("c1"), selectionSource: "lead", reason: "try the other engine", createdAt: at("R29"), status: "failed", failureClass: "auth", resultStatus: null },
    ],
    overrides: {
      // Every builder, verifier and mechanical run in the window: 15 + 6 + 6.
      decisions: 27,
      overridden: [
        { decisionId: expectDecision("R06"), roleId: "builder", decidedAt: at("R06"), chosen: sel("b2"), top: sel("a2"), reason: "large refactor across modules", runId: ids.R06!, outcome: { status: "succeeded", failureClass: null, resultStatus: "done" } },
        { decisionId: expectDecision("R07"), roleId: "builder", decidedAt: at("R07"), chosen: sel("c1"), top: sel("a2"), reason: "needs the long context", runId: ids.R07!, outcome: { status: "failed", failureClass: "worker_reported", resultStatus: "failed" } },
        { decisionId: expectDecision("R11"), roleId: "verifier", decidedAt: at("R11"), chosen: sel("c1"), top: sel("b1"), reason: "high-risk auth change", runId: ids.R11!, outcome: { status: "succeeded", failureClass: null, resultStatus: "done" } },
        { decisionId: expectDecision("R21"), roleId: "builder", decidedAt: at("R21"), chosen: sel("b2"), top: sel("a2"), reason: "security-sensitive migration", runId: ids.R21!, outcome: { status: "running", failureClass: null, resultStatus: null } },
        { decisionId: expectDecision("R25"), roleId: "verifier", decidedAt: at("R25"), chosen: sel("a2"), top: sel("b1"), reason: "different vendor from the builder", runId: ids.R25!, outcome: { status: "succeeded", failureClass: null, resultStatus: "done" } },
      ],
    },
    vendorShare: [
      // R01 twice and builder-2's own turn on vendor-v1 (2,300 tokens); R07
      // on the unnamed vendor (2,000); R06 on vendor-v2 (4,000).
      { roleId: "builder", total: { turns: 5, tokens: 8_300 }, vendors: [
        { vendor: "vendor-v1", turns: 3, input: 1_900, output: 400, cachedInput: 0, tokens: 2_300, turnShare: 3 / 5, tokenShare: 2_300 / 8_300 },
        { vendor: null, turns: 1, input: 2_000, output: 0, cachedInput: 0, tokens: 2_000, turnShare: 1 / 5, tokenShare: 2_000 / 8_300 },
        { vendor: "vendor-v2", turns: 1, input: 3_000, output: 1_000, cachedInput: 0, tokens: 4_000, turnShare: 1 / 5, tokenShare: 4_000 / 8_300 },
      ] },
      { roleId: "lead", total: { turns: 5, tokens: 7_500 }, vendors: [
        { vendor: "vendor-v2", turns: 4, input: 5_000, output: 1_500, cachedInput: 0, tokens: 6_500, turnShare: 4 / 5, tokenShare: 6_500 / 7_500 },
        { vendor: null, turns: 1, input: 1_000, output: 0, cachedInput: 0, tokens: 1_000, turnShare: 1 / 5, tokenShare: 1_000 / 7_500 },
      ] },
      { roleId: null, total: { turns: 2, tokens: 1_300 }, vendors: [
        { vendor: "vendor-v1", turns: 1, input: 300, output: 0, cachedInput: 0, tokens: 300, turnShare: 1 / 2, tokenShare: 300 / 1_300 },
        { vendor: "vendor-v2", turns: 1, input: 800, output: 200, cachedInput: 0, tokens: 1_000, turnShare: 1 / 2, tokenShare: 1_000 / 1_300 },
      ] },
      { roleId: "verifier", total: { turns: 1, tokens: 700 }, vendors: [
        { vendor: "vendor-v2", turns: 1, input: 600, output: 100, cachedInput: 0, tokens: 700, turnShare: 1, tokenShare: 1 },
      ] },
    ],
    workerSuccess: {
      // 26 briefs; R21 and R22 have not ended; done first: R01 R02 R06 R09
      // R10 R11 R12 R15 R16 R17 R23 R25 R26 R27 R30.
      briefs: 26, finished: 24, firstTryDone: 15, rate: 15 / 24,
      byRole: [
        { roleId: "builder", briefs: 11, finished: 9, firstTryDone: 5, rate: 5 / 9 },
        { roleId: "mechanical", briefs: 6, finished: 6, firstTryDone: 3, rate: 3 / 6 },
        { roleId: "verifier", briefs: 6, finished: 6, firstTryDone: 5, rate: 5 / 6 },
        { roleId: null, briefs: 3, finished: 3, firstTryDone: 2, rate: 2 / 3 },
      ],
    },
  };

  function expectDecision(name: string): string {
    return decisionIds[name] ?? `no decision for ${name}`;
  }
}
