// A hand-made hattera.db for the routing report (P1-25): 30 runs in a
// two-week window and two before it, their route decisions, quota limit
// errors, bot roles, a pool with two vendors and one the catalog does not
// name, and usage rows. EXPECTED is the table every figure must match,
// counted by hand from the list below (the comments carry the count).
//
// Room turns (milestone M1b-C) come after that window, in ROOM_WINDOW, so
// none of the figures above moves: rows from before 1b-06 (no turn text
// bytes, no stable hash), then rows from 1b-06 on, in threads of each kind.
// EXPECTED_ROOM_TURNS is their table, counted by hand the same way.
//
// Assurance routing (section 7) comes last, in ASSURANCE_WINDOW: delegated
// runs in two projects and none, at each risk level, with review chains,
// their review and rework runs, findings with their fates, low-risk
// sampling decisions at two rates, fixes and the owner's wrong marks, and
// priced usage rows. EXPECTED_ASSURANCE is their table, counted by hand.
// Over WINDOW the assurance section reads the older runs only:
// windowAssurance() is that table.
//
// Engines, models, vendors and tiers are neutral placeholders; the tier
// names are not the seed's, to show the report takes them from the pool.
import type { UsageRow } from "../usage-ledger.ts";
import { openHdb } from "../hdb/open.ts";
import { createRouteDecisionStore } from "../routing/route-decisions.ts";
import type { Candidate, RouteDecisionDraft } from "../routing/router.ts";
import { createRunStore, type Run, type SelectionSource } from "../routing/runs.ts";
import { createRoomThreads } from "../routing/room-threads.ts";
import type { ReportAssurance, ReportChainEnds, ReportFindings, ReportModelRecordRow, ReportRoomTurns, ReportSpend, RoomThreadKind, RoutingReportResponse } from "../../shared/routing.ts";
import type { RunRisk } from "../routing/risk.ts";
import { emptyDurability } from "./durability-report-fixture.ts";
import { DOING_ASSURANCE } from "../routing/assurance.ts";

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
/** When this database began keeping test results with a run (0094). */
export const TESTS_KEPT_SINCE = Date.parse("2026-10-02T00:00:00.000Z");
/** When it began to keep what judged the work, and each turn's model (0101). */
export const OWN_CHECKS_SEEN_SINCE = Date.parse("2026-10-03T00:00:00.000Z");
export const WINDOW = { since: Date.parse("2026-11-02T00:00:00.000Z"), until: Date.parse("2026-11-16T00:00:00.000Z") };
/** The room turns' window, after WINDOW. */
export const ROOM_WINDOW = { since: Date.parse("2026-11-16T00:00:01.000Z"), until: Date.parse("2026-11-30T00:00:00.000Z") };
/** The assurance runs' window, after ROOM_WINDOW. */
export const ASSURANCE_WINDOW = { since: Date.parse("2026-12-01T00:00:00.000Z"), until: Date.parse("2026-12-15T00:00:00.000Z") };
/** The low-risk sampling rate the owner set last (the report shows the
 * rate in force). */
export const ASSURANCE_RATE = 0.2;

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

type UsageInput = Pick<UsageRow, "botId" | "instanceId" | "model" | "input" | "output" | "promptBytes"> & { at: string; run?: string; thread?: string; cachedInput?: number; costUsd?: number | null };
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

/** Room threads and their room_threads rows; `room-overview` has none, so
 * it is an overview. */
const ROOM_THREADS: Array<{ threadId: string; kind: Exclude<RoomThreadKind, "overview"> }> = [
  { threadId: "room-task", kind: "task" },
  { threadId: "room-decision", kind: "decision" },
  { threadId: "room-question", kind: "question" },
];

/** Room turn usage rows. `room: true` gives the row a room_turn run in its
 * thread; RT15 has none (its run could not start) but recorded the turn
 * text's bytes, which only a room turn writes. */
type RoomUsage = { name: string; at: string; bot: string; thread: string; room: boolean; promptBytes?: NonNullable<UsageRow["promptBytes"]> };
const bytes = (stable: number, volatile: number, turn?: number, stableHash?: string) =>
  ({ stable, volatile, ...(turn === undefined ? {} : { turn }), ...(stableHash ? { stableHash } : {}) });
