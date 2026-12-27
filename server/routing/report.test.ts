// The routing report (P1-25) over a hand-made hattera.db with 30 runs in
// the window: every figure matches the table counted by hand in
// server/testing/routing-report-fixture.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { HDB_FILE_NAME } from "../hdb/open.ts";
import { closeStore, currentStore, openStore } from "../hdb/store.ts";
import {
  ASSURANCE_RATE, ASSURANCE_WINDOW, buildReportFixture, emptyRoomTurns, expectedAssurance, EXPECTED_ROOM_TURNS, expectedReport, FIRST_BOOT, LEAD_BOT, ROOM_WINDOW, WINDOW,
  type ReportFixture,
} from "../testing/routing-report-fixture.ts";
import { testClock } from "../testing/test-clock.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { computeRoutingReport, parseReportTime, readHdbRecords, reportWindow, roomTurnPromptSize, type HdbRecords } from "./report.ts";
import { startRoutingSpine, stopRoutingSpine } from "./spine.ts";

let fixture: ReportFixture;
let records: HdbRecords;

beforeAll(() => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-routing-report-"));
  fixture = buildReportFixture(dataDir);
  const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: true });
  try {
    records = readHdbRecords(db, { chiefBotIds: [LEAD_BOT] });
  } finally {
    db.close();
  }
});

const given = () => reportWindow(WINDOW, records.firstBootAt, WINDOW.until);

