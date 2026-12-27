// What stays of the boot log and of the copies taken before an update.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import { lockFile } from "../testing/locked-file.ts";
import { testClock } from "../testing/test-clock.ts";
import { backupsDir, MIGRATION_COPIES_KEPT } from "./backup.ts";
import { BOOTS_KEPT, BOOTS_PER_START, firstSpineBoot, pruneBoots } from "./boots.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { HDB_FILE_NAME, openHdb, type Hdb } from "./open.ts";
import { closeStore, openStore } from "./store.ts";
import type { HdbMigration } from "./migrate.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-boots-"));
const opened: Hdb[] = [];
const open = (dataDir: string, more: Partial<Parameters<typeof openHdb>[0]> = {}) => {
  const hdb = openHdb({ dataDir, appVersion: "1.0.0", ...more });
  opened.push(hdb);
  return hdb;
};
afterEach(() => {
  stopRoutingSpine();
  closeStore();
  for (const hdb of opened.splice(0)) hdb.close();
  vi.restoreAllMocks();
});

const addBoots = (db: DatabaseSync, count: number, from: number, prefix = "b") => {
  const add = db.prepare("INSERT INTO boots (id, started_at, app_version, clean_exit) VALUES (?, ?, '0', 1)");
  for (let index = 0; index < count; index += 1) add.run(`${prefix}${String(index).padStart(4, "0")}`, from + index);
};
const bootIds = (db: DatabaseSync) => (db.prepare("SELECT id FROM boots ORDER BY started_at, id").all() as { id: string }[]).map((row) => row.id);

describe("the boot log", () => {
  it("keeps the newest, every boot a run's record names, and this start's own", () => {
    const { db, bootId } = open(tempDir(), { now: () => new Date(1) });
    addBoots(db, 300, 1_000);
    db.prepare(`INSERT INTO runs (id, kind, principal_id, place_id, requested_json, selection_source, status, boot_id, created_at, updated_at, root_run_id)
      VALUES ('r', 'delegation', 'owner', 'local', '{"instanceId":"i","model":"m"}', 'lead', 'queued', 'b0010', 1200, 1200, 'r')`).run();
    db.prepare("INSERT INTO run_transitions (run_id, from_status, to_status, at, boot_id) VALUES ('r', NULL, 'queued', 1200, 'b0020')").run();
    db.prepare("INSERT INTO run_segments (id, run_id, seq, reason, status, started_at, boot_id, instance_id, model_requested) VALUES ('s', 'r', 1, 'initial', 'running', 1200, 'b0030', 'i', 'm')").run();
    db.prepare("INSERT INTO run_processes (id, pid, pgid, boot_id, state, started_at) VALUES ('p', 1, 1, 'b0040', 'live', 1200)").run();
    // Routing's first record is from 1200: boot b0200 wrote it.
    expect(firstSpineBoot(db)).toEqual({ id: "b0200", startedAt: 1_200 });
    db.exec("UPDATE runs SET created_at = 1150");
    expect(firstSpineBoot(db)).toEqual({ id: "b0150", startedAt: 1_150 });
    expect(pruneBoots(db, bootId)).toBe(BOOTS_PER_START);
    // The oldest nobody names went first.
    expect(bootIds(db).slice(0, 4)).toEqual([bootId, "b0010", "b0020", "b0022"]);
    while (pruneBoots(db, bootId));
    const newest = Array.from({ length: BOOTS_KEPT }, (_, index) => `b0${200 + index}`);
    // This start's clock says long ago; its own row stays all the same.
    expect(bootIds(db)).toEqual([bootId, "b0010", "b0020", "b0030", "b0040", "b0150", ...newest]);
    expect(firstSpineBoot(db)).toEqual({ id: "b0150", startedAt: 1_150 });
    expect(pruneBoots(db, bootId)).toBe(0);
  });

  it("is pruned at every start, a few rows at a time, with routing off as well", () => {
    const dataDir = tempDir();
    const first = open(dataDir);
    addBoots(first.db, 300, 1_000);
    first.close();
    const store = openStore({ dataDir, appVersion: "1.0.0", timerAlarm: testClock().alarm });
    expect(bootIds(store.hdb.db)).toHaveLength(302 - BOOTS_PER_START);
    expect(bootIds(store.hdb.db)).toContain(store.hdb.bootId);
  });

  it("keeps the boot routing first ran in, which no run names", () => {
    const dataDir = tempDir();
    let clock = 5_000;
    const start = () => openStore({ dataDir, appVersion: "1.0.0", now: () => clock, timerAlarm: testClock().alarm });
    startRoutingSpine({ store: start(), dataDir, now: () => clock });
    stopRoutingSpine();
    closeStore();
    clock = 6_000;
    const later = start();
    const first = firstSpineBoot(later.hdb.db);
    expect(first?.startedAt).toBe(5_000);
    addBoots(later.hdb.db, 300, 10_000);
    closeStore();
    clock = 20_000;
    for (let starts = 0; starts < 20; starts += 1) {
      expect(firstSpineBoot(start().hdb.db)).toEqual(first);
      closeStore();
    }
    // It alone stays beyond the newest.
    expect(bootIds(start().hdb.db)).toHaveLength(BOOTS_KEPT + 1);
  });

  it("does not stop the start when it cannot be pruned", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const dataDir = tempDir();
    const first = open(dataDir);
    addBoots(first.db, 300, 1_000);
    first.db.exec("CREATE TRIGGER no_delete BEFORE DELETE ON boots BEGIN SELECT RAISE(ABORT, 'not now'); END");
    first.close();
    const store = openStore({ dataDir, appVersion: "1.0.0", timerAlarm: testClock().alarm });
    expect(bootIds(store.hdb.db)).toHaveLength(302);
    expect(said).toHaveBeenCalledWith(expect.stringContaining("old boots could not be removed: not now"));
  });
});