const hash = (digit: string) => digit.repeat(16);
const ROOM_USAGE: RoomUsage[] = [
  // Before 1b-06: stable and volatile only, or nothing.
  { name: "RT01", at: "2026-11-17T09:00:00.000Z", bot: "room-a", thread: "room-overview", room: true, promptBytes: bytes(6_000, 200) },
  { name: "RT02", at: "2026-11-17T09:10:00.000Z", bot: "room-a", thread: "room-task", room: true, promptBytes: bytes(6_000, 200) },
  { name: "RT03", at: "2026-11-17T09:20:00.000Z", bot: "room-b", thread: "room-question", room: true },
  // From 1b-06 on. Overview: room-a three times (the third with a new
  // stable half), room-b once.
  { name: "RT04", at: "2026-11-24T09:00:00.000Z", bot: "room-a", thread: "room-overview", room: true, promptBytes: bytes(6_000, 300, 14_000, hash("1")) },
  { name: "RT05", at: "2026-11-24T09:10:00.000Z", bot: "room-a", thread: "room-overview", room: true, promptBytes: bytes(6_000, 300, 15_000, hash("1")) },
  { name: "RT06", at: "2026-11-24T09:20:00.000Z", bot: "room-a", thread: "room-overview", room: true, promptBytes: bytes(6_100, 300, 16_000, hash("2")) },
  { name: "RT07", at: "2026-11-24T09:30:00.000Z", bot: "room-b", thread: "room-overview", room: true, promptBytes: bytes(5_000, 100, 13_000, hash("3")) },
  // Task: room-a four times (the card changed before the fourth), room-b once.
  { name: "RT08", at: "2026-11-25T09:00:00.000Z", bot: "room-a", thread: "room-task", room: true, promptBytes: bytes(5_500, 200, 4_000, hash("4")) },
  { name: "RT09", at: "2026-11-25T09:10:00.000Z", bot: "room-a", thread: "room-task", room: true, promptBytes: bytes(5_500, 200, 4_500, hash("4")) },
  { name: "RT10", at: "2026-11-25T09:20:00.000Z", bot: "room-a", thread: "room-task", room: true, promptBytes: bytes(5_500, 200, 5_000, hash("4")) },
  { name: "RT11", at: "2026-11-25T09:30:00.000Z", bot: "room-a", thread: "room-task", room: true, promptBytes: bytes(5_600, 200, 6_000, hash("5")) },
  { name: "RT12", at: "2026-11-25T09:40:00.000Z", bot: "room-b", thread: "room-task", room: true, promptBytes: bytes(5_000, 100, 3_000, hash("6")) },
  // Decision: room-b twice, and room-a once without a run.
  { name: "RT13", at: "2026-11-26T09:00:00.000Z", bot: "room-b", thread: "room-decision", room: true, promptBytes: bytes(5_000, 100, 2_000, hash("7")) },
  { name: "RT14", at: "2026-11-26T09:10:00.000Z", bot: "room-b", thread: "room-decision", room: true, promptBytes: bytes(5_000, 100, 2_500, hash("7")) },
  { name: "RT15", at: "2026-11-26T09:20:00.000Z", bot: "room-a", thread: "room-decision", room: false, promptBytes: bytes(5_200, 100, 2_200, hash("8")) },
  // Not room turns: room-a's direct chat (no run, no turn text bytes).
  { name: "RT16", at: "2026-11-26T10:00:00.000Z", bot: "room-a", thread: "direct-room-a", room: false, promptBytes: bytes(3_000, 0) },
];

function pick(key: Key): { instanceId: string; model: string } {
  return { instanceId: POOL[key].instanceId, model: POOL[key].model };
}

