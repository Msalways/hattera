// P2-15 acceptance tests: scheduled backups and the offline restore with
// ledgers carried forward. Every database is a fixture in its own temporary
// folder; nothing here reads or writes a live data folder, and no server is
// started: a test holds the lock of the data folder in its place.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import { acquireDataDirLease } from "../data-dir-lease.ts";
import { createModelChangeLedger } from "../routing/model-changes.ts";
import { createQuotaLedger } from "../routing/quota.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createRunQueue } from "../routing/queue.ts";
import { createRunStore } from "../routing/runs.ts";
import { startSpineTimers } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createTimerService } from "../routing/timers.ts";
import { testClock } from "../testing/test-clock.ts";
import { migrationsUpTo } from "../testing/runs-fixture.ts";
import { BACKUP_KEEP, scheduledBackups, takeScheduledBackup } from "./backup.ts";
import { HDB_FILE_NAME, openHdb, type Hdb } from "./open.ts";
import { ledgerTables, restoreHdb, RestoreRefused } from "./restore.ts";

const opened: Hdb[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
  vi.useRealTimers();
});

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-restore-"));
function open(dataDir: string, migrations?: Parameters<typeof openHdb>[0]["migrations"]): Hdb {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", ...(migrations ? { migrations } : {}) });
  opened.push(hdb);
  return hdb;
}
function close(hdb: Hdb): void {
  hdb.close();
  opened.splice(opened.indexOf(hdb), 1);
}
const count = (db: DatabaseSync, table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);

const selection = { instanceId: "engine-a", model: "model-1" };
let decisionSeq = 0;
function recordDecision(db: DatabaseSync): string {
  const id = `decision-${(decisionSeq += 1)}`;
  db.prepare(`INSERT INTO route_decisions (id, decided_at, role_id, requested_by_json, profile_json, constraints_json, policy_json, pool_version,
    candidates_json, excluded_json, chosen_instance_id, chosen_model, chosen_variant, chosen_tier, chosen_by, concerns_json)
    VALUES (?, ?, 'builder', '{}', '{}', '{}', '{}', 1, '[]', '[]', 'engine-a', 'model-1', '', 'standard', 'router-top', '[]')`).run(id, Date.now());
  return id;
}

/** A database with some history, its backup at T0, then 30 more rows in
 * each of three ledgers (and the mutable changes that go with them). */
function historyAndBackup() {
  const dataDir = tempDir();
  const hdb = open(dataDir);
  const runs = createRunStore(hdb);
  const ledger = createModelChangeLedger(hdb);
  const before = runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: "t-0", sessionKey: "t-0" });
  runs.transition(before.id, "running");
  recordDecision(hdb.db);
  ledger.append([{ scope: "bot", scopeId: "worker", from: null, to: selection, source: "person", actor: "owner", reason: "first", runId: null }]);
  const timers = createTimerService(hdb);
  // A wake that will be delivered after T0, and a resume timer of a run.
  const outbox = createOutbox(hdb, timers);
  const wake = outbox.enqueue({ key: "wake:early", kind: "wake_requester", target: "lead", payload: {} });
  const backupFile = takeScheduledBackup(hdb.db, dataDir, "daily", Date.now());

  // After T0: the run ends, 15 runs appear (with their transitions), and
  // the three ledgers each get 30 rows.
  runs.transition(before.id, "succeeded", { result: { summary: "done" } });
  outbox.handle("wake_requester", () => {});
  outbox.deliver(wake.id);
  const later: string[] = [];
  for (let index = 0; index < 15; index += 1) {
    const run = runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: `t-${index + 1}`, sessionKey: `t-${index + 1}` });
    later.push(run.id);
    if (index < 14) runs.transition(run.id, "cancelled");
  }
  // 1 + 15 creates + 14 cancels = 30 transitions after T0.
  for (let index = 0; index < 30; index += 1) {
    recordDecision(hdb.db);
    ledger.append([{ scope: "bot", scopeId: "worker", from: selection, to: { ...selection, model: `model-${index + 2}` }, source: "person", actor: "owner", reason: `change ${index}`, runId: null }]);
  }
  const counts = { run_transitions: count(hdb.db, "run_transitions"), model_changes: count(hdb.db, "model_changes"), route_decisions: count(hdb.db, "route_decisions") };
  close(hdb);
  return { dataDir, backupFile, before, later, counts };
}

