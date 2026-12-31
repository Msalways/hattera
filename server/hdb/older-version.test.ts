// Going back to an earlier Hattera: a migration that only adds is not counted
// in user_version (migrate.ts, `additive`), so the version before it goes on
// using the database. Each test has a data folder of its own.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { migrationChecksum, sharedVersion, type HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { migration0001Meta } from "./migrations/0001_meta.ts";
import { HdbOpenError, openHdb } from "./open.ts";
import { restoreHdb } from "./restore.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "omb-older-")); dirs.push(dir); return dir; };

const notes: HdbMigration = { number: 2, name: "0002_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;" };
const marks: HdbMigration = { number: 3, name: "0003_marks", additive: true, sql: "ALTER TABLE notes ADD COLUMN mark TEXT; UPDATE notes SET mark = 'plain';",
  refill: "UPDATE notes SET mark = 'plain' WHERE mark IS NULL" };
const renamed: HdbMigration = { number: 4, name: "0004_renamed", sql: "ALTER TABLE notes RENAME COLUMN text TO words;" };
const older = [migration0001Meta, notes], newer = [...older, marks];

/** Opens with this list, does the work, and closes. */
function using<T>(dataDir: string, migrations: readonly HdbMigration[], work: (db: DatabaseSync, copy: string | null) => T): T {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", migrations });
  try { return work(hdb.db, hdb.backupFile); } finally { hdb.close(); }
}
const numbers = (db: DatabaseSync, table: string) => (db.prepare(`SELECT number FROM ${table} ORDER BY number`).all() as { number: number }[]).map((row) => row.number);
const version = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const refusal = (dataDir: string, migrations: readonly HdbMigration[]) => {
  try { using(dataDir, migrations, () => null); } catch (error) { return error instanceof HdbOpenError ? error.code : error; }
  return null;
};
/** As a build before the rule left it: every migration counted. */
function countAll(dataDir: string): void {
  const db = new DatabaseSync(join(dataDir, "hattera.db"));
  db.exec("INSERT INTO migrations SELECT * FROM added_migrations; DROP TABLE added_migrations;");
  db.exec(`PRAGMA user_version = ${numbers(db, "migrations").at(-1)}`);
  db.close();
}

describe("a database a later Hattera only added to", () => {
  it("is used by the older one and the newer one in turn, and what the older one wrote is filled in", () => {
    const dataDir = folder();
    using(dataDir, older, (db) => db.exec("INSERT INTO notes (text) VALUES ('first')"));
    using(dataDir, newer, (db, copy) => {
      expect(copy && existsSync(copy)).toBe(true);
      expect([version(db), numbers(db, "migrations"), numbers(db, "added_migrations")]).toEqual([2, [1, 2], [3]]);
    });
    using(dataDir, older, (db, copy) => {
      expect(copy).toBeNull();
      db.exec("INSERT INTO notes (text) VALUES ('second')");
    });
    using(dataDir, newer, (db, copy) => {
      expect(copy).toBeNull();
      expect(db.prepare("SELECT text, mark FROM notes ORDER BY id").all()).toEqual([{ text: "first", mark: "plain" }, { text: "second", mark: "plain" }]);
    });
  });

  it("is refused by the older one once a migration changed what it knows", () => {
    const dataDir = folder();
    using(dataDir, [...newer, renamed], (db) => expect([version(db), numbers(db, "added_migrations")]).toEqual([4, [3]]));
    expect(refusal(dataDir, older)).toBe("schema_too_new");
    expect(refusal(dataDir, newer)).toBe("schema_too_new");
  });

  it("still refuses an additive migration that was edited after it was applied", () => {
    const dataDir = folder();
    using(dataDir, newer, () => null);
    expect(refusal(dataDir, [...older, { ...marks, sql: `${marks.sql} ` }])).toBe("checksum_mismatch");
  });

  it("puts right a database of a build that counted the additive ones, with a copy taken first", () => {
    const dataDir = folder();
    using(dataDir, newer, (db) => db.exec("INSERT INTO notes (text, mark) VALUES ('kept', 'own')"));
    countAll(dataDir);
    expect(refusal(dataDir, older)).toBe("schema_too_new");
    using(dataDir, newer, (db, copy) => {
      expect(copy && existsSync(copy)).toBe(true);
      expect([version(db), numbers(db, "migrations"), numbers(db, "added_migrations")]).toEqual([2, [1, 2], [3]]);
      expect(db.prepare("SELECT text, mark FROM notes").all()).toEqual([{ text: "kept", mark: "own" }]);
      expect(db.prepare("SELECT checksum FROM added_migrations").get()).toEqual({ checksum: migrationChecksum(marks) });
    });
    expect(refusal(dataDir, older)).toBeNull();
    using(dataDir, newer, (_db, copy) => expect(copy).toBeNull());
  });
});

describe("Hattera's own migrations", () => {
  const strict = HDB_MIGRATIONS.filter((migration) => !migration.additive);

  it("lets 3.2.0, which knows up to 0107, use the database of this version, and restore into it", async () => {
    const known = HDB_MIGRATIONS.filter((migration) => migration.number <= 107), dataDir = folder();
    expect(sharedVersion(HDB_MIGRATIONS)).toBe(107);
    using(dataDir, HDB_MIGRATIONS, () => null);
    expect(refusal(dataDir, known)).toBeNull();
    // A copy of a build that counted them all goes back too.
    countAll(dataDir);
    const counted = using(dataDir, HDB_MIGRATIONS, (_db, copy) => copy)!;
    await expect(restoreHdb({ dataDir, backupFile: counted, appVersion: "9.9.9" })).resolves.toMatchObject({ dangling: [] });
    expect(refusal(dataDir, known)).toBeNull();
  });

  it("asks for a start before a restore into a database that lacks an additive one", async () => {
    const dataDir = folder();
    using(dataDir, strict, () => null);
    const copy = using(dataDir, HDB_MIGRATIONS, (_db, taken) => taken)!;
    const behind = folder();
    using(behind, strict, () => null);
    await expect(restoreHdb({ dataDir: behind, backupFile: copy, appVersion: "9.9.9" })).rejects.toThrow(/start Hattera once so it migrates/);
  });

  // The word `additive` is a promise to releases that are already out, so it
  // is checked against the schema itself.
  it("calls a migration additive only when what was there stays as it was", () => {
    interface Column { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
    const layout = (migrations: readonly HdbMigration[]) => using(folder(), migrations, (db) => {
      const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((row) => row.name);
      return new Map(tables.map((name) => [name, {
        columns: db.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_xinfo(?) ORDER BY cid").all(name) as unknown as Column[],
        // What can refuse a write: triggers and unique indexes.
        rules: db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? AND (type = 'trigger' OR (type = 'index' AND sql LIKE 'CREATE UNIQUE%')) ORDER BY name").all(name),
      }]));
    });
    const before = layout(strict), after = layout(HDB_MIGRATIONS);
    for (const [table, was] of before) {
      const is = after.get(table);
      expect(is, `${table} is gone`).toBeDefined();
      expect(is!.columns.slice(0, was.columns.length), table).toEqual(was.columns);
      expect(is!.rules, `${table}: a rule older versions do not know`).toEqual(was.rules);
      for (const column of is!.columns.slice(was.columns.length)) {
        expect(column.notnull === 0 || column.dflt_value !== null, `${table}.${column.name} has to be given a value`).toBe(true);
      }
    }
  });
});
