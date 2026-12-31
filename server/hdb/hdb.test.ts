// P1-01 acceptance tests: hattera.db skeleton, versioned schema, migration
// log, backup before migration. Every test opens a database in its own
// temporary data folder; nothing here reads or writes a live data folder.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { appendOnlySql, HdbOpenError, openHdb, type Hdb } from "./open.ts";
import { sharedVersion, type HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { createRunStore } from "../routing/runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), "omb-hdb-"));
}

function open(dataDir: string, migrations: readonly HdbMigration[] = HDB_MIGRATIONS, appVersion = "9.9.9"): Hdb {
  const hdb = openHdb({ dataDir, appVersion, migrations });
  opened.push(hdb);
  return hdb;
}

function userVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// Two small fake migrations stand in for later slices, so these tests do not
// depend on what the real schema holds.
const fakeOne: HdbMigration = { number: 1, name: "0001_fake_meta", sql: "CREATE TABLE migrations (number INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL, app_version TEXT NOT NULL) STRICT; CREATE TABLE boots (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, app_version TEXT NOT NULL, clean_exit INTEGER NOT NULL DEFAULT 0) STRICT;" };
const fakeTwo: HdbMigration = { number: 2, name: "0002_fake_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;" };
const fakeThree: HdbMigration = {
  number: 3,
  name: "0003_fake_tags",
  sql: "CREATE TABLE tags (id INTEGER PRIMARY KEY, tag TEXT NOT NULL) STRICT;",
  data: (db) => db.prepare("INSERT INTO tags (tag) VALUES (?)").run("seeded"),
};

