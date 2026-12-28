// The store on its own (hdb/store.ts): what every start opens, with the
// routing spine and without it, and across a switch of features.routingSpine.
// Every database is a fixture in its own temporary folder.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import { NEEDS_YOU_TEXT_CHARS } from "../needs-you/sources.ts";
import { spawnCli } from "../procs.ts";
import { currentRoutingSpine, startRoutingSpine, startSpineTimers, stopRoutingSpine } from "../routing/spine.ts";
import { spineStart } from "../routing/spine-health.ts";
import { DATABASE_RETRY_MS, TIMER_KINDS } from "../routing/timers.ts";
import { lockFile } from "../testing/locked-file.ts";
import { testClock } from "../testing/test-clock.ts";
import { BACKUP_KEEP, scheduledBackups } from "./backup.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { HDB_FILE_NAME, HdbOpenError, openHdb } from "./open.ts";
import { recordStoreUse } from "./store-health.ts";
import { closeStore, currentStore, onStoreFailureChanged, openStore, storeFailure } from "./store.ts";

const selection = { instanceId: "instance-a", model: "model-a" };
const DAY_MS = 86_400_000;
const tempDir = () => mkdtempSync(join(tmpdir(), "omb-store-"));

afterEach(() => {
  stopRoutingSpine();
  closeStore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A clock that Date.now follows, so stores of several starts share it. */
function movingClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  return testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
}

/** Every row of every table, but for what a start and the copies write. */
function records(dataDir: string): Record<string, unknown[]> {
  const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'boots' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    return Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"${name === "timers" ? " WHERE kind <> 'backup'" : ""}`).all()]));
  } finally {
    db.close();
  }
}

describe("the store without routing", () => {
  it("opens hattera.db, records the start, and closes it cleanly in one file", async () => {
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3" });
    expect(currentStore()).toBe(store);
    expect(currentRoutingSpine()).toBeNull();
    expect(spineStart()).toEqual({ state: "off" });
    await store.start();
    const { bootId } = store.hdb;
    closeStore();
    expect(currentStore()).toBeNull();
    expect(readdirSync(dataDir)).toEqual([HDB_FILE_NAME]);
    const again = openStore({ dataDir, appVersion: "1.2.3" });
    expect(again.hdb.db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(bootId)).toEqual({ clean_exit: 1 });
  });

  it("has one writer: a second open is refused, and the spine works on the same one", () => {
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3" });
    expect(() => openStore({ dataDir, appVersion: "1.2.3" })).toThrow(/already open/);
    const spine = startRoutingSpine({ store, dataDir });
    expect(spine.hdb).toBe(store.hdb);
    expect(spine.timers).toBe(store.timers);
    expect(spine.outbox).toBe(store.outbox);
    stopRoutingSpine();
    expect(currentStore()).toBe(store);
    expect(store.hdb.db.isOpen).toBe(true);
    expect(store.hdb.db.prepare("SELECT count(*) AS n FROM boots").get()).toEqual({ n: 1 });
  });

  it("keeps 7 daily and 4 weekly copies, no hourly one, and bounds its timer and process rows", async () => {
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    // What more than half a year of an hourly timer left behind.
    const fired = store.hdb.db.prepare("INSERT INTO timers (id, kind, ref, due_at, fired_at, state, created_at) VALUES (?, 'backup', 'hourly', ?, ?, 'fired', ?)");
    for (let day = 1; day <= 200; day += 1) {
      const at = Date.now() - day * DAY_MS;
      fired.run(`old-${day}`, at, at, at);
    }
    store.hdb.db.prepare("INSERT INTO run_processes (id, pid, boot_id, state, started_at, ended_at) VALUES ('old', 1, ?, 'exited', 1, 2)").run(store.hdb.bootId);
    await store.start();
    await clock.advance(5 * 7 * DAY_MS);
    expect(scheduledBackups(dataDir, "hourly")).toEqual([]);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(BACKUP_KEEP.daily);
    expect(scheduledBackups(dataDir, "weekly")).toHaveLength(BACKUP_KEEP.weekly);
    const oldest = store.hdb.db.prepare("SELECT min(fired_at) AS at FROM timers WHERE state = 'fired'").get() as { at: number };
    expect(oldest.at).toBeGreaterThanOrEqual(Date.now() - 90 * DAY_MS - 3_600_000);
    expect(store.hdb.db.prepare("SELECT count(*) AS n FROM run_processes").get()).toEqual({ n: 0 });
    expect(store.timers.pending().map((timer) => timer.ref).sort()).toEqual(["daily", "hourly", "weekly"]);
  }, 60_000);

  it("retries a delivery that failed, for whoever handles the outbox", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const store = openStore({ dataDir: tempDir(), appVersion: "1.2.3", timerAlarm: clock.alarm });
    let tries = 0;
    store.outbox.handle("notify_owner", () => {
      tries += 1;
      if (tries === 1) throw new Error("not now");
    });
    const row = store.outbox.enqueue({ key: "k", kind: "notify_owner", target: "owner", payload: null });
    await store.start();
    expect(store.outbox.get(row.id)!.deliveredAt).toBeNull();
    await clock.advance(60_000);
    expect(tries).toBe(2);
    expect(store.outbox.get(row.id)!.deliveredAt).not.toBeNull();
  });
});

