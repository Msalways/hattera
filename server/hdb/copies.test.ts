// Copies of hattera.db count only when they are whole, one is made once for
// an update that keeps failing, and the way back that a message names works.
// Every database is a fixture in its own temporary folder.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NEEDS_YOU_TEXT_CHARS } from "../needs-you/sources.ts";
import { backupsDir, scheduledBackups, takeScheduledBackup } from "./backup.ts";
import { lockFile } from "../testing/locked-file.ts";
import type { HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { HDB_FILE_NAME, HdbOpenError, openHdb } from "./open.ts";
import { restoreHdb, RestoreRefused } from "./restore.ts";
import { closeStore, openStore, storeFailure } from "./store.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-copies-"));
const copies = (dataDir: string) => (existsSync(backupsDir(dataDir)) ? readdirSync(backupsDir(dataDir)).sort() : []);
const appVersion = "1.2.3";
afterEach(() => {
  closeStore();
  vi.restoreAllMocks();
});

/** The disk is full after a part of the copy was written. */
function fullDisk(part: string) {
  const real = DatabaseSync.prototype.exec;
  return vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    const into = /^VACUUM INTO '(.*)'$/.exec(sql);
    if (!into) return real.call(this, sql);
    writeFileSync(into[1]!, part);
    throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
  });
}

/** Schema 1 and 2, the second failing while `broken`. */
const migrations = (broken: () => boolean): HdbMigration[] => [
  HDB_MIGRATIONS[0]!,
  { number: HDB_MIGRATIONS[0]!.number + 1, name: "next", sql: "CREATE TABLE next (id TEXT)", data: () => { if (broken()) throw new Error("no"); } },
];

describe("a copy of hattera.db", () => {
  it.each([["an empty file", ""], ["half a file", "SQLite format 3\u0000 and no more"]])("that failed leaves nothing, not even %s, and takes no place", (_what, part) => {
    const dataDir = tempDir();
    const hdb = openHdb({ dataDir, appVersion });
    try {
      const good = takeScheduledBackup(hdb.db, dataDir, "daily", 1_000);
      const disk = fullDisk(part);
      expect(() => takeScheduledBackup(hdb.db, dataDir, "daily", 2_000)).toThrow("disk is full");
      disk.mockRestore();
      expect(copies(dataDir)).toEqual([good.slice(backupsDir(dataDir).length + 1)]);
    } finally { hdb.close(); }
  });

  it("is not there under its name before it is whole, and a cut one goes with the next", () => {
    const dataDir = tempDir();
    const hdb = openHdb({ dataDir, appVersion });
    try {
      mkdirSync(backupsDir(dataDir), { recursive: true });
      // A start that was killed halfway, and files that are not ours.
      for (const name of ["hattera-scheduled-daily-1970-01-01T00-00-00-000Z.db.partial", "hattera-scheduled-daily-1970-01-01T00-00-00-000Z.db.partial-journal", "mine.db.partial", "hattera-notes.txt"]) writeFileSync(join(backupsDir(dataDir), name), "");
      expect(scheduledBackups(dataDir, "daily")).toEqual([]);
      const written: string[] = [];
      const real = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
        real.call(this, sql);
        if (sql.startsWith("VACUUM INTO")) written.push(...scheduledBackups(dataDir, "daily"));
      });
      const file = takeScheduledBackup(hdb.db, dataDir, "daily", 2_000);
      expect(written).toEqual([]);
      expect(scheduledBackups(dataDir, "daily")).toEqual([file]);
      expect(copies(dataDir)).toEqual(["hattera-notes.txt", file.slice(backupsDir(dataDir).length + 1), "mine.db.partial"].sort());
    } finally { hdb.close(); }
  });

  it("without our records is refused by a restore, and by the one who makes it", async () => {
    const dataDir = tempDir();
    openHdb({ dataDir, appVersion }).close();
    const empty = join(dataDir, "empty.db");
    writeFileSync(empty, "");
    await expect(restoreHdb({ dataDir, backupFile: empty, appVersion })).rejects.toThrow(/holds no records of Hattera/);
    const hdb = openHdb({ dataDir, appVersion });
    const real = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      const into = /^VACUUM INTO '(.*)'$/.exec(sql);
      if (into) writeFileSync(into[1]!, "");
      else real.call(this, sql);
    });
    try {
      expect(() => takeScheduledBackup(hdb.db, dataDir, "daily", 1_000)).toThrow(/not whole/);
      expect(copies(dataDir)).toEqual([]);
    } finally { hdb.close(); }
  });
});

