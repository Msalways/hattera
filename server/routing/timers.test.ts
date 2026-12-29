// P2-10 acceptance tests: the durable timer service, the boot order, and
// the lead's switch back at the reset after a restart. The waiting-run
// resume across a restart is in failures.test.ts beside the rest of the
// failure table. Every database is a fixture in its own temporary folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { sayYesToAll } from "../testing/pool-admission.ts";
import { testClock } from "../testing/test-clock.ts";
import { startSpineTimers } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createTimerService, DATABASE_RETRY_MS, MAX_ATTEMPTS, SPINE_TIMER_KINDS, TIMER_KINDS, type Timer } from "./timers.ts";

const opened: Hdb[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
  vi.useRealTimers();
});

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-timers-"));
function open(dataDir = tempDir()): Hdb {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  return hdb;
}

describe("durable timers (P2-10)", () => {
  it("fires a timer once at its due time, in due order, and never again after a restart", async () => {
    const dataDir = tempDir();
    const clock = testClock();
    const timers = createTimerService(open(dataDir), { now: clock.now, alarm: clock.alarm });
    const fired: string[] = [];
    timers.handle("run_resume", (timer) => void fired.push(timer.ref));
    timers.schedule("run_resume", "late", clock.now() + 2_000);
    timers.schedule("run_resume", "early", clock.now() + 1_000);
    await timers.start();
    expect(fired).toEqual([]);
    // Scheduling again moves the pending timer instead of adding one.
    timers.schedule("run_resume", "late", clock.now() + 3_000);
    expect(timers.pending()).toHaveLength(2);
    await clock.advance(1_000);
    expect(fired).toEqual(["early"]);
    await clock.advance(5_000);
    expect(fired).toEqual(["early", "late"]);
    expect(timers.history("run_resume", "late")).toEqual([expect.objectContaining({ state: "fired", attempts: 1, dueAt: 1_000_000 + 3_000 })]);
    timers.stop();

    const again = createTimerService(open(dataDir), { now: clock.now, alarm: clock.alarm });
    again.handle("run_resume", (timer) => void fired.push(timer.ref));
    await again.start();
    await clock.advance(60_000);
    expect(fired).toEqual(["early", "late"]);
  });

  it("two schedulers racing on one due timer fire it once", async () => {
    const dataDir = tempDir();
    const now = () => 5_000;
    const a = createTimerService(open(dataDir), { now, alarm: testClock().alarm });
    const b = createTimerService(open(dataDir), { now, alarm: testClock().alarm });
    const fired: string[] = [];
    a.handle("backup", () => void fired.push("a"));
    b.handle("backup", () => void fired.push("b"));
    a.schedule("backup", "hourly", 4_000);
    const [fromA, fromB] = await Promise.all([a.fireDue(), b.fireDue()]);
    expect(fired).toHaveLength(1);
    expect(fromA.length + fromB.length).toBe(1);
  });

  it("reports a due timer whose kind has no handler, once, and keeps it until one is registered", async () => {
    const clock = testClock();
    const reports: string[] = [];
    const timers = createTimerService(open(), { now: clock.now, alarm: clock.alarm, report: (message) => void reports.push(message) });
    timers.schedule("lease_expiry", "workspace-1", clock.now() - 1);
    await timers.start();
    await timers.fireDue();
    expect(reports).toEqual([expect.stringContaining("no handler takes lease_expiry")]);
    expect(timers.pending()).toEqual([expect.objectContaining({ kind: "lease_expiry", state: "pending" })]);
    const fired: Timer[] = [];
    timers.handle("lease_expiry", (timer) => void fired.push(timer));
    await clock.advance(0);
    expect(fired.map((timer) => timer.ref)).toEqual(["workspace-1"]);
  });

  it("leaves the timers of kinds at rest alone and says nothing, until their owner is there again", async () => {
    const clock = testClock();
    const reports: string[] = [];
    const timers = createTimerService(open(), { now: clock.now, alarm: clock.alarm, report: (message) => void reports.push(message) });
    const fired: string[] = [];
    timers.handle("run_resume", (timer) => void fired.push(timer.ref));
    timers.rest(["run_resume", "lease_expiry"]);
    timers.schedule("run_resume", "run-1", clock.now() - 1);
    timers.schedule("lease_expiry", "workspace-1", clock.now() - 1);
    const before = timers.pending();
    await timers.start();
    await clock.advance(3 * 3_600_000);
    expect(fired).toEqual([]);
    expect(reports).toEqual([]);
    expect(timers.pending()).toEqual(before);
    timers.wake(["run_resume", "lease_expiry"]);
    timers.handle("run_resume", (timer) => void fired.push(timer.ref));
    await clock.advance(0);
    expect(fired).toEqual(["run-1"]);
    expect(reports).toEqual([expect.stringContaining("no handler takes lease_expiry")]);
  });

  it("says once that the database cannot be written, tries again later and goes on once it can", async () => {
    const clock = testClock();
    const reports: string[] = [];
    const hdb = open();
    const timers = createTimerService(hdb, { now: clock.now, alarm: clock.alarm, report: (message) => void reports.push(message) });
    const fired: string[] = [];
    timers.handle("backup", (timer) => void fired.push(timer.ref));
    timers.schedule("backup", "daily", clock.now() + 1_000);
    await timers.start();
    hdb.db.exec("PRAGMA query_only = ON");
    await clock.advance(1_000 + 3 * DATABASE_RETRY_MS);
    expect(fired).toEqual([]);
    expect(reports).toEqual([expect.stringContaining("readonly")]);
    expect(clock.armed()).toBe(1);
    hdb.db.exec("PRAGMA query_only = OFF");
    await clock.advance(DATABASE_RETRY_MS);
    expect(fired).toEqual(["daily"]);
    expect(reports).toHaveLength(1);
  });

  it("fires what came due in a sleep at the wake, for every kind, with one alarm after it", async () => {
    const clock = testClock();
    let slept = 0;
    const timers = createTimerService(open(), { now: () => clock.now() + slept, alarm: clock.alarm });
    const fired: string[] = [];
    timers.handle("backup", (timer) => void fired.push(timer.ref));
    timers.schedule("backup", "daily", clock.now() + 2 * 3_600_000);
    // Before the start nothing fires, a wake included.
    timers.schedule("backup", "early", clock.now());
    await timers.catchUp();
    expect(fired).toEqual([]);
    expect(clock.armed()).toBe(0);
    await timers.start();
    expect(fired.splice(0)).toEqual(["early"]);
    // The alarm's clock stood still meanwhile.
    slept = 3 * 3_600_000;
    await clock.advance(1_000);
    expect(fired).toEqual([]);
    timers.schedule("backup", "weekly", clock.now() + slept + 60_000);
    await timers.catchUp();
    expect(fired).toEqual(["daily"]);
    expect(clock.armed()).toBe(1);
    timers.stop();
    await timers.catchUp();
    expect(clock.armed()).toBe(0);
  });

  it("a wake with a database that cannot be written throws nothing, and tells its owner when it fails and works again", async () => {
    const clock = testClock();
    const hdb = open();
    const told: (string | null)[] = [];
    const timers = createTimerService(hdb, { now: clock.now, alarm: clock.alarm, report: () => undefined, database: (failure) => told.push(failure) });
    timers.handle("backup", () => undefined);
    timers.schedule("backup", "daily", clock.now() + 1_000);
    await timers.start();
    hdb.db.exec("PRAGMA query_only = ON");
    await clock.advance(1_000);
    await expect(timers.catchUp()).resolves.toBeUndefined();
    expect(told).toEqual([expect.stringContaining("readonly")]);
    expect(clock.armed()).toBe(1);
    hdb.db.exec("PRAGMA query_only = OFF");
    await timers.catchUp();
    await timers.catchUp();
    expect(told).toEqual([expect.stringContaining("readonly"), null]);
  });

  it("says the newer reason when the database fails for another one", async () => {
    const clock = testClock();
    const hdb = open();
    const told: (string | null)[] = [];
    const timers = createTimerService(hdb, { now: clock.now, alarm: clock.alarm, report: () => undefined, database: (failure) => told.push(failure) });
    timers.handle("backup", () => undefined);
    timers.schedule("backup", "daily", clock.now() + 1_000);
    await timers.start();
    hdb.db.exec("PRAGMA query_only = ON");
    await clock.advance(1_000);
    await timers.catchUp();
    hdb.db.exec("PRAGMA query_only = OFF");
    hdb.db.exec("ALTER TABLE timers RENAME TO away");
    await timers.catchUp();
    await timers.catchUp();
    expect(told).toEqual([expect.stringContaining("readonly"), expect.stringContaining("no such table")]);
  });

  it("knows routing's kinds by name; the rest are the store's", () => {
    expect([...SPINE_TIMER_KINDS].sort()).toEqual(["capacity_recheck", "evidence_prune", "lead_switch_back", "lease_expiry", "review_recheck", "review_wait_deadline", "run_resume", "workspace_janitor"]);
    expect(TIMER_KINDS.filter((kind) => !SPINE_TIMER_KINDS.includes(kind))).toEqual(["outbox_retry", "backup", "old_records"]);
  });

  it("tries a handler that throws again later, then stops and says so", async () => {
    const clock = testClock();
    const reports: string[] = [];
    const timers = createTimerService(open(), { now: clock.now, alarm: clock.alarm, report: (message) => void reports.push(message) });
    let calls = 0;
    timers.handle("outbox_retry", () => {
      calls += 1;
      throw new Error("not delivered");
    });
    timers.schedule("outbox_retry", "row-1", clock.now());
    await timers.start();
    await clock.advance(24 * 3_600_000);
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(timers.history("outbox_retry", "row-1")).toEqual([expect.objectContaining({ state: "fired", attempts: MAX_ATTEMPTS })]);
    expect(reports.at(-1)).toContain("is not tried again");
  });

  it("does not give up a timer whose work fails for a full disk alone", async () => {
    const clock = testClock();
    const timers = createTimerService(open(), { now: clock.now, alarm: clock.alarm, report: () => undefined });
    let calls = 0;
    timers.handle("backup", () => {
      if (++calls <= MAX_ATTEMPTS + 2) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    });
    timers.schedule("backup", "daily", clock.now());
    await timers.start();
    await clock.advance(24 * 3_600_000);
    expect(calls).toBe(MAX_ATTEMPTS + 3);
  });

  it("does a timer again whose failure could not be written down either", async () => {
    const clock = testClock();
    const hdb = open();
    const timers = createTimerService(hdb, { now: clock.now, alarm: clock.alarm, report: () => undefined });
    let calls = 0;
    timers.handle("backup", () => {
      if (++calls > 1) return;
      // The disk fills up between the claim and the work.
      hdb.db.exec("PRAGMA query_only = ON");
      hdb.db.exec("DELETE FROM timers");
    });
    timers.schedule("backup", "daily", clock.now() + 1_000);
    await timers.start();
    await clock.advance(1_000);
    expect(timers.pending({ kind: "backup", ref: "daily" })).toEqual([]);
    hdb.db.exec("PRAGMA query_only = OFF");
    await clock.advance(24 * 3_600_000);
    expect(calls).toBe(2);
  });

  it("keeps the alarm to at most an hour, so a far timer is reached in steps", async () => {
    const clock = testClock();
    const timers = createTimerService(open(), { now: clock.now, alarm: clock.alarm });
    const fired: string[] = [];
    timers.handle("backup", (timer) => void fired.push(timer.ref));
    timers.schedule("backup", "weekly", clock.now() + 7 * 24 * 3_600_000);
    await timers.start();
    expect(clock.armed()).toBe(1);
    await clock.advance(7 * 24 * 3_600_000 - 1);
    expect(fired).toEqual([]);
    await clock.advance(1);
    expect(fired).toEqual(["weekly"]);
  });
});