describe("the routing report on a fixture with 30 runs", () => {
  it("reads every run, decision and limit error, and the lead from the lead role's default", () => {
    // 32 delegated runs and 14 room turn runs, then the assurance window's
    // 22 delegated runs.
    expect(records.runs).toHaveLength(68);
    expect(records.runs.filter((run) => run.kind === "delegation")).toHaveLength(54);
    expect(records.decisions.size).toBe(29);
    expect(records.threadKinds).toEqual(new Map([["room-task", "task"], ["room-decision", "decision"], ["room-question", "question"]]));
    expect(records.limitErrors).toHaveLength(5);
    expect(records.leadBots).toEqual([LEAD_BOT]);
    expect(records.firstBootAt).toBe(FIRST_BOOT);
  });

  it("matches the expected table, figure by figure", () => {
    const report = computeRoutingReport(records, fixture.usage, given());
    const expected = expectedReport(fixture);
    // Section by section first, so a failure names the figure.
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) expect(report[key], key).toEqual(expected[key]);
    expect(report).toEqual(expected);
  });

  it("starts at the boot routing first ran in, not at an earlier one of the store alone", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-report-first-"));
    let clock = 1_000;
    const store = () => openStore({ dataDir, appVersion: "9.9.9", now: () => clock, timerAlarm: testClock().alarm });
    const firstBootAt = () => readHdbRecords(currentStore()!.hdb.db, { chiefBotIds: [] }).firstBootAt;
    try {
      store();
      expect(firstBootAt()).toBeNull();
      closeStore();
      clock = 2_000;
      startRoutingSpine({ store: store(), dataDir, now: () => clock });
      expect(firstBootAt()).toBe(2_000);
      stopRoutingSpine();
      closeStore();
      clock = 3_000;
      store();
      expect(firstBootAt()).toBe(2_000);
    } finally {
      stopRoutingSpine();
      closeStore();
    }
  });

  it("states its window: the given start, else the first boot, else none", () => {
    expect(given()).toEqual({ since: WINDOW.since, until: WINDOW.until, sinceSource: "given" });
    expect(reportWindow({}, FIRST_BOOT, 5)).toEqual({ since: FIRST_BOOT, until: 5, sinceSource: "first_boot" });
    expect(reportWindow({}, null, 5)).toEqual({ since: null, until: 5, sinceSource: "none" });
    // From the first boot, the two runs before the window count too.
    const all = computeRoutingReport(records, fixture.usage, reportWindow({ until: WINDOW.until }, records.firstBootAt, 0));
    expect(all.delegations).toEqual({ runs: 32, briefs: 28 });
    expect(all.overrides.overridden).toHaveLength(6);
  });

  it("a lead named by the caller replaces the lead role's bots", () => {
    const report = computeRoutingReport(records, fixture.usage, given(), { leadBots: ["loose-bot"] });
    expect(report.leadBots).toEqual(["loose-bot"]);
    expect(report.leadPrefix).toEqual({ leadTurns: 2, turnsWithPromptBytes: 0, meanStableBytes: null, meanStableTokens: null });
    // Its own turn (no run) is the lead's now; the former lead's turns have
    // no run and no bound role, so they serve no role.
    expect(report.vendorShare.find((role) => role.roleId === "lead")?.total).toEqual({ turns: 1, tokens: 300 });
    expect(report.vendorShare.find((role) => role.roleId === null)?.total).toEqual({ turns: 6, tokens: 8_500 });
  });

  it("a run whose work changed its own checks is no first-try success and no succeeded run until an independent review passed", () => {
    const base = computeRoutingReport(records, fixture.usage, given());
    const done = records.runs.find((run) => run.id === run.rootRunId && run.kind === "delegation" && run.status === "succeeded" && run.createdAt >= WINDOW.since && run.createdAt < WINDOW.until
      && run.reviewState !== "passed" && (run.result as { status?: string } | null)?.status === "done")!;
    const as = (reviewState: typeof done.reviewState, independent = false) => computeRoutingReport({ ...records, independentlyReviewed: new Set(independent ? [done.id] : []), runs: records.runs.map((run) => (run.id === done.id
      ? { ...run, reviewState, result: { ...(run.result as object), checkState: { kind: "own_checks_changed", sha: "a", commands: [], ownChecks: { count: 1, files: [] } } } } : run)) }, fixture.usage, given());
    const flagged = as(done.reviewState);
    const sum = (report: typeof base, key: "succeeded" | "noVerdict") => report.runsByRoleLevel.reduce((total, cell) => total + cell[key], 0);
    expect(flagged.workerSuccess).toMatchObject({ finished: base.workerSuccess.finished, firstTryDone: base.workerSuccess.firstTryDone - 1, noVerdict: 1,
      rate: (base.workerSuccess.firstTryDone - 1) / (base.workerSuccess.finished - 1) });
    expect([sum(flagged, "succeeded"), sum(flagged, "noVerdict")]).toEqual([sum(base, "succeeded") - 1, 1]);
    expect(as("passed", true).workerSuccess).toEqual(base.workerSuccess);
    // A passed review nobody knows to be independent settles nothing.
    expect(as("passed").workerSuccess).toEqual(flagged.workerSuccess);
  });

  it("an empty window reports nothing, and no rate", () => {
    const report = computeRoutingReport(records, fixture.usage, { since: WINDOW.until + 1, until: WINDOW.until + 2, sinceSource: "given" });
    expect(report).toMatchObject({ delegations: { runs: 0, briefs: 0 }, limits: [], runsByRoleLevel: [], vendorShare: [],
      overrides: { decisions: 0, overridden: [] }, workerSuccess: { briefs: 0, finished: 0, firstTryDone: 0, noVerdict: 0, rate: null, byRole: [] } });
  });

  it("an empty window has every thread kind, no turn and no share", () => {
    const report = computeRoutingReport(records, fixture.usage, { since: WINDOW.until + 1, until: WINDOW.until + 2, sinceSource: "given" });
    expect(report.roomTurns).toEqual(emptyRoomTurns());
  });

  it("reads a window bound as a date, a time or milliseconds", () => {
    expect(parseReportTime("2026-11-02")).toBe(Date.parse("2026-11-02"));
    expect(parseReportTime("2026-11-02T09:00:00Z")).toBe(Date.parse("2026-11-02T09:00:00Z"));
    expect(parseReportTime("1762041600000")).toBe(1_762_041_600_000);
    expect(parseReportTime("last week")).toBeNull();
    expect(parseReportTime(" ")).toBeNull();
  });
});