const candidate = (key: Key, rank: number): Candidate => ({
  key: { ...pick(key), variant: "" }, vendor: POOL[key].vendor, level: null, tier: POOL[key].tier, rank, verified: true, headroom: "ample", priceBasis: "unknown", reasons: [],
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
    db.prepare("UPDATE migrations SET applied_at = ? WHERE number = 94").run(TESTS_KEPT_SINCE);
    db.prepare("UPDATE migrations SET applied_at = ? WHERE number = 101").run(OWN_CHECKS_SEEN_SINCE);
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
          policy: { roleId: spec.role, defaultTier: "mid", writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: TIERS, highRiskTiers: [], diversity: [], required: {}, source: "seed", updatedAt: 1 },
          poolVersion: 1,
          quotaSnapshotAt: null,
          candidates: spec.decision.override ? [candidate(spec.decision.top, 1), candidate(spec.key, 2)] : [candidate(spec.key, 1)],
          excluded: [],
          chosen: { ...pick(spec.key), variant: "", vendor: chosen.vendor, level: null, tier: chosen.tier },
          level: null, why: null,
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

    const threads = createRoomThreads(db, () => clock);
    for (const thread of ROOM_THREADS) {
      threads.insert({ ...thread, groupId: "room-1", card: thread.kind === "task" ? { brief: "b", doneCheck: "d", openQuestions: [] } : null, createdBy: "owner" });
    }
    const roomUsage: UsageInput[] = ROOM_USAGE.map((turn) => {
      clock = Date.parse(turn.at) - 60_000;
      if (turn.room) {
        const run = runs.create({ kind: "room_turn", requested: pick("a1"), selectionSource: "bot_default", botId: turn.bot, threadId: turn.thread });
        runs.transition(run.id, "running", { reason: "dispatched" });
        runs.transition(run.id, "succeeded");
        ids[turn.name] = run.id;
      }
      return { at: turn.at, botId: turn.bot, ...pick("a1"), input: 100, output: 10, thread: turn.thread, ...(turn.room ? { run: turn.name } : {}),
        ...(turn.promptBytes ? { promptBytes: turn.promptBytes } : {}) };
    });
    const assuranceUsage = buildAssurance(db, runs, ids, (at) => { clock = at; });
    return {
      ids,
      decisionIds,
      usage: [...USAGE, ...roomUsage, ...assuranceUsage].map(({ run, at, thread, ...row }) => ({
        ...row, at, botName: row.botId, threadId: thread ?? `thread-${row.botId}`, driverKind: "fake-driver", costUsd: row.costUsd ?? null, trigger: { kind: "owner" },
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
      { roleId: "builder", tier: "low", runs: 1, succeeded: 1, noVerdict: 0, failed: 0, other: 0 }, // R20
      // R01 R02 R03 R05 R08 R16 R17 succeeded; R04 R18 R19 failed; R22 queued.
      { roleId: "builder", tier: "mid", runs: 11, succeeded: 7, noVerdict: 0, failed: 3, other: 1 },
      { roleId: "builder", tier: "top", runs: 3, succeeded: 1, noVerdict: 0, failed: 1, other: 1 }, // R06, R07, R21
      // R12 R13 R26 R27 succeeded; R14 failed; R28 cancelled.
      { roleId: "mechanical", tier: "low", runs: 6, succeeded: 4, noVerdict: 0, failed: 1, other: 1 },
      { roleId: "verifier", tier: "mid", runs: 5, succeeded: 4, noVerdict: 0, failed: 1, other: 0 }, // R24 failed
      { roleId: "verifier", tier: "top", runs: 1, succeeded: 1, noVerdict: 0, failed: 0, other: 0 }, // R11
      { roleId: null, tier: "low", runs: 1, succeeded: 1, noVerdict: 0, failed: 0, other: 0 }, // R30
      { roleId: null, tier: "top", runs: 2, succeeded: 1, noVerdict: 0, failed: 1, other: 0 }, // R15, R29
    ],
    // R06, R07, R11, R15, R21 and R29 of the 30 delegated runs; no target set.
    premiumShare: { target: null, premiumRuns: 6, runs: 30, share: 0.2, recalibration: "not-built" },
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
    // Every room turn is after the window.
    roomTurns: emptyRoomTurns(),
    // No phase 2 record: the fixture predates P2-25.
    durability: emptyDurability(),
    assurance: windowAssurance(),
    // Nothing here was tested or reviewed and no engine reported a model, so
    // no run is a pass, whatever its status.
    modelRecord: {
      rows: [
        models("a1", "mechanical", { notChecked: 3, notCheckedWhy: { not_checked: 3 } }, "R12", "R27"), // R12 R26 R27
        models("a1", null, { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R30"),
        models("a2", "builder", { notChecked: 6, notCheckedWhy: { not_checked: 6 } }, "R01", "R17"), // R01 R02 R05 R08 R16 R17
        models("a2", "verifier", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R25"),
        models("b1", "builder", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R03"), // partial
        models("b1", "verifier", { notChecked: 3, notCheckedWhy: { not_checked: 3 } }, "R09", "R23"), // R09 R10 R23
        models("b2", null, { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R15"),
        models("b2", "builder", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R06"),
        models("c1", "builder", { workerFailed: 1 }, "R07"),
        models("c1", "verifier", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R11"),
        models("c2", "builder", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R20"),
        models("c2", "mechanical", { notChecked: 1, notCheckedWhy: { not_checked: 1 } }, "R13"),
      ].sort((a, b) => a.instanceId.localeCompare(b.instanceId) || a.requestedModel!.localeCompare(b.requestedModel!) || (a.roleId ?? "").localeCompare(b.roleId ?? "")),
      // R04 R14 R18 R19 quota, R24 a refused request, R28 cancelled, R29
      // signed out; R21 and R22 have not ended.
      underReview: 0, notCounted: 7, testsKeptSince: TESTS_KEPT_SINCE, ownChecksSeenSince: OWN_CHECKS_SEEN_SINCE,
    },
    workerSuccess: {
      // 26 briefs; R21 and R22 have not ended; done first: R01 R02 R06 R09
      // R10 R11 R12 R15 R16 R17 R23 R25 R26 R27 R30.
      briefs: 26, finished: 24, firstTryDone: 15, noVerdict: 0, rate: 15 / 24,
      byRole: [
        { roleId: "builder", briefs: 11, finished: 9, firstTryDone: 5, noVerdict: 0, rate: 5 / 9 },
        { roleId: "mechanical", briefs: 6, finished: 6, firstTryDone: 3, noVerdict: 0, rate: 3 / 6 },
        { roleId: "verifier", briefs: 6, finished: 6, firstTryDone: 5, noVerdict: 0, rate: 5 / 6 },
        { roleId: null, briefs: 3, finished: 3, firstTryDone: 2, noVerdict: 0, rate: 2 / 3 },
      ],
    },
  };

  function models(key: Key, roleId: string | null, counts: Partial<ReportModelRecordRow>, first: string, last = first): ReportModelRecordRow {
    return {
      instanceId: POOL[key].instanceId, reportedModel: null, requestedModel: POOL[key].model, variant: "", roleId, place: null,
      passed: 0, failed: 0, blocked: 0, notChecked: 0, notCheckedWhy: {}, workerFailed: 0, passedByReviewOnly: 0, firstAt: at(first), lastAt: at(last), ...counts,
    };
  }
  function expectDecision(name: string): string {
    return decisionIds[name] ?? `no decision for ${name}`;
  }
}

const noReuse = { pairs: 0, sameStable: 0, share: null, notMeasured: 0 };

/** The room turn section of a window with no room turn. */
export function emptyRoomTurns(): ReportRoomTurns {
  return {
    turns: 0, measured: 0, notMeasured: 0, reuse: noReuse,
    byKind: (["overview", "task", "decision", "question"] as const).map((kind) => ({ kind, turns: 0, measured: 0, notMeasured: 0, totalBytes: null, turnBytes: null, reuse: noReuse })),
  };
}

/** The room turn section over ROOM_WINDOW, counted by hand from ROOM_USAGE.
 * Total bytes are stable + volatile + turn text; median and p90 by nearest
 * rank (the value at rank ceil(n * 0.5) and ceil(n * 0.9) of n, ascending). */
export const EXPECTED_ROOM_TURNS: ReportRoomTurns = {
  // RT01 to RT15; RT01, RT02 and RT03 were written before 1b-06. RT16 is a
  // direct turn.
  turns: 15, measured: 12, notMeasured: 3,
  // The four kinds' pairs together: 6 measured, 4 the same, 2 with a turn
  // from before 1b-06.
  reuse: { pairs: 6, sameStable: 4, share: 4 / 6, notMeasured: 2 },
  byKind: [
    // RT01 (not measured), RT04 to RT07. Totals 18,100 20,300 21,300
    // 22,400: ranks 2 and 4. Pairs of room-a: RT01-RT04 not measured,
    // RT04-RT05 the same, RT05-RT06 not.
    { kind: "overview", turns: 5, measured: 4, notMeasured: 1, totalBytes: { median: 20_300, p90: 22_400 }, turnBytes: { median: 14_000, p90: 16_000 },
      reuse: { pairs: 2, sameStable: 1, share: 1 / 2, notMeasured: 1 } },
    // RT02 (not measured), RT08 to RT12. Totals 8,100 9,700 10,200 10,700
    // 11,800: ranks 3 and 5. Pairs of room-a: RT02-RT08 not measured,
    // RT08-RT09 and RT09-RT10 the same, RT10-RT11 not.
    { kind: "task", turns: 6, measured: 5, notMeasured: 1, totalBytes: { median: 10_200, p90: 11_800 }, turnBytes: { median: 4_500, p90: 6_000 },
      reuse: { pairs: 3, sameStable: 2, share: 2 / 3, notMeasured: 1 } },
    // RT13 to RT15. Totals 7,100 7,500 7,600: ranks 2 and 3. One pair,
    // room-b's, the same.
    { kind: "decision", turns: 3, measured: 3, notMeasured: 0, totalBytes: { median: 7_500, p90: 7_600 }, turnBytes: { median: 2_200, p90: 2_500 },
      reuse: { pairs: 1, sameStable: 1, share: 1, notMeasured: 0 } },
    // RT03 alone, before 1b-06 and with no prompt bytes at all.
    { kind: "question", turns: 1, measured: 0, notMeasured: 1, totalBytes: null, turnBytes: null, reuse: noReuse },
  ],
};

// ── Assurance routing (section 7), in ASSURANCE_WINDOW ──────────────────

const STAMP = { workspaceId: "ws-fixture", purpose: "slice" as const, branch: "hattera/x", headSha: "a".repeat(40), diff: { files: 1, added: 1, removed: 0 } };
const lead = (level: RunRisk["level"], reason: string): RunRisk => ({ level, source: "lead", reason, raisedAt: null, area: null });

interface AssuranceSpec {
  name: string;
  at: string;
  project?: string;
  risk?: RunRisk;
  /** done with a lasting change, done with none, or failed by the worker. */
  outcome: "lasting" | "done" | "failed";
  /** Another run's spec name: this one is a chain's review of it (parent),
   * or its rework (previous). */
  reviews?: string;
  reworks?: string;
  fixes?: string;
  sample?: { rate: number; sampled: boolean };
  /** A run on the reviewing role the lead asked for itself, outside any
   * chain (D7's manual QA): a lead-asked review. */
  askedReview?: true;
}

/** Runs in creation order. A1 to A10 are the lead's work; V* review and W*
 * rework runs are chain steps; Q* are reviews the lead asked for outside a
 * chain; A11 is a fix made after the window. */
const ASSURANCE_RUNS: AssuranceSpec[] = [
  { name: "A1", at: "2026-12-02T09:00:00.000Z", project: "alpha", outcome: "lasting" },
  { name: "V1", at: "2026-12-02T10:00:00.000Z", project: "alpha", outcome: "done", reviews: "A1" },
  { name: "A2", at: "2026-12-03T09:00:00.000Z", project: "alpha", risk: lead("high", "moves money"), outcome: "lasting" },
  { name: "V2", at: "2026-12-03T10:00:00.000Z", project: "alpha", outcome: "done", reviews: "A2" },
  { name: "W2", at: "2026-12-03T11:00:00.000Z", project: "alpha", risk: lead("high", "moves money"), outcome: "lasting", reworks: "A2" },
  { name: "V3", at: "2026-12-03T12:00:00.000Z", project: "alpha", outcome: "done", reviews: "W2" },
  { name: "A3", at: "2026-12-04T09:00:00.000Z", project: "alpha", risk: lead("low", "rename only"), outcome: "lasting", sample: { rate: 0.1, sampled: true } },
  { name: "V4", at: "2026-12-04T10:00:00.000Z", project: "alpha", outcome: "done", reviews: "A3" },
  { name: "W3", at: "2026-12-04T11:00:00.000Z", project: "alpha", risk: lead("low", "rename only"), outcome: "lasting", reworks: "A3" },
  { name: "V5", at: "2026-12-04T12:00:00.000Z", project: "alpha", outcome: "done", reviews: "W3" },
  { name: "A4", at: "2026-12-05T09:00:00.000Z", project: "alpha", risk: lead("low", "copy tweak"), outcome: "lasting", sample: { rate: 0.1, sampled: false } },
  { name: "A5", at: "2026-12-06T09:00:00.000Z", project: "beta", risk: lead("low", "docs only"), outcome: "lasting", sample: { rate: 0.2, sampled: false } },
  { name: "A6", at: "2026-12-07T09:00:00.000Z", project: "beta", risk: { level: "high", source: "area", reason: "declared area billing/**", raisedAt: "dispatch", area: "billing/**" }, outcome: "done" },
  { name: "V6", at: "2026-12-07T10:00:00.000Z", project: "beta", outcome: "done", reviews: "A6" },
  { name: "A7", at: "2026-12-08T09:00:00.000Z", project: "beta", outcome: "failed" },
  { name: "A8", at: "2026-12-09T09:00:00.000Z", outcome: "done", fixes: "A6" },
  { name: "A9", at: "2026-12-10T09:00:00.000Z", outcome: "lasting" },
  { name: "V7", at: "2026-12-10T10:00:00.000Z", outcome: "done", reviews: "A9" },
  // Q1 changed nothing (not delivered); Q2 left a lasting change (delivered).
  { name: "Q1", at: "2026-12-09T12:00:00.000Z", outcome: "done", askedReview: true },
  { name: "Q2", at: "2026-12-10T12:00:00.000Z", outcome: "lasting", askedReview: true },
  { name: "A10", at: "2026-12-11T09:00:00.000Z", risk: lead("low", "small fix"), outcome: "done", fixes: "W2" },
  // After the window: its fix of A1 is not counted.
  { name: "A11", at: "2026-12-20T09:00:00.000Z", outcome: "done", fixes: "A1" },
];

/** Chains, keyed by their executor (a run's own chain is keyed by it). */
const ASSURANCE_CHAINS: Array<{ executor: string; risk: RunRisk["level"]; state: "pending" | "passed" | "blocked" | "unreviewed"; sampled?: boolean; accepted?: "owner" | "lead-bot" }> = [
  { executor: "A1", risk: "normal", state: "passed" },
  { executor: "A2", risk: "high", state: "blocked", accepted: "owner" },
  { executor: "A3", risk: "low", state: "passed", sampled: true },
  { executor: "A6", risk: "high", state: "pending" },
  { executor: "A9", risk: "normal", state: "unreviewed", accepted: "lead-bot" },
];

/** Each review's verdict (none: it gave none), and its findings' fates. */
const ASSURANCE_REVIEWS: Array<{ review: string; chain: string; round: number; verdict: "approve" | "changes" | null; findings: Array<{ severity: "blocking" | "minor"; fate: "open" | "fixed" | "disputed" | "accepted-open"; breaks?: string }> }> = [
  { review: "V1", chain: "A1", round: 1, verdict: "approve", findings: [{ severity: "minor", fate: "open" }] },
  { review: "V2", chain: "A2", round: 1, verdict: "changes", findings: [{ severity: "blocking", fate: "fixed" }, { severity: "blocking", fate: "accepted-open" }] },
  // A finding whose quote of the brief was verified (A1, 0088).
  { review: "V3", chain: "A2", round: 2, verdict: "changes", findings: [{ severity: "blocking", fate: "accepted-open", breaks: "charges the card exactly once per order" }] },
  { review: "V4", chain: "A3", round: 1, verdict: "changes", findings: [{ severity: "blocking", fate: "fixed" }] },
  { review: "V5", chain: "A3", round: 2, verdict: "approve", findings: [] },
  { review: "V6", chain: "A6", round: 1, verdict: null, findings: [] },
  { review: "V7", chain: "A9", round: 1, verdict: null, findings: [] },
];

/** Priced usage rows of the window's runs, and the lead's own turn (no run:
 * no step). Costs are exact in binary, so the sums are exact. */
const ASSURANCE_USAGE: Array<{ run?: string; at: string; input: number; output: number; cachedInput?: number; costUsd: number | null }> = [
  { run: "A1", at: "2026-12-02T09:30:00.000Z", input: 1_000, output: 200, cachedInput: 300, costUsd: 0.5 },
  { run: "V1", at: "2026-12-02T10:30:00.000Z", input: 300, output: 30, costUsd: 0.125 },
  { run: "A2", at: "2026-12-03T09:30:00.000Z", input: 2_000, output: 400, costUsd: 1.25 },
  { run: "V2", at: "2026-12-03T10:30:00.000Z", input: 800, output: 100, costUsd: 0.375 },
  { run: "W2", at: "2026-12-03T11:30:00.000Z", input: 1_500, output: 300, costUsd: null },
  { run: "V3", at: "2026-12-03T12:30:00.000Z", input: 700, output: 100, costUsd: 0.25 },
  { run: "A3", at: "2026-12-04T09:30:00.000Z", input: 400, output: 50, costUsd: 0.25 },
  { run: "V4", at: "2026-12-04T10:30:00.000Z", input: 600, output: 80, costUsd: 0.25 },
  { run: "W3", at: "2026-12-04T11:30:00.000Z", input: 900, output: 90, costUsd: 0.5 },
  { run: "V5", at: "2026-12-04T12:30:00.000Z", input: 500, output: 50, costUsd: 0.125 },
  { run: "Q1", at: "2026-12-09T12:30:00.000Z", input: 200, output: 20, costUsd: 0.0625 },
  { at: "2026-12-05T08:00:00.000Z", input: 5_000, output: 500, costUsd: 2 },
];

/** Writes the assurance runs and records; returns their usage rows. The
 * owner marks A2 and A5 wrong in the window. */
function buildAssurance(db: ReturnType<typeof openHdb>["db"], runs: ReturnType<typeof createRunStore>, ids: Record<string, string>, setClock: (at: number) => void): UsageInput[] {
  for (const spec of ASSURANCE_RUNS) {
    setClock(Date.parse(spec.at));
    const run = runs.create({
      kind: "delegation", requested: pick("a2"), selectionSource: "router_top", botId: spec.reviews || spec.askedReview ? "verifier-1" : "builder-1", roleId: spec.reviews || spec.askedReview ? "verifier" : "builder",
      threadId: `thread-${spec.name}`, ...(spec.project ? { project: spec.project } : {}), ...(spec.risk ? { risk: spec.risk } : {}),
      ...(spec.reviews ? { parentRunId: ids[spec.reviews]! } : {}), ...(spec.reworks ? { previousRunId: ids[spec.reworks]! } : {}),
      ...(spec.fixes ? { fixesRunId: ids[spec.fixes]! } : {}),
    });
    ids[spec.name] = run.id;
    runs.transition(run.id, "running", { reason: "dispatched" });
    const result = { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [], ...(spec.outcome === "lasting" ? { workspace: STAMP } : {}) };
    if (spec.outcome === "failed") runs.transition(run.id, "failed", { failureClass: "worker_reported", result: { ...result, status: "failed" } });
    else runs.transition(run.id, "succeeded", { result });
    if (spec.sample) runs.recordSample(run.id, spec.sample);
  }
  const at = (name: string) => Date.parse(ASSURANCE_RUNS.find((spec) => spec.name === name)!.at);
  for (const chain of ASSURANCE_CHAINS) {
    const id = ids[chain.executor]!;
    const ended = chain.state === "pending" ? null : at(chain.executor) + 5 * 3_600_000;
    db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, accepted_reason, accepted_by, accepted_at, created_at, updated_at, ended_at, sampled)
      VALUES (?, ?, ?, 1, 'preferred', 1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, id, chain.risk, chain.state, id, chain.accepted ? "accepted" : null, chain.accepted ?? null,
      chain.accepted ? ended : null, at(chain.executor) + 1, at(chain.executor) + 1, ended, chain.sampled ? 1 : 0);
  }
  for (const spec of ASSURANCE_RUNS.filter((item) => item.reworks)) {
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at) VALUES (?, ?, 'rework', 1, ?, ?)").run(ids[spec.name]!, ids[spec.reworks!]!, ids[spec.reworks!]!, at(spec.name));
  }
  let finding = 0;
  for (const review of ASSURANCE_REVIEWS) {
    const spec = ASSURANCE_RUNS.find((item) => item.name === review.review)!;
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, verdict, created_at) VALUES (?, ?, 'review', ?, ?, ?, ?)")
      .run(ids[review.review]!, ids[review.chain]!, review.round, ids[spec.reviews!]!, review.verdict, at(review.review));
    for (const found of review.findings) {
      db.prepare(`INSERT INTO review_findings (id, chain_id, review_run_id, reviewed_run_id, round, severity, reviewer_severity, text, evidence, breaks, breaks_verified, fate, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'a finding', 'a.ts:1', ?, ?, ?, ?, ?)`).run(`finding-${++finding}`, ids[review.chain]!, ids[review.review]!, ids[spec.reviews!]!, review.round, found.severity, found.severity,
        found.breaks ?? null, found.breaks ? 1 : 0, found.fate, at(review.review), at(review.review));
      // A break a later review answered fixed, as its own row (A1).
      if (found.breaks) {
        db.prepare("INSERT INTO review_answers (id, finding_id, kind, run_id, review_run_id, evidence, by, created_at) VALUES (?, ?, 'fixed', ?, ?, 'test passes', 'review', ?)")
          .run(`answer-${finding}`, `finding-${finding}`, ids[spec.reviews!]!, ids[review.review]!, at(review.review));
      }
    }
  }
  setClock(Date.parse("2026-12-12T09:00:00.000Z"));
  runs.markWrong(ids.A2!, "charged twice on retry");
  runs.markWrong(ids.A5!, "the docs name the wrong flag");
  // A mark the owner took back is no escape.
  runs.markWrong(ids.A8!, "looked wrong at first");
  runs.markWrong(ids.A8!, null);
  db.prepare("UPDATE pool_meta SET low_risk_sample_rate = ? WHERE id = 1").run(ASSURANCE_RATE);
  return ASSURANCE_USAGE.map((row) => ({ at: row.at, botId: row.run ? "builder-1" : LEAD_BOT, ...pick("a2"), input: row.input, output: row.output,
    ...(row.cachedInput ? { cachedInput: row.cachedInput } : {}), costUsd: row.costUsd, ...(row.run ? { run: row.run } : {}) }));
}

const spend = (turns: number, input: number, output: number, costUsd: number, unpricedTurns = 0, cachedInput = 0): ReportSpend => ({ turns, input, output, cachedInput, costUsd, unpricedTurns });
const noSpend = () => spend(0, 0, 0, 0);
const ends = (counts: Partial<ReportChainEnds> = {}): ReportChainEnds => ({ chains: 0, pending: 0, passed: 0, blocked: 0, unreviewed: 0, acceptedByLead: 0, acceptedByOwner: 0, ...counts });
const findings = (counts: Partial<Omit<ReportFindings, "fates">> & { fates?: Partial<ReportFindings["fates"]> } = {}): ReportFindings => ({
  reviews: 0, findings: 0, blocking: 0, minor: 0, breaksBrief: 0, breaksFixedByAnswer: 0, perReview: null, ...counts, fates: { open: 0, fixed: 0, disputed: 0, acceptedOpen: 0, ...counts.fates },
});
const level = (risk: RunRisk["level"], runs: number, share: number | null, counts: { lead?: number; area?: number; default?: number; withReason?: number; escaped?: number } = {}) => ({
  risk, runs, share, sources: { lead: counts.lead ?? 0, area: counts.area ?? 0, checks: 0, owner: 0, default: counts.default ?? 0 }, withReason: counts.withReason ?? 0, escaped: counts.escaped ?? 0,
});

/** The assurance section over WINDOW: its 30 delegated runs are all normal
 * from the default, none in a project; no chain, no fix, no sample. */
export function windowAssurance(): ReportAssurance {
  return {
    // R01 twice, R06, R07, R09 and R15 booked usage; no row is priced.
    // R09 is a verifier run the lead asked for outside any chain: a
    // lead-asked review, its own step.
    spend: {
      byStep: [{ step: "executor", ...spend(5, 7_300, 1_500, 0, 5) }, { step: "review", ...noSpend() }, { step: "rework", ...noSpend() }, { step: "lead-asked review", ...spend(1, 600, 100, 0, 1) }],
      byStepAndRisk: [{ step: "executor", risk: "normal", ...spend(5, 7_300, 1_500, 0, 5) }, { step: "lead-asked review", risk: "normal", ...spend(1, 600, 100, 0, 1) }],
    },
    reviews: (["low", "normal", "high"] as const).map((risk) => ({ risk, ends: ends(), ...findings() })),
    riskShares: [{ project: null, runs: 30, levels: [level("low", 0, 0), level("normal", 30, 1, { default: 30 }), level("high", 0, 0)], lowReasons: { shown: [], more: 0 } }],
    // Delivered: 13 of the 18 done runs (R01 R02 R05 R06 R08 R12 R15 R16
    // R17 R20 R26 R27 R30); R03's partial left no change, and the verifier
    // runs R09 R10 R11 R23 R25 are lead-asked reviews that changed nothing.
    escapes: [
      { risk: "low", delivered: 0, escaped: 0, byFix: 0, byOwner: 0, rate: null },
      { risk: "normal", delivered: 13, escaped: 0, byFix: 0, byOwner: 0, rate: 0 },
      { risk: "high", delivered: 0, escaped: 0, byFix: 0, byOwner: 0, rate: null },
    ],
    sampling: { rate: ASSURANCE_RATE, decided: 0, sampled: 0, byRate: [], ends: ends(), skipped: 0, findings: findings(), spend: noSpend() },
  };
}

/** The assurance section over ASSURANCE_WINDOW, counted by hand from
 * ASSURANCE_RUNS, ASSURANCE_CHAINS, ASSURANCE_REVIEWS and ASSURANCE_USAGE. */
export function expectedAssurance(ids: Record<string, string>): ReportAssurance {
  const created = (name: string) => Date.parse(ASSURANCE_RUNS.find((spec) => spec.name === name)!.at);
  return {
    spend: {
      // Executors A1 A2 A3; reviews V1 to V5; reworks W2 (unpriced) and W3.
      // The lead's own turn has no run: no step.
      byStep: [
        { step: "executor", ...spend(3, 3_400, 650, 2, 0, 300) },
        { step: "review", ...spend(5, 2_900, 360, 1.125) },
        { step: "rework", ...spend(2, 2_400, 390, 0.5, 1) },
        // Q1, the lead's own ask of the reviewing role; Q2 booked nothing.
        { step: "lead-asked review", ...spend(1, 200, 20, 0.0625) },
      ],
      // A chain step takes its chain's risk.
      byStepAndRisk: [
        { step: "executor", risk: "low", ...spend(1, 400, 50, 0.25) },
        { step: "executor", risk: "normal", ...spend(1, 1_000, 200, 0.5, 0, 300) },
        { step: "executor", risk: "high", ...spend(1, 2_000, 400, 1.25) },
        { step: "review", risk: "low", ...spend(2, 1_100, 130, 0.375) },
        { step: "review", risk: "normal", ...spend(1, 300, 30, 0.125) },
        { step: "review", risk: "high", ...spend(2, 1_500, 200, 0.625) },
        { step: "rework", risk: "low", ...spend(1, 900, 90, 0.5) },
        { step: "rework", risk: "high", ...spend(1, 1_500, 300, 0, 1) },
        { step: "lead-asked review", risk: "normal", ...spend(1, 200, 20, 0.0625) },
      ],
    },
    // Not the sampled chain of A3.
    reviews: [
      { risk: "low", ends: ends(), ...findings() },
      // A1 passed (V1: one minor note, open); A9 unreviewed (V7 gave no
      // verdict) and accepted by the lead.
      { risk: "normal", ends: ends({ chains: 2, passed: 1, unreviewed: 1, acceptedByLead: 1 }), ...findings({ reviews: 1, findings: 1, minor: 1, perReview: 1, fates: { open: 1 } }) },
      // A2 blocked after V2 and V3 and accepted by the owner (one fixed, two
      // accepted-open, one of them breaking the brief); A6 pending (V6 gave
      // no verdict yet).
      { risk: "high", ends: ends({ chains: 2, pending: 1, blocked: 1, acceptedByOwner: 1 }),
        ...findings({ reviews: 2, findings: 3, blocking: 3, breaksBrief: 1, breaksFixedByAnswer: 1, perReview: 1.5, fates: { fixed: 1, acceptedOpen: 2 } }) },
    ],
    riskShares: [
      // A1 normal, A2 high (escaped), A3 and A4 low.
      { project: "alpha", runs: 4, levels: [level("low", 2, 0.5, { lead: 2, withReason: 2 }), level("normal", 1, 0.25, { default: 1 }), level("high", 1, 0.25, { lead: 1, withReason: 1, escaped: 1 })],
        lowReasons: { shown: [{ runId: ids.A4!, reason: "copy tweak", createdAt: created("A4") }, { runId: ids.A3!, reason: "rename only", createdAt: created("A3") }], more: 0 } },
      // A5 low (escaped), A6 high from an area (escaped), A7 normal (failed).
      { project: "beta", runs: 3, levels: [level("low", 1, 1 / 3, { lead: 1, withReason: 1, escaped: 1 }), level("normal", 1, 1 / 3, { default: 1 }), level("high", 1, 1 / 3, { area: 1, withReason: 1, escaped: 1 })],
        lowReasons: { shown: [{ runId: ids.A5!, reason: "docs only", createdAt: created("A5") }], more: 0 } },
      // A8, A9, Q1 and Q2 normal, A10 low.
      { project: null, runs: 5, levels: [level("low", 1, 1 / 5, { lead: 1, withReason: 1 }), level("normal", 4, 4 / 5, { default: 4 }), level("high", 0, 0)],
        lowReasons: { shown: [{ runId: ids.A10!, reason: "small fix", createdAt: created("A10") }], more: 0 } },
    ],
    escapes: [
      // A3 A4 A5 A10 delivered; the owner marked A5.
      { risk: "low", delivered: 4, escaped: 1, byFix: 0, byOwner: 1, rate: 0.25 },
      // A1 A8 A9 Q2 (Q1 is a lead-asked review that changed nothing); A1's
      // fix (A11) came after the window, A8's mark was taken back.
      { risk: "normal", delivered: 4, escaped: 0, byFix: 0, byOwner: 0, rate: 0 },
      // A2: fixed through its rework W2 (A10) and marked by the owner, once;
      // A6: fixed by A8.
      { risk: "high", delivered: 2, escaped: 2, byFix: 2, byOwner: 1, rate: 1 },
    ],
    sampling: {
      rate: ASSURANCE_RATE,
      // A3 drawn and A4 not at 1 in 10, A5 not at 1 in 5.
      decided: 3, sampled: 1,
      byRate: [{ rate: 0.1, decided: 2, sampled: 1 }, { rate: 0.2, decided: 1, sampled: 0 }],
      ends: ends({ chains: 1, passed: 1 }),
      skipped: 0,
      // V4 found one blocking problem, fixed by W3; V5 approved.
      findings: findings({ reviews: 2, findings: 1, blocking: 1, perReview: 0.5, fates: { fixed: 1 } }),
      spend: spend(3, 2_000, 220, 0.875),
    },
  };
}