describe("the copy before an update", () => {
  it("is taken once for an update that fails at every start, and again once a start worked in between", () => {
    const dataDir = tempDir();
    let broken = true;
    let at = Date.parse("2027-01-01T00:00:00.000Z");
    const now = () => new Date(at += 1_000);
    const older = () => openHdb({ dataDir, appVersion, now, migrations: migrations(() => false).slice(0, 1) });
    const update = () => openHdb({ dataDir, appVersion, now, migrations: migrations(() => broken) });
    older().close();
    const taken = [1, 2, 3].map(() => {
      try { update(); return "opened"; } catch (error) { return (error as HdbOpenError).backupFile; }
    });
    expect(copies(dataDir)).toHaveLength(1);
    expect(new Set(taken)).toEqual(new Set([join(backupsDir(dataDir), copies(dataDir)[0]!)]));
    // The person went back to the older version and worked on.
    older().close();
    expect(update).toThrow(/failed/);
    expect(copies(dataDir)).toHaveLength(2);
    // And a kept copy that broke is not relied on, though its boots read well.
    const kept = join(backupsDir(dataDir), copies(dataDir).at(-1)!);
    const bytes = readFileSync(kept);
    writeFileSync(kept, bytes.fill(0xff, 4096, 8192));
    expect(update).toThrow(/failed/);
    expect(copies(dataDir)).toHaveLength(3);
    broken = false;
    const opened = update();
    expect(opened.backupFile).toBe(join(backupsDir(dataDir), copies(dataDir).at(-1)!));
    opened.close();
  });

  it("that fails stops the update, leaves nothing, and is tried again at the next start", () => {
    const dataDir = tempDir();
    openHdb({ dataDir, appVersion, migrations: migrations(() => false).slice(0, 1) }).close();
    const update = () => openHdb({ dataDir, appVersion, migrations: migrations(() => false) });
    const disk = fullDisk("");
    expect(update).toThrow(/could not be backed up .* nothing was migrated: database or disk is full/);
    expect(copies(dataDir)).toEqual([]);
    disk.mockRestore();
    const opened = update();
    expect(opened.schemaVersion).toBe(HDB_MIGRATIONS[0]!.number + 1);
    opened.close();
    expect(copies(dataDir)).toHaveLength(1);
  });
});

