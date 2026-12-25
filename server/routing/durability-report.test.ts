// The routing report's durability and workspace figures (P2-25) over a
// hand-made hattera.db with rows in every phase 2 table it reads: every
// figure matches the table counted by hand in
// server/testing/durability-report-fixture.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { HDB_FILE_NAME } from "../hdb/open.ts";
import { buildDurabilityFixture, DURABILITY_WINDOW, emptyDurability, EXPECTED_DURABILITY, type DurabilityFixture } from "../testing/durability-report-fixture.ts";
import { computeDurability, readDurabilityRecords, TIMER_LATE_AFTER_MS } from "./durability-report.ts";
import { computeRoutingReport, readHdbRecords, type HdbRecords } from "./report.ts";

let fixture: DurabilityFixture;
let dataDir: string;
let records: HdbRecords;

const window = { ...DURABILITY_WINDOW, sinceSource: "given" as const };

function read(change?: (db: DatabaseSync) => void): HdbRecords {
  const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: !change });
  try {
    change?.(db);
    return readHdbRecords(db, { chiefBotIds: [] });
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-durability-report-"));
  fixture = buildDurabilityFixture(dataDir);
  records = read();
});

describe("durability and workspace figures on a hand-made hattera.db", () => {
  it("matches the expected table, figure by figure", () => {
    const { durability } = computeRoutingReport(records, [], window);
    for (const key of Object.keys(EXPECTED_DURABILITY) as (keyof typeof EXPECTED_DURABILITY)[]) expect(durability[key], key).toEqual(EXPECTED_DURABILITY[key]);
    expect(durability).toEqual(EXPECTED_DURABILITY);
  });

  it("puts every workspace made in the window in exactly one bucket", () => {
    const { workspaces } = computeDurability(records.durability, records.runs, window);
    const { created, ...buckets } = workspaces;
    expect(Object.values(buckets).reduce((total, value) => total + value, 0)).toBe(created);
  });

  it("calls a timer late only past a minute after it was due", () => {
    expect(TIMER_LATE_AFTER_MS).toBe(60_000);
    const due = DURABILITY_WINDOW.since;
    const fired = (late: number) => ({ kind: "backup", dueAt: due, firedAt: due + late, createdAt: due, rerun: false });
    const timers = [fired(60_000), fired(60_001)];
    const figures = computeDurability({ ...records.durability, timers }, [], window).timers;
    expect(figures).toMatchObject({ fired: 2, late: 1, lateBy: { median: 60_001, p90: 60_001, max: 60_001 } });
  });

  it("counts a lease wait by the window's end: a grant after it leaves the run still waiting", () => {
    const later = { ...window, until: Date.parse("2026-12-16T00:00:00.000Z") };
    const waits = computeDurability(records.durability, records.runs, later).leaseWaits;
    // run:g's grant, an hour after DURABILITY_WINDOW ends, after 2 hours in line.
    expect(waits).toEqual({ waits: 4, granted: 3, left: 1, waiting: 0, waited: { median: 40 * 60_000, p90: 120 * 60_000, max: 120 * 60_000 } });
  });

  it("an interrupted run with no recorded reason (written before 0058) counts as unknown", () => {
    const runs = records.runs.map((run) => (run.id === fixture.ids.D01 ? { ...run, interruptReason: null } : run));
    expect(computeDurability(records.durability, runs, window).interrupted.byReason)
      .toEqual([{ reason: "unknown", runs: 1 }, { reason: "upgrade", runs: 1 }, { reason: "workspace_missing", runs: 1 }]);
  });

  it("an empty window reports nothing, and no rate", () => {
    const empty = { since: DURABILITY_WINDOW.until + 1, until: DURABILITY_WINDOW.until + 2, sinceSource: "given" as const };
    expect(computeRoutingReport(records, [], empty).durability).toEqual(emptyDurability());
  });

  it("a hattera.db from before the outbox and run_checks names them missing and counts nothing from them", () => {
    const copy = mkdtempSync(join(tmpdir(), "omb-durability-report-old-"));
    buildDurabilityFixture(copy);
    const db = new DatabaseSync(join(copy, HDB_FILE_NAME));
    let old: HdbRecords;
    try {
      db.exec("DROP TABLE evidence; DROP TABLE outbox");
      old = readHdbRecords(db, { chiefBotIds: [] });
    } finally {
      db.close();
    }
    const { durability } = computeRoutingReport(old, [], window);
    expect(durability.missingTables).toEqual(["outbox", "evidence"]);
    expect(durability.outbox).toEqual(emptyDurability().outbox);
    expect(durability.checks).toEqual(emptyDurability().checks);
    // Without the outbox nobody was told; the runs' own records still count.
    expect(durability.interrupted).toEqual({ ...EXPECTED_DURABILITY.interrupted, reportedToLead: 0, reportDelivered: 0 });
    expect(durability.cascades).toEqual({ stops: 0, runsStopped: 0, throughParent: 3 });
    expect(durability.timers).toEqual(EXPECTED_DURABILITY.timers);
    expect(durability.workspaces).toEqual(EXPECTED_DURABILITY.workspaces);
  });

  it("a command that ran clean on work that changed its own checks is no pass; a failure still counts", () => {
    const copy = mkdtempSync(join(tmpdir(), "omb-durability-report-own-"));
    buildDurabilityFixture(copy);
    const db = new DatabaseSync(join(copy, HDB_FILE_NAME));
    try {
      const records = readDurabilityRecords(db);
      const checksOf = (evidence: typeof records.evidence) => computeDurability({ ...records, evidence }, [], window).checks;
      const { runs, passed } = checksOf(records.evidence);
      expect(passed).toBeGreaterThan(0);
      expect(checksOf(records.evidence.map((row) => ({ ...row, ownChecks: true })))).toMatchObject({ runs: runs - passed, passed: 0 });
      // Before 0098 no row said so.
      db.exec("ALTER TABLE evidence DROP COLUMN own_checks");
      expect(readDurabilityRecords(db).evidence).toEqual(records.evidence);
    } finally {
      db.close();
    }
  });

  it("reads evidence written before a row said whether its command ran: every one did", () => {
    const copy = mkdtempSync(join(tmpdir(), "omb-durability-report-92-"));
    buildDurabilityFixture(copy);
    const db = new DatabaseSync(join(copy, HDB_FILE_NAME));
    try {
      const rows = readDurabilityRecords(db).evidence;
      expect(rows.filter((row) => !row.ran)).toHaveLength(1);
      db.exec("ALTER TABLE evidence DROP COLUMN ran");
      expect(readDurabilityRecords(db).evidence).toEqual(rows.map((row) => ({ ...row, ran: true })));
    } finally {
      db.close();
    }
  });

  it("a hattera.db from phase 1 has no phase 2 table, and reads as none", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE run_transitions (id INTEGER PRIMARY KEY, run_id TEXT, from_status TEXT, to_status TEXT, reason TEXT, at INTEGER)");
      const old = readDurabilityRecords(db);
      expect(old.missingTables).toEqual(["run_processes", "timers", "outbox", "workspaces", "workspace_lease_events", "evidence"]);
      expect(computeDurability(old, [], window)).toEqual({ ...emptyDurability(), missingTables: old.missingTables });
    } finally {
      db.close();
    }
  });
});