describe("hattera.db open and migrate (P1-01)", () => {
  it("creates hattera.db at the latest version with one migrations row per file and one boots row", () => {
    const dataDir = tempDataDir();
    const hdb = open(dataDir);
    const latest = Math.max(...HDB_MIGRATIONS.map((migration) => migration.number));
    expect(hdb.file).toBe(join(dataDir, "hattera.db"));
    expect(existsSync(hdb.file)).toBe(true);
    expect(hdb.schemaVersion).toBe(latest);
    expect(Number((hdb.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(sharedVersion(HDB_MIGRATIONS));
    const rows = hdb.db.prepare("SELECT number, name, checksum, app_version FROM (SELECT * FROM migrations UNION ALL SELECT * FROM added_migrations) ORDER BY number").all();
    expect(rows.map((row) => row.number)).toEqual(HDB_MIGRATIONS.map((migration) => migration.number));
    expect(rows.every((row) => row.app_version === "9.9.9" && typeof row.checksum === "string" && row.checksum.length === 64)).toBe(true);
    const boots = hdb.db.prepare("SELECT id, app_version, clean_exit FROM boots").all();
    expect(boots).toEqual([{ id: hdb.bootId, app_version: "9.9.9", clean_exit: 0 }]);
    expect(hdb.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(hdb.db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    // A fresh database has nothing to lose, so nothing is backed up.
    expect(hdb.backupFile).toBeNull();
    expect(existsSync(join(dataDir, "backups"))).toBe(false);
  });

  it("applies 0099 to a file that already has 0100: old reviews are not known to be independent, and merged work is marked", () => {
    const dataDir = tempDataDir();
    // 0110 reads the column 0099 adds, so it waits for it too.
    const before = openHdb({ dataDir, appVersion: "1.0.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number !== 99 && migration.number < 110) });
    expect(before.db.prepare("SELECT 1 FROM migrations WHERE number = 100").get()).toBeDefined();
    // Rows as main writes them: a reviewed run whose slice was merged, and one still to merge.
    before.db.exec("PRAGMA foreign_keys = OFF");
    const slice = before.db.prepare("INSERT INTO workspaces (id, project_id, component_id, kind, purpose, state, path_rel, place_id, created_at, updated_at) VALUES (?, 'p', 'c', 'k', 'slice', ?, ?, 'host', 1, 1)");
    slice.run("merged", "merged", "merged");
    slice.run("open", "ready", "open");
    const runs = createRunStore(before);
    const [old, still] = ["merged", "open"].map((workspaceId) => {
      const run = runs.create({ kind: "delegation", requested: { instanceId: "acct", model: "m" }, selectionSource: "lead", botId: "bot", threadId: workspaceId, sessionKey: workspaceId, workspaceId });
      runs.transition(run.id, "running");
      return runs.transition(run.id, "succeeded").id;
    }) as [string, string];
    before.db.prepare("INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, wake_each, created_at, updated_at, ended_at) VALUES (?1, ?1, 'normal', 1, 'preferred', 1, 'passed', 1, ?1, 0, 1, 1, 1)").run(old);
    before.db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at, verdict, outcome) VALUES (?1, ?2, 'review', 1, ?2, 1, 'approve', 'passed')").run(still, old);
    runs.setReviewState([old], "passed");
    before.close();
    const after = open(dataDir);
    expect(after.db.prepare("SELECT max(number) AS latest, count(*) FILTER (WHERE number = 99) AS found FROM migrations").get()).toEqual({ latest: sharedVersion(HDB_MIGRATIONS), found: 1 });
    const columns = (table: string) => (after.db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((row) => row.name);
    expect(columns("review_runs")).toContain("independence");
    expect(columns("runs")).toEqual(expect.arrayContaining(["merged_at", "merged_into", "model_identity_json"]));
    const now = createRunStore(after);
    expect(after.db.prepare("SELECT independence FROM review_runs").all()).toEqual([{ independence: null }]);
    expect(now.reviewedByAnother(now.get(old)!)).toBe(false);
    expect([now.mergeOf(old), now.mergeOf(still)]).toEqual([{ into: null }, null]);
  });

  it("applies 0110: a review known to be independent was another bot's, and of any other nothing is claimed", () => {
    const dataDir = tempDataDir();
    const before = openHdb({ dataDir, appVersion: "1.0.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 110) });
    before.db.exec("PRAGMA foreign_keys = OFF");
    const review = before.db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at, verdict, outcome, independence) VALUES (?, 'c', 'review', ?, 'work', 1, 'approve', 'passed', ?)");
    for (const [round, independence] of ["independent", "same", "unconfirmed", null].entries()) review.run(`review-${round}`, round + 1, independence);
    before.close();
    const after = open(dataDir);
    expect(after.db.prepare("SELECT independence, other_bot FROM review_runs ORDER BY round").all()).toEqual([
      { independence: "independent", other_bot: 1 }, { independence: "same", other_bot: null }, { independence: "unconfirmed", other_bot: null }, { independence: null, other_bot: null },
    ]);
  });

  it("marks the boot clean on close and adds one boots row per open", () => {
    const dataDir = tempDataDir();
    const first = openHdb({ dataDir, appVersion: "1.0.0", migrations: HDB_MIGRATIONS });
    first.close();
    const second = open(dataDir);
    const boots = second.db.prepare("SELECT id, clean_exit FROM boots ORDER BY started_at, id").all();
    expect(boots).toHaveLength(2);
    expect(boots.find((boot) => boot.id === first.bootId)?.clean_exit).toBe(1);
    expect(boots.find((boot) => boot.id === second.bootId)?.clean_exit).toBe(0);
  });

  it("backs up before applying a pending migration, and the backup opens at the old version", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo] }).close();
    const hdb = open(dataDir, [fakeOne, fakeTwo, fakeThree], "1.1.0");
    expect(hdb.schemaVersion).toBe(3);
    expect(hdb.db.prepare("SELECT tag FROM tags").all()).toEqual([{ tag: "seeded" }]);
    expect(hdb.backupFile).not.toBeNull();
    const backup = hdb.backupFile ?? "";
    expect(backup.startsWith(join(dataDir, "backups", "hattera-1.1.0-s2-"))).toBe(true);
    expect(backup.endsWith(".db")).toBe(true);
    expect(userVersion(backup)).toBe(2);
    const copy = new DatabaseSync(backup, { readOnly: true });
    try {
      expect(copy.prepare("SELECT number FROM migrations ORDER BY number").all()).toEqual([{ number: 1 }, { number: 2 }]);
      expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      copy.close();
    }
  });

  it("gives two backups taken in the same instant different names", () => {
    const dataDir = tempDataDir();
    const now = () => new Date("2026-12-07T10:00:00.000Z");
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne], now }).close();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo], now }).close();
    // Roll the file back to version 1 by restoring the first backup, use it,
    // and migrate again at the same instant: the second needs its own name.
    const [first] = readdirSync(join(dataDir, "backups"));
    copyFileSync(join(dataDir, "backups", first), join(dataDir, "hattera.db"));
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne], now }).close();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo], now }).close();
    expect(readdirSync(join(dataDir, "backups"))).toHaveLength(2);
  });

  it("leaves the database at the old version and the backup intact when a migration throws", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo] }).close();
    const broken: HdbMigration = {
      number: 3,
      name: "0003_broken",
      sql: "CREATE TABLE half_done (id INTEGER PRIMARY KEY) STRICT;",
      data: () => {
        throw new Error("data step failed");
      },
    };
    let error: unknown;
    try {
      openHdb({ dataDir, appVersion: "1.1.0", migrations: [fakeOne, fakeTwo, broken] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HdbOpenError);
    expect((error as HdbOpenError).code).toBe("migration_failed");
    expect((error as Error).message).toContain("0003_broken");
    const file = join(dataDir, "hattera.db");
    expect(userVersion(file)).toBe(2);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_done'").all()).toEqual([]);
      expect(db.prepare("SELECT max(number) AS n FROM migrations").get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
    const backups = readdirSync(join(dataDir, "backups"));
    expect(backups).toHaveLength(1);
    expect(userVersion(join(dataDir, "backups", backups[0]))).toBe(2);
  });

  it("refuses a database stamped one version ahead of the code and writes nothing", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "2.0.0", migrations: [fakeOne, fakeTwo] }).close();
    const file = join(dataDir, "hattera.db");
    const before = { hash: sha256(file), mtime: statSync(file).mtimeMs, files: readdirSync(dataDir).sort() };
    let error: unknown;
    try {
      openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HdbOpenError);
    expect((error as HdbOpenError).code).toBe("schema_too_new");
    expect((error as Error).message).toMatch(/schema version 2.*knows up to 1/);
    expect(sha256(file)).toBe(before.hash);
    expect(statSync(file).mtimeMs).toBe(before.mtime);
    expect(existsSync(join(dataDir, "backups"))).toBe(false);
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      expect(check.prepare("SELECT count(*) AS n FROM boots").get()).toEqual({ n: 1 });
    } finally {
      check.close();
    }
  });

  it("refuses to open when an applied migration was edited, naming the file", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo] }).close();
    const edited: HdbMigration = { ...fakeTwo, sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL, extra TEXT) STRICT;" };
    let error: unknown;
    try {
      openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, edited] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HdbOpenError);
    expect((error as HdbOpenError).code).toBe("checksum_mismatch");
    expect((error as Error).message).toContain("0002_fake_notes");
  });

  it("refuses migration lists with duplicate, unordered or unnamed numbers", () => {
    expect(() => openHdb({ dataDir: tempDataDir(), appVersion: "1.0.0", migrations: [fakeOne, { ...fakeTwo, number: 1 }] })).toThrow(/increasing order/);
    expect(() => openHdb({ dataDir: tempDataDir(), appVersion: "1.0.0", migrations: [fakeOne, fakeThree, fakeTwo] })).toThrow(/increasing order/);
    expect(() => openHdb({ dataDir: tempDataDir(), appVersion: "1.0.0", migrations: [fakeOne, { ...fakeTwo, name: "" }] })).toThrow(/increasing order and named/);
    expect(() => openHdb({ dataDir: tempDataDir(), appVersion: "1.0.0", migrations: [{ ...fakeOne, number: 0 }] })).toThrow(/increasing order/);
  });

  // Numbers are reserved per slice (phase-1-slices.md section 3), so slices
  // land in any order: the list may have gaps, and a reserved lower number can
  // arrive after a higher one was applied.
  it("accepts a gap left by a reserved number that has not landed yet", () => {
    const hdb = open(tempDataDir(), [fakeOne, fakeThree]);
    expect(hdb.schemaVersion).toBe(3);
    expect(hdb.db.prepare("SELECT number FROM migrations ORDER BY number").all()).toEqual([{ number: 1 }, { number: 3 }]);
    expect(hdb.db.prepare("SELECT tag FROM tags").all()).toEqual([{ tag: "seeded" }]);
  });

  it("applies a reserved lower number that lands after a higher one was applied, with a backup first", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeThree] }).close();
    const hdb = open(dataDir, [fakeOne, fakeTwo, fakeThree], "1.1.0");
    expect(hdb.schemaVersion).toBe(3);
    expect(hdb.db.prepare("SELECT number FROM migrations ORDER BY number").all()).toEqual([{ number: 1 }, { number: 2 }, { number: 3 }]);
    expect(hdb.db.prepare("SELECT name FROM sqlite_master WHERE name = 'notes'").all()).toEqual([{ name: "notes" }]);
    expect(hdb.backupFile).not.toBeNull();
    // Opening again finds nothing pending.
    hdb.close();
    const again = open(dataDir, [fakeOne, fakeTwo, fakeThree], "1.1.0");
    expect(again.backupFile).toBeNull();
    expect(again.db.prepare("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 3 });
  });

  it("refuses a database that applied a number the code does not have, even below the latest", () => {
    const dataDir = tempDataDir();
    openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeTwo, fakeThree] }).close();
    let error: unknown;
    try {
      openHdb({ dataDir, appVersion: "1.0.0", migrations: [fakeOne, fakeThree] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HdbOpenError);
    expect((error as HdbOpenError).code).toBe("unknown_migration");
    expect((error as Error).message).toContain("0002_fake_notes");
  });

  it("makes a table append-only: UPDATE and DELETE are rejected, INSERT still works", () => {
    const dataDir = tempDataDir();
    const ledger: HdbMigration = {
      number: 2,
      name: "0002_fake_ledger",
      sql: `CREATE TABLE ledger (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT; ${appendOnlySql("ledger")}`,
    };
    const hdb = open(dataDir, [fakeOne, ledger]);
    hdb.db.prepare("INSERT INTO ledger (text) VALUES (?)").run("first");
    expect(() => hdb.db.prepare("UPDATE ledger SET text = 'changed'").run()).toThrow(/ledger is append-only/);
    expect(() => hdb.db.prepare("DELETE FROM ledger").run()).toThrow(/ledger is append-only/);
    hdb.db.prepare("INSERT INTO ledger (text) VALUES (?)").run("second");
    expect(hdb.db.prepare("SELECT text FROM ledger ORDER BY id").all()).toEqual([{ text: "first" }, { text: "second" }]);
  });

  it("rejects a table name the append-only helper cannot quote safely", () => {
    expect(() => appendOnlySql("bad name; DROP TABLE x")).toThrow(/table name/);
  });

  it("ends at the old or the new version with integrity ok when killed at random points during a migration", async () => {
    const base = tempDataDir();
    const child = fileURLToPath(new URL("../testing/hdb-migrate-child.ts", import.meta.url));
    // Version 2 first, through the same child, so the fixture and the kill
    // runs share one migration list.
    await runChild(child, base, "2");
    const seed = join(base, "hattera.db");
    expect(userVersion(seed)).toBe(2);
    // One unkilled run times the migration, so the kill points spread over
    // the whole step, the commit, and a little after it.
    const timing = tempDataDir();
    copyFileSync(seed, join(timing, "hattera.db"));
    const migrationMs = await runChild(child, timing, "3");
    expect(userVersion(join(timing, "hattera.db"))).toBe(3);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const dataDir = tempDataDir();
      copyFileSync(seed, join(dataDir, "hattera.db"));
      await runChild(child, dataDir, "3", Math.floor(Math.random() * migrationMs * 1.3));
      const file = join(dataDir, "hattera.db");
      const db = new DatabaseSync(file);
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
        expect([2, 3]).toContain(version);
        const applied = Number((db.prepare("SELECT max(number) AS n FROM migrations").get() as { n: number }).n);
        expect(applied).toBe(version);
        const bulk = db.prepare("SELECT name FROM sqlite_master WHERE name = 'bulk'").all();
        expect(bulk.length).toBe(version === 3 ? 1 : 0);
      } finally {
        db.close();
      }
    }
    // Whatever the last kill left, a normal open finishes the job.
    const last = tempDataDir();
    copyFileSync(seed, join(last, "hattera.db"));
    await runChild(child, last, "3", 0);
    await runChild(child, last, "3");
    expect(userVersion(join(last, "hattera.db"))).toBe(3);
  }, 120_000);
});

/** Runs the kill-test child. With killAfterMs the child is SIGKILLed that
 * long after it reports the migration started; without it the child runs to
 * the end. Resolves with the milliseconds from that report to the exit. */
function runChild(script: string, dataDir: string, upTo: string, killAfterMs?: number): Promise<number> {
  mkdirSync(dataDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, dataDir, upTo], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let startedAt = Date.now();
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.stdout.on("data", (chunk: Buffer) => {
      if (!chunk.toString().includes("migrating")) return;
      startedAt = Date.now();
      if (killAfterMs !== undefined) {
        setTimeout(() => proc.kill("SIGKILL"), killAfterMs);
      }
    });
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      if (signal === "SIGKILL" || code === 0) resolve(Date.now() - startedAt);
      else reject(new Error(`child exited ${code ?? signal}: ${stderr}`));
    });
  });
}