describe("a copy that a kill cut off", () => {
  const stamp = "2027-01-01T00-00-00-000Z";

  it("is gone after the next start, and nothing that is not ours", () => {
    const dataDir = tempDir();
    openHdb({ dataDir, appVersion }).close();
    const cut = [`hattera-scheduled-daily-${stamp}.db.partial`, `hattera-scheduled-daily-${stamp}.db.partial-journal`, `hattera-1.0.0-beta.1-s61-${stamp}-2.db.partial`, `hattera-pre-restore-${stamp}.db.partial`];
    const others = [`hattera-scheduled-daily-${stamp}.db.partial.txt`, "hattera-mine.db.partial", `my-hattera-scheduled-daily-${stamp}.db.partial`, "notes.partial"];
    mkdirSync(backupsDir(dataDir), { recursive: true });
    for (const name of [...cut, ...others]) writeFileSync(join(backupsDir(dataDir), name), "half");
    mkdirSync(join(backupsDir(dataDir), `hattera-0.0.1-s1-${stamp}.db.partial`));
    expect(scheduledBackups(dataDir, "daily")).toEqual([]);
    openStore({ dataDir, appVersion });
    expect(copies(dataDir)).toEqual([...others, `hattera-0.0.1-s1-${stamp}.db.partial`].sort());
  });

  it("that cannot go keeps neither the others from going nor a new copy from being made", () => {
    const dataDir = tempDir();
    openHdb({ dataDir, appVersion }).close();
    const [locked, other] = ["a", "b"].map((version) => join(backupsDir(dataDir), `hattera-${version}-s1-${stamp}.db.partial`)) as [string, string];
    mkdirSync(backupsDir(dataDir), { recursive: true });
    for (const file of [locked, other]) writeFileSync(file, "half");
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const unlock = lockFile(locked);
    try {
      const store = openStore({ dataDir, appVersion });
      expect([existsSync(locked), existsSync(other)]).toEqual([true, false]);
      expect(said.mock.calls.flat().join()).toContain("could not be removed");
      expect(existsSync(takeScheduledBackup(store.hdb.db, dataDir, "daily", 1_000))).toBe(true);
    } finally {
      unlock();
    }
  });

  it("is refused by a restore under any name, in words that say what it is", async () => {
    const dataDir = tempDir();
    const hdb = openHdb({ dataDir, appVersion });
    const good = takeScheduledBackup(hdb.db, dataDir, "daily", 1_000);
    hdb.close();
    const restore = (backupFile: string) => restoreHdb({ dataDir, backupFile, appVersion });
    const as = (name: string, bytes: Buffer) => {
      const file = join(tempDir(), name);
      writeFileSync(file, bytes);
      return file;
    };
    const bytes = readFileSync(good);
    // Whole or not, a name of a copy under way is none.
    await expect(restore(as("a.db.partial", bytes))).rejects.toThrow(/a\.db\.partial was still being written when Hattera stopped, so it is not whole\. Choose another copy\./);
    const holed = Buffer.from(bytes);
    holed.fill(0xff, 4096, 8192);
    for (const file of [as("half.db", bytes.subarray(0, bytes.length / 2)), as("holed.db", holed), as("text.db", Buffer.from("no database ".repeat(500)))]) {
      await expect(restore(file)).rejects.toThrow(new RestoreRefused(`${file} is damaged, so nothing was restored. Choose another copy.`));
    }
    // Its journal beside it: SQLite would first have to undo what was cut.
    const cut = join(tempDir(), "cut.db");
    const db = new DatabaseSync(cut);
    db.exec("PRAGMA cache_spill = 1; PRAGMA cache_size = 5; CREATE TABLE t (x); INSERT INTO t VALUES (1); BEGIN; INSERT INTO t WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 500) SELECT randomblob(2000) FROM c");
    const torn = as("torn.db", readFileSync(cut));
    writeFileSync(`${torn}-journal`, readFileSync(`${cut}-journal`));
    db.exec("ROLLBACK");
    db.close();
    await expect(restore(torn)).rejects.toThrow(new RestoreRefused(`${torn} is damaged, so nothing was restored. Choose another copy.`));
  });
});

describe("the room on the disk", () => {
  const MB = 1024 * 1024;

  it("is left to the rest when the store is not there yet, and it is made at a start with enough", () => {
    const dataDir = tempDir();
    expect(() => openStore({ dataDir, appVersion, freeBytes: () => 1.6 * MB })).toThrow("hattera.db was not opened: 1.6 MB are free, and it needs 11 MB. 8 MB of them stay free for bots and chats. Make room, then start Hattera again.");
    expect(storeFailure()).toMatchObject({ status: "not_opened" });
    expect(readdirSync(dataDir)).toEqual([]);
    expect(() => openStore({ dataDir, appVersion, freeBytes: () => 11 * MB - 1 })).toThrow("11 MB");
    openStore({ dataDir, appVersion, freeBytes: () => 11 * MB });
    expect(storeFailure()).toBeNull();
  });

  it("is asked in the same way for a file that a first start left without a store in it", () => {
    for (const left of ["an empty file", "a file with nothing recorded"]) {
      const dataDir = tempDir();
      const file = join(dataDir, HDB_FILE_NAME);
      writeFileSync(file, "");
      if (left !== "an empty file") {
        const db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode = WAL");
        db.close();
      }
      const { size } = statSync(file);
      expect(() => openStore({ dataDir, appVersion, freeBytes: () => 11 * MB - 1 }), left).toThrow(/^hattera\.db was not opened: .* it needs 11 MB\./);
      expect(statSync(file).size).toBe(size);
      openStore({ dataDir, appVersion, freeBytes: () => 11 * MB });
      closeStore();
    }
  });

  it("is not asked for a store that is up to date, and a disk that does not say is no reason", () => {
    const dataDir = tempDir();
    openStore({ dataDir, appVersion, freeBytes: () => { throw new Error("not supported"); } });
    closeStore();
    openStore({ dataDir, appVersion, freeBytes: () => 0 });
    expect(storeFailure()).toBeNull();
  });

  it("is counted with the copy before an update, or without it when an earlier start took it", () => {
    const dataDir = tempDir();
    let broken = true;
    const first = openHdb({ dataDir, appVersion, migrations: migrations(() => false).slice(0, 1) });
    first.db.exec("CREATE TABLE ballast (x); INSERT INTO ballast VALUES (randomblob(5000000))");
    first.close();
    const size = statSync(join(dataDir, HDB_FILE_NAME)).size;
    const update = (free: number) => openHdb({ dataDir, appVersion, migrations: migrations(() => broken), freeBytes: () => free });
    const before = readFileSync(join(dataDir, HDB_FILE_NAME));
    expect(() => update(2 * size + 11 * MB - 1)).toThrow(/hattera\.db was not opened: .* MB are free, and it needs /);
    expect(copies(dataDir)).toEqual([]);
    expect(readFileSync(join(dataDir, HDB_FILE_NAME)).equals(before)).toBe(true);
    expect(() => update(2 * size + 11 * MB)).toThrow(/no/);
    expect(copies(dataDir)).toHaveLength(1);
    broken = false;
    expect(() => update(size + 11 * MB - 1)).toThrow(/was not opened/);
    update(size + 11 * MB).close();
  });

  it("is not taken by a copy either", () => {
    const dataDir = tempDir();
    const hdb = openHdb({ dataDir, appVersion });
    try {
      const size = (hdb.db.prepare("SELECT page_count * page_size AS size FROM pragma_page_count, pragma_page_size").get() as { size: number }).size;
      expect(() => takeScheduledBackup(hdb.db, dataDir, "daily", 1_000, () => size + 8 * MB - 1)).toThrow(/too little room: .* MB are free, and it needs /);
      expect(copies(dataDir)).toEqual([]);
      takeScheduledBackup(hdb.db, dataDir, "daily", 1_000, () => size + 8 * MB);
      expect(copies(dataDir)).toHaveLength(1);
    } finally { hdb.close(); }
  });
});

