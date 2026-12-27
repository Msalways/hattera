import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { HDB_MIGRATIONS } from "./hdb/migrations/index.ts";
import { openHdb } from "./hdb/open.ts";
import { clearOldRecordsDaily } from "./old-records.ts";
import { openRoutineEventStore, routineEventStore } from "./routine-events/store.ts";
import { createTimerService, TIMER_KINDS } from "./routing/timers.ts";

const DAY = 24 * 60 * 60_000;
const start = Date.UTC(2026, 11, 1, 8);
const undo: (() => void)[] = [];
afterEach(() => { for (const one of undo.splice(0).reverse()) one(); });
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "old-records-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function opened(dataDir = folder()) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  undo.push(() => { if (hdb.db.isOpen) hdb.db.close(); });
  const clock = { now: start };
  const reported: string[] = [];
  const timers = createTimerService(hdb, { now: () => clock.now, alarm: { set: () => 0, clear: () => {} }, report: (line) => reported.push(line) });
  return { db: hdb.db, timers, clock, reported, now: () => clock.now };
}

it("clears at the start and once a day, and once after a long sleep", async () => {
  const { db, timers, clock, now } = opened();
  const cleared: number[] = [];
  clearOldRecordsDaily({ db, timers }, { invented: (_db, at) => { cleared.push(at); } }, now);
  await timers.start();
  clock.now = start + DAY / 2;
  await timers.fireDue();
  clock.now = start + DAY;
  await timers.fireDue();
  clock.now = start + 9 * DAY;
  await timers.fireDue();
  expect(cleared).toEqual([start, start + DAY, start + 9 * DAY]);
  expect(timers.pending()).toMatchObject([{ kind: "old_records", ref: "invented", dueAt: start + 10 * DAY }]);
});

it("goes on the next day after a clearing that failed, and beside other records", async () => {
  const { db, timers, clock, reported, now } = opened();
  const other = vi.fn();
  let broken = true;
  const cleared = vi.fn(() => { if (broken) throw new Error("disk full"); });
  clearOldRecordsDaily({ db, timers }, { invented: cleared, other }, now);
  await timers.start();
  expect(other).toHaveBeenCalledTimes(1);
  expect(reported.join()).toContain("disk full");
  broken = false;
  clock.now = start + DAY;
  await timers.fireDue();
  expect(cleared).toHaveBeenCalledTimes(2);
});

it("keeps what a run was told for 30 days, and that an event was seen for 90 after it was last told", async () => {
  const { db, timers, clock, now } = opened();
  openRoutineEventStore(db);
  undo.push(() => openRoutineEventStore(null));
  const store = routineEventStore()!;
  const watch = { routineId: "r", key: "k", start: { kind: "app" as const, id: "mail", app: "postbox", start: "mail-arrived" } };
  store.begin(watch, start, { events: [] }, start, undefined);
  store.save(watch, start, { events: [{ key: "run", at: start, fields: { subject: "x" } }, { key: "waits", at: start, fields: {} }] }, start);
  const id = store.unsettled().find((one) => store.event(one)?.fields.subject === "x")!;
  store.settle(id, "started", start, { runId: "run-1" });
  clearOldRecordsDaily({ db, timers }, undefined, now);
  await timers.start();
  expect(store.event(id)).not.toBeNull();
  clock.now = start + 31 * DAY;
  await timers.fireDue();
  expect(store.event(id)).toBeNull();
  expect(store.list("r", 10).map(({ outcome }) => outcome).sort()).toEqual(["started", "waiting"]);
  clock.now = start + 91 * DAY;
  await timers.fireDue();
  expect(store.list("r", 10).map(({ outcome }) => outcome)).toEqual(["waiting"]);
});

it("keeps every timer of an existing database as it was", () => {
  const dataDir = folder();
  const before = openHdb({ dataDir, appVersion: "9.9.8", migrations: HDB_MIGRATIONS.filter(({ number }) => number < 107) });
  const timers = createTimerService(before, { now: () => start, alarm: { set: () => 0, clear: () => {} } });
  timers.schedule("run_resume", "run-1", start + 5, { why: "limit" });
  timers.schedule("backup", "daily", start + DAY);
  timers.cancel("backup", "daily");
  timers.schedule("backup", "daily", start + 2 * DAY);
  before.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, fired_at, attempts, created_at) VALUES ('old', 'outbox_retry', 'x', 1, 'fired', 2, 3, 0)").run();
  const rows = (db: typeof before.db) => db.prepare("SELECT * FROM timers ORDER BY id").all();
  const kept = rows(before.db);
  expect(kept).toHaveLength(4);
  before.db.close();
  const { db, timers: after } = opened(dataDir);
  expect(rows(db)).toEqual(kept);
  // One pending timer for each kind and ref, as before, and every kind is known.
  expect(() => db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('second', 'run_resume', 'run-1', 1, 'pending', 1)").run()).toThrow(/UNIQUE/);
  for (const kind of TIMER_KINDS) after.schedule(kind, "each", start);
  expect(() => db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('no', 'nonsense', 'x', 1, 'pending', 1)").run()).toThrow(/CHECK/);
});