describe("the copies taken before an update", () => {
  const extra = (count: number, sql = (n: number) => `CREATE TABLE extra_${n} (a INTEGER) STRICT;`): HdbMigration[] =>
    [...HDB_MIGRATIONS, ...Array.from({ length: count }, (_, index) => {
      const number = HDB_MIGRATIONS.at(-1)!.number + 1 + index;
      return { number, name: `${String(number).padStart(4, "0")}_extra`, sql: sql(number) };
    })];
  const update = (dataDir: string, steps: number, at: number, appVersion = `1.0.${steps}`) => {
    const hdb = openHdb({ dataDir, appVersion, migrations: extra(steps), now: () => new Date(at) });
    hdb.close();
    return hdb.backupFile;
  };
  const names = (dataDir: string) => readdirSync(backupsDir(dataDir)).sort();
  const DAY = 86_400_000;
  const T0 = Date.parse("2027-01-01T00:00:00.000Z");

  it("keeps the newest three by date, not by version, and nothing that is not one of them", () => {
    const dataDir = tempDir();
    update(dataDir, 0, T0);
    // Not ours, or not of this kind: all stay.
    const others = ["hattera-scheduled-daily-2020-01-01T00-00-00-000Z.db", "hattera-pre-restore-2020-01-01T00-00-00-000Z.db", "hattera-0.1.0-s2-2020-01-01T00-00-00-000Z.db.txt",
      "my-hattera-0.1.0-s2-2020-01-01T00-00-00-000Z.db", "hattera-0.1.0-s2-before-holidays.db", "notes.txt"];
    mkdirSync(backupsDir(dataDir), { recursive: true });
    for (const name of others) writeFileSync(join(backupsDir(dataDir), name), "");
    mkdirSync(join(backupsDir(dataDir), "hattera-0.1.0-s3-2020-01-01T00-00-00-000Z.db"));
    const error = vi.spyOn(console, "error");
    const versions = ["9.0.0", "10.0.0-beta.1", "10.0.0", "10.0.1", "11.0.0"];
    const copies = versions.map((version, index) => update(dataDir, index + 1, T0 + (index + 1) * DAY, version)!);
    expect(names(dataDir)).toEqual([...others, "hattera-0.1.0-s3-2020-01-01T00-00-00-000Z.db", ...copies.slice(-MIGRATION_COPIES_KEPT).map((file) => file.slice(backupsDir(dataDir).length + 1))].sort());
    expect(MIGRATION_COPIES_KEPT).toBe(3);
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps the last update's own copy when the clock went back", () => {
    const dataDir = tempDir();
    update(dataDir, 0, T0);
    const copies = [1, 2, 3].map((step) => update(dataDir, step, T0 + step * DAY)!);
    const last = update(dataDir, 4, T0 - 30 * DAY)!;
    for (const file of [...copies, last]) expect(existsSync(file), file).toBe(true);
    // The next one no longer needs it.
    const next = update(dataDir, 5, T0 + 9 * DAY)!;
    expect([...copies, last, next].map((file) => existsSync(file))).toEqual([false, true, true, false, true]);
  });

  it("opens, says so and removes the others when an old one cannot be removed", () => {
    const dataDir = tempDir();
    update(dataDir, 0, T0);
    const copies = [1, 2, 3].map((step) => update(dataDir, step, T0 + step * DAY)!);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const unlock = lockFile(copies[0]!);
    try {
      copies.push(...[4, 5].map((step) => update(dataDir, step, T0 + step * DAY)!));
      expect(copies.map((file) => existsSync(file))).toEqual([true, false, true, true, true]);
    } finally {
      unlock();
    }
    expect(error.mock.calls.flat().join()).toContain(`${basename(copies[0]!)} could not be removed`);
    // The next update tries again.
    copies.push(update(dataDir, 6, T0 + 6 * DAY)!);
    expect(copies.map((file) => existsSync(file))).toEqual([false, false, false, true, true, true]);
  });

  it("removes none when the update fails, nor at a start that updates nothing", () => {
    const dataDir = tempDir();
    update(dataDir, 0, T0);
    const copies = [1, 2, 3].map((step) => update(dataDir, step, T0 + step * DAY)!);
    const broken = [...extra(3), ...extra(4, () => "THIS IS NOT SQL;").slice(-1)];
    expect(() => openHdb({ dataDir, appVersion: "2.0.0", migrations: broken, now: () => new Date(T0 + 5 * DAY) })).toThrow(/migration/);
    update(dataDir, 3, T0 + 6 * DAY);
    for (const file of copies) expect(existsSync(file), file).toBe(true);
    expect(names(dataDir)).toHaveLength(4);
    expect(existsSync(join(dataDir, HDB_FILE_NAME))).toBe(true);
  });
});