describe("a hattera.db of a newer version", () => {
  it("names a way back that works, in words a Needs you item holds whole", async () => {
    const dataDir = tempDir();
    const kept = openHdb({ dataDir, appVersion });
    const copy = takeScheduledBackup(kept.db, dataDir, "daily", Date.now());
    kept.db.exec(`PRAGMA user_version = ${kept.schemaVersion + 1}`);
    kept.close();
    let message = "";
    try { openHdb({ dataDir, appVersion }); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/Update Hattera, or stop it, move hattera\.db, hattera\.db-wal and hattera\.db-shm out of its data folder, and start it again: it makes a new file\./);
    expect(message).toContain('stop it and run "hattera db restore FILE"');
    expect(message.length).toBeLessThanOrEqual(NEEDS_YOU_TEXT_CHARS);
    // Restoring at once is refused with the same way.
    const restore = () => restoreHdb({ dataDir, backupFile: copy, appVersion });
    await expect(restore()).rejects.toThrow(/newer .* move hattera\.db, hattera\.db-wal and hattera\.db-shm out/s);
    const elsewhere = tempDir();
    for (const name of [HDB_FILE_NAME, `${HDB_FILE_NAME}-wal`, `${HDB_FILE_NAME}-shm`]) if (existsSync(join(dataDir, name))) renameSync(join(dataDir, name), join(elsewhere, name));
    await expect(restore()).rejects.toThrow(/start Hattera once so that it makes one, stop it, then restore/);
    openHdb({ dataDir, appVersion }).close();
    await restore();
    const back = openHdb({ dataDir, appVersion });
    expect(back.db.prepare("SELECT 1 AS n FROM boots WHERE id = ?").get(kept.bootId)).toEqual({ n: 1 });
    back.close();
  });

  it("and a damaged one is refused by a restore with the way out, not with SQLite's words", async () => {
    const dataDir = tempDir();
    const kept = openHdb({ dataDir, appVersion });
    const copy = takeScheduledBackup(kept.db, dataDir, "daily", Date.now());
    kept.close();
    writeFileSync(join(dataDir, HDB_FILE_NAME), "not a database, only words");
    const refused = await restoreHdb({ dataDir, backupFile: copy, appVersion }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RestoreRefused);
    expect((refused as Error).message).toMatch(/hattera\.db is damaged\. Stop Hattera, move /);
  });
});
