// The routing report (P1-25) over a hand-made hattera.db with 30 runs in
// the window: every figure matches the table counted by hand in
// server/testing/routing-report-fixture.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { HDB_FILE_NAME } from "../hdb/open.ts";
import { buildReportFixture, expectedReport, FIRST_BOOT, LEAD_BOT, WINDOW, type ReportFixture } from "../testing/routing-report-fixture.ts";
import { computeRoutingReport, parseReportTime, readHdbRecords, reportWindow, type HdbRecords } from "./report.ts";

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
    expect(records.runs).toHaveLength(32);
    expect(records.decisions.size).toBe(29);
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

  it("an empty window reports nothing, and no rate", () => {
    const report = computeRoutingReport(records, fixture.usage, { since: WINDOW.until + 1, until: WINDOW.until + 2, sinceSource: "given" });
    expect(report).toMatchObject({ delegations: { runs: 0, briefs: 0 }, limits: [], runsByRoleTier: [], premiumRuns: [], vendorShare: [],
      overrides: { decisions: 0, overridden: [] }, workerSuccess: { briefs: 0, finished: 0, firstTryDone: 0, rate: null, byRole: [] } });
  });

  it("reads a window bound as a date, a time or milliseconds", () => {
    expect(parseReportTime("2026-11-02")).toBe(Date.parse("2026-11-02"));
    expect(parseReportTime("2026-11-02T09:00:00Z")).toBe(Date.parse("2026-11-02T09:00:00Z"));
    expect(parseReportTime("1762041600000")).toBe(1_762_041_600_000);
    expect(parseReportTime("last week")).toBeNull();
    expect(parseReportTime(" ")).toBeNull();
  });
});