describe("routing switched on, off and on again", () => {
  it("leaves its runs, timers and announcements untouched and unreported while off, and goes on with them after", async () => {
    const clock = movingClock();
    const said = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "log").mockImplementation(() => {})];
    const dataDir = tempDir();
    const open = () => openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });

    const first = startRoutingSpine({ store: open(), dataDir });
    await startSpineTimers();
    const run = (threadId: string) => {
      const made = first.runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: `bot-${threadId}`, threadId, sessionKey: threadId, requester: { botId: "lead", threadId: "t-lead" } });
      first.runs.transition(made.id, "running");
      return made.id;
    };
    const waiting = run("t-wait");
    const working = run("t-work");
    // A cut turn that used a tool is not run again: its lead hears it.
    first.onToolCall("t-work", "bot-t-work");
    first.runs.transition(waiting, "waiting", { waitKind: "quota" });
    first.timers.schedule("run_resume", waiting, Date.now() + 3_600_000);
    first.timers.schedule("review_recheck", "chain-1", Date.now() + 1_000);
    first.timers.schedule("outbox_retry", "row-1", Date.now() + 1_000);
    const announced = first.outbox.enqueue({ key: "wake:x", kind: "wake_requester", target: "lead", payload: null });
    stopRoutingSpine();
    closeStore();
    const before = records(dataDir);

    // Two starts with routing off, long past every due time.
    for (let start = 0; start < 2; start += 1) {
      for (const spy of said) spy.mockClear();
      const store = open();
      await store.start();
      await clock.advance(3 * DAY_MS);
      closeStore();
      for (const spy of said) expect(spy).not.toHaveBeenCalled();
      expect(records(dataDir)).toEqual(before);
    }
    // Runs that only wait are no work under way: no copy an hour for them.
    expect(scheduledBackups(dataDir, "hourly")).toEqual([]);

    const again = startRoutingSpine({ store: open(), dataDir });
    expect(again.boot.order).toEqual(["orphan-sweep", "cut-turns", "waiting-runs", "reconcile"]);
    expect(again.runs.get(waiting)!.status).toBe("waiting");
    expect(again.runs.get(working)).toMatchObject({ status: "interrupted", interruptReason: "upgrade" });
    const events: string[] = [];
    again.timers.handle("run_resume", (timer) => void events.push(`resume ${timer.ref}`));
    again.outbox.handle("wake_requester", (row) => void events.push(`wake ${row.key}`));
    await startSpineTimers();
    expect(events).toEqual(["wake wake:x", `wake wake:${working}`, `resume ${waiting}`]);
    expect(again.outbox.get(announced.id)!.deliveredAt).not.toBeNull();
    // Its own kinds are reported again when nobody handles them.
    expect(said[0]!.mock.calls.flat().join("\n")).toContain("no handler takes review_recheck");
  });

  it("a spine that fails to start leaves the store at work and nothing of itself", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    expect(() => startRoutingSpine({ store, dataDir, v1Models: () => { throw new Error("no models"); } })).toThrow("no models");
    expect(currentRoutingSpine()).toBeNull();
    expect(spineStart()).toMatchObject({ state: "failed", reason: "no models" });
    expect(currentStore()).toBe(store);
    const kinds = TIMER_KINDS.filter((kind) => kind !== "backup");
    for (const kind of kinds) store.timers.schedule(kind, "mine", Date.now());
    await store.start();
    await clock.advance(DAY_MS);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(1);
    expect(kinds.map((kind) => store.timers.history(kind, "mine").map((timer) => timer.state))).toEqual(kinds.map(() => ["pending"]));
    // What it had set for the engines is gone: that reads the store, which
    // an engine in a folder would do when it is long closed.
    closeStore();
    const engine = spawnCli(process.execPath, ["-e", ""], { env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"], cwd: tempDir() }, {});
    await new Promise((resolve) => engine.once("exit", resolve));
    expect(engine.exitCode).toBe(0);
  });

  it("a spine that stops no longer asks for hourly copies", async () => {
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    const spine = startRoutingSpine({ store, dataDir });
    spine.runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: "t", sessionKey: "t" });
    await startSpineTimers();
    await clock.advance(2 * 3_600_000);
    expect(scheduledBackups(dataDir, "hourly")).toHaveLength(2);
    stopRoutingSpine();
    await clock.advance(3 * 3_600_000);
    expect(scheduledBackups(dataDir, "hourly")).toHaveLength(2);
  });
});