// Milestone M1b-C: prompt bytes per room turn, by thread kind, before and
// after 1b-06.
describe("room turn prompt size", () => {
  const roomWindow = { ...ROOM_WINDOW, sinceSource: "given" as const };

  it("matches the expected table over the room turns' window", () => {
    const report = computeRoutingReport(records, fixture.usage, roomWindow);
    for (const kind of EXPECTED_ROOM_TURNS.byKind) expect(report.roomTurns.byKind.find((row) => row.kind === kind.kind), kind.kind).toEqual(kind);
    expect(report.roomTurns).toEqual(EXPECTED_ROOM_TURNS);
  });

  it("counts a turn from before 1b-06 as not measured, never as zero bytes", () => {
    const runsById = new Map(records.runs.map((run) => [run.id, run]));
    const before = fixture.usage.filter((row) => row.runId && runsById.get(row.runId)?.kind === "room_turn" && row.promptBytes?.turn === undefined);
    expect(before).toHaveLength(3);
    const section = roomTurnPromptSize(before, runsById, records.threadKinds);
    expect(section).toMatchObject({ turns: 3, measured: 0, notMeasured: 3, reuse: { pairs: 0, share: null } });
    for (const kind of section.byKind) expect([kind.totalBytes, kind.turnBytes]).toEqual([null, null]);
  });

  it("takes a thread's kind from room_threads only: a thread with no row is an overview", () => {
    const at = "2026-11-20T00:00:00.000Z";
    const row = (threadId: string): UsageRow => ({ at, botId: "x", botName: "x", threadId, instanceId: "i", driverKind: "d", model: "m", input: 0, output: 0,
      costUsd: null, trigger: { kind: "owner" }, promptBytes: { stable: 10, volatile: 0, turn: 5, stableHash: "0".repeat(16) } });
    // A thread named like a task is still an overview without its row.
    const section = roomTurnPromptSize([row("task-looking-thread"), row("room-task")], new Map(), records.threadKinds);
    expect(section.byKind.map((kind) => [kind.kind, kind.turns])).toEqual([["overview", 1], ["task", 1], ["decision", 0], ["question", 0]]);
    // Two bots in one thread are never a pair; one bot in two threads neither.
    expect(section.reuse).toEqual({ pairs: 0, sameStable: 0, share: null, notMeasured: 0 });
  });

  it("reads a hattera.db from before room threads: every thread is an overview", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-routing-report-old-"));
    const { usage } = buildReportFixture(dataDir);
    const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME));
    try {
      db.exec("DROP TABLE room_threads");
      const old = readHdbRecords(db, { chiefBotIds: [LEAD_BOT] });
      expect(old.threadKinds.size).toBe(0);
      const report = computeRoutingReport(old, usage, roomWindow);
      expect(report.roomTurns.byKind.map((kind) => [kind.kind, kind.turns])).toEqual([["overview", 15], ["task", 0], ["decision", 0], ["question", 0]]);
    } finally {
      db.close();
    }
  });
});