describe("timers at boot (P2-10)", () => {
  it("a timer due while the server was down fires at boot, after the orphan sweep", async () => {
    const dataDir = tempDir();
    const earlier = open(dataDir);
    // The earlier boot left an engine child it no longer knows: a pid that
    // cannot exist, so the sweep marks it gone without signalling anything.
    earlier.db.prepare("INSERT INTO run_processes (id, pid, pgid, boot_id, state, started_at) VALUES ('p-1', 2147483646, 2147483646, ?, 'live', 1)").run(earlier.bootId);
    const down = createTimerService(earlier);
    down.schedule("capacity_recheck", "second", Date.now() - 1_000);
    down.schedule("capacity_recheck", "first", Date.now() - 2_000);
    earlier.close();
    opened.splice(opened.indexOf(earlier), 1);

    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    const seen: { ref: string; process: unknown }[] = [];
    spine.timers.handle("capacity_recheck", (timer) => void seen.push({ ref: timer.ref, process: spine.processes.get("p-1")?.state }));
    expect(seen).toEqual([]);
    await startSpineTimers();
    expect(seen).toEqual([{ ref: "first", process: "gone" }, { ref: "second", process: "gone" }]);
  });
});

describe("the lead's switch back as a timer (P2-10)", () => {
  const ACCOUNTS = ["acct-lead", "acct-b1"];
  const engine = (instanceId: string): SelectableInstance => ({
    instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true },
    models: { default: "model-x", options: [{ id: "model-x", label: "model-x" }] },
  });
  const pick = (instanceId: string) => ({ instanceId, model: "model-x" });
  const context = { chiefBotIds: ["chief"] };
  const engines = ACCOUNTS.map(engine);

  it("fires at the reset after a restart, with one ModelChange row, and the next turn says so once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
    const dataDir = tempDir();
    const first = startRoutingSpine({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    first.pool.sync(engines);
    sayYesToAll(first.pool, engines);
    first.roles.setLead({ selection: pick("acct-lead"), backups: [pick("acct-b1")] }, { pool: first.pool.list(engines), facts: () => ({ effortLevels: null, variants: [] }) });
    const until = Date.now() + 2 * 3_600_000;
    first.quota.recordLimitError("acct-lead", { message: "usage limit reached", resetsAt: until });
    expect(first.leadTurns.forTurn("chief", first.pool.list(engines), context)).toMatchObject({ kind: "run", selection: pick("acct-b1") });
    expect(first.timers.pending({ kind: "lead_switch_back" })).toEqual([expect.objectContaining({ dueAt: until })]);
    stopRoutingSpine();

    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    const rows = () => spine.modelChanges.list({ scope: "lead", scopeId: "turn" });
    spine.timers.handle("lead_switch_back", () => void spine.leadTurns.switchBack(spine.pool.list(engines)));
    await startSpineTimers();
    expect(rows()).toHaveLength(1);
    await clock.advance(2 * 3_600_000 - 1);
    expect(rows()).toHaveLength(1);
    await clock.advance(1);
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ source: "recovery", from: pick("acct-b1"), to: pick("acct-lead") });

    // The lead's next turn runs on its own model, says it once, adds no row.
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(engines), context)).toMatchObject({ kind: "run", selection: pick("acct-lead"), notice: expect.stringContaining("back on it") });
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(engines), context)).toMatchObject({ notice: null });
    expect(rows()).toHaveLength(2);
    expect(spine.timers.pending({ kind: "lead_switch_back" })).toEqual([]);
  });

  it("is cancelled when a lead turn finds the lead back on its own model first", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "1.2.3", timerAlarm: testClock().alarm });
    spine.pool.sync(engines);
    sayYesToAll(spine.pool, engines);
    spine.roles.setLead({ selection: pick("acct-lead"), backups: [pick("acct-b1")] }, { pool: spine.pool.list(engines), facts: () => ({ effortLevels: null, variants: [] }) });
    const until = Date.now() + 3_600_000;
    spine.quota.recordLimitError("acct-lead", { message: "usage limit reached", resetsAt: until });
    spine.leadTurns.forTurn("chief", spine.pool.list(engines), context);
    vi.setSystemTime(until + 1);
    spine.leadTurns.forTurn("chief", spine.pool.list(engines), context);
    expect(spine.timers.pending({ kind: "lead_switch_back" })).toEqual([]);
    expect(spine.timers.history("lead_switch_back", "turn").map((timer) => timer.state)).toEqual(["cancelled"]);
    // A late fire finds nothing to move back.
    expect(spine.leadTurns.switchBack(spine.pool.list(engines))).toBe(false);
  });
});