describe("a store that fails while it runs", () => {
  it("is told once with its reason, and is no failure any more once it works again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const dataDir = tempDir();
    const changes: (string | undefined)[] = [];
    const quiet = onStoreFailureChanged(() => changes.push(storeFailure()?.status));
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    await store.start();
    store.hdb.db.exec("PRAGMA query_only = ON");
    await clock.advance(DAY_MS);
    const failure = storeFailure();
    expect(failure).toMatchObject({ status: "failing", at: expect.any(Number) });
    expect(String((failure!.error as Error).message)).toContain("readonly");
    await clock.advance(DAY_MS);
    expect(storeFailure()).toEqual(failure);
    expect(changes).toEqual(["failing"]);
    store.hdb.db.exec("PRAGMA query_only = OFF");
    await clock.advance(DATABASE_RETRY_MS);
    expect(storeFailure()).toBeNull();
    expect(changes).toEqual(["failing", undefined]);
    // A program that cannot be recorded is the same trouble.
    store.hdb.db.exec("PRAGMA query_only = ON");
    const program = () => spawnCli(process.execPath, ["-e", ""], { env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"] }, {});
    program();
    expect(storeFailure()).toMatchObject({ status: "failing" });
    closeStore();
    expect(storeFailure()).toBeNull();
    quiet();
  }, 60_000);

  it("says the newer reason of what goes on failing, and is told of it", () => {
    const changes: unknown[] = [];
    const quiet = onStoreFailureChanged(() => changes.push((storeFailure()?.error as Error | undefined)?.message));
    expect(recordStoreUse("one", "full", 1)).toBe(true);
    expect(recordStoreUse("one", "full", 2)).toBe(false);
    expect(recordStoreUse("one", "damaged", 3)).toBe(false);
    expect(storeFailure()).toMatchObject({ at: 1 });
    recordStoreUse("two", "locked", 4);
    recordStoreUse("one", null, 5);
    recordStoreUse("two", null, 6);
    expect(changes).toEqual(["full", "damaged", "locked", undefined]);
    quiet();
  });

  it("tries a copy that could not be made again every hour, and says so until there is one", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    await store.start();
    // A file where the folder of the copies should be.
    writeFileSync(join(dataDir, "backups"), "");
    await clock.advance(DAY_MS + 3 * 3_600_000);
    expect(storeFailure()).toMatchObject({ status: "failing" });
    expect(said.mock.calls.filter(([line]) => String(line).includes("copy"))).toHaveLength(1);
    rmSync(join(dataDir, "backups"));
    await clock.advance(3_600_000);
    expect(storeFailure()).toBeNull();
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(1);
    await clock.advance(DAY_MS);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(2);
  });

  it("counts a copy that was made as made when an old one cannot go, which keeps no other from going", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    await store.start();
    await clock.advance(BACKUP_KEEP.daily * DAY_MS);
    const locked = scheduledBackups(dataDir, "daily")[0]!;
    const unlock = lockFile(locked);
    try {
      await clock.advance(3 * DAY_MS + 5 * 3_600_000);
      const kept = scheduledBackups(dataDir, "daily");
      expect(kept).toHaveLength(BACKUP_KEEP.daily + 1);
      expect(kept[0]).toBe(locked);
      expect(storeFailure()).toBeNull();
      expect(said.mock.calls.flat().map(String)).toEqual(Array(3).fill(expect.stringContaining(`${basename(locked)} could not be removed`)));
    } finally {
      unlock();
    }
    await clock.advance(DAY_MS);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(BACKUP_KEEP.daily);
    expect(existsSync(locked)).toBe(false);
  });

  it("keeps the copy just taken when a clock that was wrong left copies of a later year", async () => {
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    mkdirSync(join(dataDir, "backups"));
    for (const kind of ["daily", "weekly"] as const) {
      for (let day = 1; day <= BACKUP_KEEP[kind]; day += 1) writeFileSync(join(dataDir, "backups", `hattera-scheduled-${kind}-2131-01-0${day}T00-00-00-000Z.db`), "");
    }
    await store.start();
    const ofNow = (kind: "daily" | "weekly") => scheduledBackups(dataDir, kind).filter((file) => !file.includes(`${kind}-2131`));
    const taken = new Set<string>();
    for (let day = 1; day <= 8; day += 1) {
      await clock.advance(DAY_MS);
      expect(ofNow("daily"), `day ${day}`).toHaveLength(1);
      taken.add(ofNow("daily")[0]!);
    }
    expect(taken.size).toBe(8);
    // The week's copy stays though a daily one was made after it.
    expect(ofNow("weekly")).toHaveLength(1);
  });

  it("still starts its timers when what was not delivered cannot be read, and delivers it later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = movingClock();
    const dataDir = tempDir();
    const store = openStore({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
    const heard: string[] = [];
    store.outbox.handle("notify_owner", (row) => void heard.push(row.key));
    store.outbox.enqueue({ key: "k-1", kind: "notify_owner", target: "owner", payload: {} });
    store.hdb.db.exec("ALTER TABLE outbox RENAME TO hidden");
    await store.start();
    expect(storeFailure()).toMatchObject({ status: "failing" });
    store.hdb.db.exec("ALTER TABLE hidden RENAME TO outbox");
    await clock.advance(DATABASE_RETRY_MS);
    expect(heard).toEqual(["k-1"]);
    expect(storeFailure()).toBeNull();
    await clock.advance(DAY_MS);
    expect(scheduledBackups(dataDir, "daily")).toHaveLength(1);
  });
});