describe("restore with ledgers carried forward (P2-15)", () => {
  it("puts the mutable tables back to T0, keeps every ledger row, and writes one restores row with the counts", async () => {
    const { dataDir, backupFile, before, later, counts } = historyAndBackup();
    const report = await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" });
    expect(report.carried).toEqual({ run_transitions: 30, model_changes: 30, route_decisions: 30 });
    expect(report.interruptedRuns).toEqual([before.id]);
    // Transitions of runs created after T0 refer to runs the backup lacks.
    expect(report.dangling).toEqual([{ table: "run_transitions", parent: "runs", rows: 29 }]);
    expect(existsSync(report.preRestoreFile)).toBe(true);

    const hdb = open(dataDir);
    const runs = createRunStore(hdb);
    // Mutable: at T0, then interrupted by the restore.
    expect(runs.get(before.id)).toMatchObject({ status: "interrupted", interruptReason: "restored", result: null });
    for (const id of later) expect(runs.get(id)).toBeNull();
    // Ledgers: every row, the restore's own transition after them.
    expect(count(hdb.db, "model_changes")).toBe(counts.model_changes);
    expect(count(hdb.db, "route_decisions")).toBe(counts.route_decisions);
    expect(count(hdb.db, "run_transitions")).toBe(counts.run_transitions + 1);
    expect(runs.transitions(before.id).map((step) => step.toStatus)).toEqual(["queued", "running", "succeeded", "interrupted"]);
    // An announcement delivered after T0 stays delivered.
    expect(hdb.db.prepare("SELECT delivered_at IS NOT NULL AS delivered FROM outbox WHERE key = 'wake:early'").get()).toEqual({ delivered: 1 });
    const rows = hdb.db.prepare("SELECT backup_schema, carried_json, dangling_json, interrupted_runs FROM restores").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]!.carried_json))).toEqual(report.carried);
    expect(rows[0]).toMatchObject({ interrupted_runs: 1 });
    expect(hdb.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("takes a run that waited in the capacity queue in the backup out of the line when it interrupts it (P2-12)", async () => {
    const dataDir = tempDir();
    const hdb = open(dataDir);
    const waiting = createRunStore(hdb).create({ kind: "delegation", requested: selection, selectionSource: "lead", roleId: "builder" });
    createRunQueue(hdb).enqueue({ kind: "run", ref: waiting.id, target: { kind: "role", id: "builder" }, payload: {} });
    const backupFile = takeScheduledBackup(hdb.db, dataDir, "daily", Date.now());
    close(hdb);
    const report = await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" });
    expect(report.interruptedRuns).toEqual([waiting.id]);
    const restored = open(dataDir);
    expect(createRunStore(restored).get(waiting.id)).toMatchObject({ status: "interrupted", interruptReason: "restored" });
    expect(createRunQueue(restored).entries()).toEqual([]);
  });

  it("migrates an older backup forward, and refuses one newer than the code", async () => {
    const dataDir = tempDir();
    const older = open(dataDir, migrationsUpTo(60));
    const backupFile = takeScheduledBackup(older.db, dataDir, "weekly", Date.now());
    close(older);
    close(open(dataDir));
    const report = await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" });
    expect(report.backupSchema).toBe(60);
    const hdb = open(dataDir);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM restores").get()).toEqual({ n: 1 });
    close(hdb);

    await expect(restoreHdb({ dataDir, backupFile: join(dataDir, HDB_FILE_NAME), appVersion: "9.9.9", migrations: migrationsUpTo(62) }))
      .rejects.toThrow(/newer than this version of Hattera knows \(62\)/);
  });

  it("refuses while the server holds the database, and changes nothing", async () => {
    const { dataDir, backupFile, counts } = historyAndBackup();
    // The lock a server holds from its start to its end, also while it is silent.
    const server = acquireDataDirLease(dataDir);
    const refused = await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RestoreRefused);
    expect((refused as Error).message).toMatch(/^Hattera has to be stopped first \(hattera stop\)\. Hattera is already using this data directory \(process \d+\)/);
    server.release();
    const hdb = open(dataDir);
    expect(count(hdb.db, "run_transitions")).toBe(counts.run_transitions);
    expect(count(hdb.db, "restores")).toBe(0);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("restore-"))).toEqual([]);
  });

  it("lets no server start while it works, and any start again when it is done or was refused", async () => {
    const { dataDir, backupFile } = historyAndBackup();
    const startIsRefused = () => {
      try {
        acquireDataDirLease(dataDir).release();
        return false;
      } catch {
        return true;
      }
    };
    const during: boolean[] = [];
    const now = () => {
      during.push(startIsRefused());
      return Date.now();
    };
    await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9", now });
    expect(startIsRefused()).toBe(false);
    await expect(restoreHdb({ dataDir, backupFile, appVersion: "9.9.9", now: () => { now(); throw new Error("no clock"); } })).rejects.toThrow("no clock");
    expect(during).toEqual([true, true]);
    expect(startIsRefused()).toBe(false);
  });

  it("is not kept out by the lock of a server that crashed", async () => {
    const { dataDir, backupFile } = historyAndBackup();
    const lease = pathToFileURL(fileURLToPath(new URL("../../electron/data-dir-lease.mjs", import.meta.url))).href;
    const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireDataDirLease } from ${JSON.stringify(lease)}; acquireDataDirLease(process.argv[1]); process.exit(1);`, dataDir], { env: childEnv({ pass: DIRECT }) });
    expect(crashed.status).toBe(1);
    expect(existsSync(join(dataDir, "openmausbot-server.lease"))).toBe(true);
    await expect(restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" })).resolves.toMatchObject({ backupFile });
  });

  it("records the rewound quota thresholds as the next version, so the next change does not reuse a carried one", async () => {
    const dataDir = tempDir();
    const hdb = open(dataDir);
    const quota = createQuotaLedger(hdb);
    quota.setPolicy({ avoidAbovePercent: 70 }, { actor: "owner" });
    const backupFile = takeScheduledBackup(hdb.db, dataDir, "daily", Date.now());
    quota.setPolicy({ avoidAbovePercent: 60 }, { actor: "owner" });
    quota.setPolicy({ avoidAbovePercent: 50 }, { actor: "owner" });
    close(hdb);
    const report = await restoreHdb({ dataDir, backupFile, appVersion: "9.9.9" });
    expect(report.carried).toMatchObject({ quota_policy_versions: 2 });
    const restored = open(dataDir);
    const after = createQuotaLedger(restored);
    // The settings are the backup's; the version history keeps every change and the rewind.
    expect(after.policyState()).toMatchObject({ version: 5, updatedBy: "restore", policy: { avoidAbovePercent: 70 } });
    expect(restored.db.prepare("SELECT version, avoid_above_percent AS avoid, set_by FROM quota_policy_versions ORDER BY version").all())
      .toEqual([{ version: 1, avoid: 80, set_by: null }, { version: 2, avoid: 70, set_by: "owner" }, { version: 3, avoid: 60, set_by: "owner" },
        { version: 4, avoid: 50, set_by: "owner" }, { version: 5, avoid: 70, set_by: "restore" }]);
    expect(after.setPolicy({ avoidAbovePercent: 65 }, { actor: "owner" })).toMatchObject({ avoidAbovePercent: 65 });
    expect(after.policyState().version).toBe(6);
  });

  it("finds every table appendOnlySql made append-only, so a new ledger cannot be missed", () => {
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");
    const named = new Set<string>();
    for (const file of readdirSync(migrations).filter((name) => /^\d{4}_.*\.ts$/.test(name))) {
      const text = readFileSync(join(migrations, file), "utf8");
      for (const match of text.matchAll(/appendOnlySql\("([a-z_0-9]+)"\)/g)) named.add(match[1]!);
      // A migration may write appendOnlySql's two triggers out by hand
      // (0056, 0071); restore finds those too, and so must this list.
      for (const match of text.matchAll(/CREATE TRIGGER ([a-z_0-9]+)_no_update BEFORE UPDATE ON \1\s+BEGIN SELECT RAISE\(ABORT, '\1 is append-only'\); END;/g)) {
        if (text.includes(`CREATE TRIGGER ${match[1]}_no_delete BEFORE DELETE ON ${match[1]}`)) named.add(match[1]!);
      }
    }
    expect(named.size).toBeGreaterThanOrEqual(11);
    expect(named.has("restores")).toBe(true);
    const hdb = open(tempDir());
    expect(ledgerTables(hdb.db)).toEqual([...named].sort());
  });
});

describe("scheduled backups (P2-15)", () => {
  it("takes hourly backups while runs are active, a daily one, and keeps 24 hourly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
    const dataDir = tempDir();
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9", timerAlarm: clock.alarm });
    await startSpineTimers();
    const run = spine.runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: "t", sessionKey: "t" });
    spine.runs.transition(run.id, "running");
    await clock.advance(30 * 3_600_000);
    expect(scheduledBackups(dataDir, "hourly")).toHaveLength(BACKUP_KEEP.hourly);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(1);
    expect(scheduledBackups(dataDir, "weekly")).toHaveLength(0);
    // Each is a sound database.
    const newest = new DatabaseSync(scheduledBackups(dataDir, "hourly").at(-1)!, { readOnly: true });
    expect(newest.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    newest.close();
  });

  it("skips hourly backups while no run is active, and prunes daily and weekly ones to 7 and 4", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
    const dataDir = tempDir();
    startRoutingSpine({ dataDir, appVersion: "9.9.9", timerAlarm: clock.alarm });
    await startSpineTimers();
    await clock.advance(6 * 7 * 86_400_000);
    expect(scheduledBackups(dataDir, "hourly")).toHaveLength(0);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(BACKUP_KEEP.daily);
    expect(scheduledBackups(dataDir, "weekly")).toHaveLength(BACKUP_KEEP.weekly);
  }, 60_000);
});