// Assurance routing (section 7): spend per step, findings and their fates,
// risk shares per project, escapes and the low-risk sample.
describe("assurance: is checking paying for itself", () => {
  const assuranceWindow = { ...ASSURANCE_WINDOW, sinceSource: "given" as const };

  it("matches the expected table over the assurance window, section by section", () => {
    const report = computeRoutingReport(records, fixture.usage, assuranceWindow);
    const expected = expectedAssurance(fixture.ids);
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) expect(report.assurance[key], key).toEqual(expected[key]);
    expect(report.assurance).toEqual(expected);
  });

  it("reads the rate in force, the chains, steps and findings, and each run's project", () => {
    expect(records.assurance.sampleRate).toBe(ASSURANCE_RATE);
    expect(records.assurance.chains).toHaveLength(5);
    expect(records.assurance.steps.size).toBe(9);
    expect(records.assurance.findings).toHaveLength(5);
    expect(records.assurance.findings.filter((finding) => finding.breaksBrief)).toHaveLength(1);
    expect(records.assurance.findings.filter((finding) => finding.breaksBrief && finding.fixedByAnswer)).toHaveLength(1);
    expect(records.assurance.projects.get(fixture.ids.A1!)).toBe("alpha");
  });

  it("bounds the low-risk reasons it lists per project, newest first, and says how many more there are", () => {
    const many = records.runs.filter((run) => run.kind === "delegation").slice(0, 14).map((run, index) => ({
      ...run, id: `low-${index}`, createdAt: ASSURANCE_WINDOW.since + index, risk: { level: "low" as const, source: "lead" as const, reason: `reason ${index} ${"x".repeat(300)}`, raisedAt: null, area: null },
      fixesRunId: null, sample: null, markedWrong: null,
    }));
    const report = computeRoutingReport({ ...records, runs: many, assurance: { ...records.assurance, projects: new Map() } }, [], assuranceWindow);
    const reasons = report.assurance.riskShares[0]!.lowReasons;
    expect(reasons.shown).toHaveLength(10);
    expect(reasons.more).toBe(4);
    expect(reasons.shown[0]!.runId).toBe("low-13");
    expect(reasons.shown[0]!.reason).toHaveLength(200);
  });

  it("reads a hattera.db from before 0088: no finding broke a checked brief", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-routing-report-pre-breaks-"));
    const { usage } = buildReportFixture(dataDir);
    const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME));
    try {
      db.exec("ALTER TABLE review_findings DROP COLUMN breaks_verified; ALTER TABLE review_findings DROP COLUMN breaks; ALTER TABLE review_findings DROP COLUMN reviewer_severity; DROP TABLE review_answers;");
      const old = readHdbRecords(db, { chiefBotIds: [LEAD_BOT] });
      expect(old.assurance.findings).toHaveLength(5);
      expect(old.assurance.findings.some((finding) => finding.breaksBrief)).toBe(false);
      expect(computeRoutingReport(old, usage, assuranceWindow).assurance.reviews.map((row) => [row.breaksBrief, row.breaksFixedByAnswer])).toEqual([[0, 0], [0, 0], [0, 0]]);
    } finally {
      db.close();
    }
  });

  it("reads a hattera.db from before the review chain and 0084: no chain, no sample, nothing escaped, the default rate", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-routing-report-pre-chain-"));
    const { usage } = buildReportFixture(dataDir);
    const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME));
    try {
      db.exec("DROP TABLE review_findings; DROP TABLE review_group_runs; DROP TABLE review_runs; DROP TABLE review_chains;");
      db.exec("UPDATE runs SET fixes_run_id = NULL, sample_rate = NULL, sampled = NULL, wrong_reason = NULL, wrong_at = NULL; ALTER TABLE pool_meta DROP COLUMN low_risk_sample_rate;");
      const old = readHdbRecords(db, { chiefBotIds: [LEAD_BOT] });
      expect(old.assurance).toMatchObject({ chains: [], findings: [], sampleRate: 0.1 });
      const report = computeRoutingReport(old, usage, assuranceWindow).assurance;
      expect(report.escapes.map((row) => row.escaped)).toEqual([0, 0, 0]);
      expect(report.sampling).toMatchObject({ rate: 0.1, decided: 0, sampled: 0, byRate: [] });
      expect(report.reviews.map((row) => row.ends.chains)).toEqual([0, 0, 0]);
      // Without the chain records no run is a chain step: a builder run's
      // usage is its own work, and a verifier run's is a review the lead
      // asked for (V1 to V5 and Q1).
      expect(report.spend.byStep.map((row) => [row.step, row.turns])).toEqual([["executor", 5], ["review", 0], ["rework", 0], ["lead-asked review", 6]]);
    } finally {
      db.close();
    }
  });
});