describe("a store that cannot be opened", () => {
  const failing = (dataDir: string) => {
    expect(() => openStore({ dataDir, appVersion: "1.2.3" })).toThrow();
    expect(currentStore()).toBeNull();
    const failure = storeFailure();
    expect(failure).toMatchObject({ status: "not_opened", at: expect.any(Number) });
    return failure!.error;
  };

  it("made by a newer version: says so, leaves the file alone, and opens once it can", () => {
    const dataDir = tempDir();
    const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME));
    db.exec(`PRAGMA user_version = ${HDB_MIGRATIONS.at(-1)!.number + 1}`);
    db.close();
    expect(failing(dataDir)).toMatchObject({ code: "schema_too_new" });
    expect(readdirSync(dataDir)).toEqual([HDB_FILE_NAME]);
    openStore({ dataDir: tempDir(), appVersion: "1.2.3" });
    expect(storeFailure()).toBeNull();
  });

  it("with a migration that fails: names the copy taken before it", () => {
    const dataDir = tempDir();
    const at = HDB_MIGRATIONS.findIndex((migration) => migration.name === "0015_pool_vendor_source");
    const older = openHdb({ dataDir, appVersion: "1.2.2", migrations: HDB_MIGRATIONS.slice(0, at) });
    older.db.exec("ALTER TABLE pool_entries ADD COLUMN vendor_source TEXT");
    older.close();
    const error = failing(dataDir);
    expect(error).toBeInstanceOf(HdbOpenError);
    expect(error).toMatchObject({ code: "migration_failed" });
    expect(existsSync((error as HdbOpenError).backupFile!)).toBe(true);
  });

  it("damaged: says what to do, in words a Needs you item holds whole, and leaves the file alone", () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, HDB_FILE_NAME), "not a database, only words");
    const { message } = failing(dataDir) as Error;
    expect(message).toMatch(/is damaged\. Stop Hattera, move hattera\.db, .* Lost with the old one: .* stay\.$/);
    expect(message.length).toBeLessThanOrEqual(NEEDS_YOU_TEXT_CHARS);
    expect(readFileSync(join(dataDir, HDB_FILE_NAME), "utf8")).toBe("not a database, only words");
  });

  it("in a folder that cannot be written: says so, and the spine says the same and stays off", () => {
    const blocker = join(tempDir(), "not-a-folder");
    writeFileSync(blocker, "");
    const dataDir = join(blocker, "data");
    const error = failing(dataDir);
    expect(() => startRoutingSpine({ store: currentStore(), dataDir })).toThrow((error as Error).message);
    expect(currentRoutingSpine()).toBeNull();
    expect(spineStart()).toMatchObject({ state: "failed", reason: (error as Error).message });
  });

  it("a close that fails is said and never thrown", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = openStore({ dataDir: tempDir(), appVersion: "1.2.3" });
    store.hdb.db.exec("PRAGMA query_only = ON");
    closeStore();
    expect(said).toHaveBeenCalledWith(expect.stringContaining("not closed cleanly"));
    expect(store.hdb.db.isOpen).toBe(false);
  });
});
