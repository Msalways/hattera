// Forward-only migrations for hattera.db (knowledge-and-store ST1).
//
// A migration is a plain TypeScript object: a number, a name (its file name
// without the extension), the SQL that changes the schema, and an optional
// data step. The runner keeps one row per applied migration in `migrations`
// and the highest applied number in PRAGMA user_version.
//
// Numbers are reserved per slice (rnd/phase-1-slices.md section 3) so that
// parallel worktrees never collide, which means slices land in any order: the
// list may have gaps, and a reserved lower number may arrive after a higher
// one was applied. The runner therefore applies every listed migration the
// database has not recorded, in number order, whatever the highest applied
// number is. A migration may only depend on the migrations of the slices its
// own slice depends on, never on a higher reserved number.
//
// A migration that only adds says so (`additive`), and an older Hattera goes on
// using the database after it. It is recorded in `added_migrations` and not
// counted in user_version, so user_version is the oldest schema a Hattera has
// to know to use the file, as Chrome keeps a "last compatible version" beside
// the version. That is what lets a person go back to an earlier release: the
// ones before this rule refuse any user_version they do not know. A database
// that counted such a migration (builds between 3.2.0 and this rule) is put
// right when it is opened.
//
// The checksum covers the number, the name and the SQL text. SQL is a string
// literal, so it reads the same in a checkout, under vitest and in the bundled
// server; a data step is code and is not part of the checksum.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { MOVE_ASIDE } from "./damage.ts";

export interface HdbMigration {
  /** A positive integer, reserved per slice. The list is in increasing order
   * and may have gaps for reserved numbers that have not landed yet. */
  readonly number: number;
  /** The migration file name without its extension, such as `0001_meta`. */
  readonly name: string;
  readonly sql: string;
  /** Runs right after `sql`, in the same transaction. */
  readonly data?: (db: DatabaseSync) => void;
  /** It only adds: a table, an index, a column that may be null or has a
   * default, a word a CHECK also takes. Code that does not know it reads and
   * writes the database as before. */
  readonly additive?: true;
  /** For an additive one: fills in the rows an older Hattera wrote without it.
   * Runs at every open, so it changes nothing where nothing is missing. */
  readonly refill?: string;
}

export type HdbOpenErrorCode = "schema_too_new" | "checksum_mismatch" | "unknown_migration" | "migration_failed" | "invalid_migrations";

export class HdbOpenError extends Error {
  readonly code: HdbOpenErrorCode;
  /** The copy taken before migrating, when a migration then failed. */
  readonly backupFile: string | null;
  constructor(code: HdbOpenErrorCode, message: string, options?: { cause?: unknown; backupFile?: string }) {
    super(message, options);
    this.name = "HdbOpenError";
    this.code = code;
    this.backupFile = options?.backupFile ?? null;
  }
}

export function migrationChecksum(migration: HdbMigration): string {
  return createHash("sha256").update(`${migration.number}\n${migration.name}\n${migration.sql}`).digest("hex");
}

/** The list must hold positive, strictly increasing numbers, each named.
 * Returns the highest number, or 0 for an empty list. */
export function checkMigrationList(migrations: readonly HdbMigration[]): number {
  let previous = 0;
  migrations.forEach((migration, index) => {
    if (!Number.isInteger(migration.number) || migration.number <= previous || !migration.name) {
      throw new HdbOpenError("invalid_migrations", `hattera.db migrations must be numbered in increasing order and named; found ${migration.number} (${migration.name || "no name"}) at position ${index + 1}`);
    }
    previous = migration.number;
  });
  return previous;
}

/** The schema a Hattera has to know to use what this list makes: its highest
 * migration that is not additive. */
export const sharedVersion = (migrations: readonly HdbMigration[]): number => migrations.findLast((migration) => !migration.additive)?.number ?? 0;

interface AppliedRow {
  number: number;
  name: string;
  checksum: string;
}

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number | bigint }).user_version);
}

const hasAdded = (db: DatabaseSync): boolean => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'added_migrations'").get() !== undefined;
const recorded = (db: DatabaseSync, table: "migrations" | "added_migrations"): AppliedRow[] =>
  db.prepare(`SELECT number, name, checksum FROM ${table} ORDER BY number`).all() as unknown as AppliedRow[];
/** The additive migrations that a build before the rule counted as the others. */
function countedAdditive(db: DatabaseSync, migrations: readonly HdbMigration[]): number[] {
  const additive = new Set(migrations.filter((migration) => migration.additive).map((migration) => migration.number));
  return schemaVersion(db) === 0 ? [] : recorded(db, "migrations").map((row) => Number(row.number)).filter((number) => additive.has(number));
}

/** The schema a Hattera has to know to use this database: user_version,
 * without the additive migrations an earlier build counted in it. */
export function neededVersion(db: DatabaseSync, migrations: readonly HdbMigration[]): number {
  const counted = new Set(countedAdditive(db, migrations));
  return counted.has(schemaVersion(db)) ? Number(recorded(db, "migrations").findLast((row) => !counted.has(Number(row.number)))?.number ?? 0) : schemaVersion(db);
}

/** Reads only. Refuses a schema newer than the code and any applied migration
 * whose file changed or disappeared, but for an additive one of a later
 * Hattera, which this one can do without. Returns the applied numbers. */
export function verifyApplied(db: DatabaseSync, migrations: readonly HdbMigration[]): ReadonlySet<number> {
  const version = schemaVersion(db);
  const latest = migrations.at(-1)?.number ?? 0;
  if (version > latest) {
    throw new HdbOpenError("schema_too_new", `hattera.db has schema version ${version}, but this version of Hattera knows up to ${latest}. Update Hattera, or stop it, ${MOVE_ASIDE} To put back a copy from backups, stop it and run "hattera db restore FILE".`);
  }
  if (version === 0) return new Set();
  const byNumber = new Map(migrations.map((migration) => [migration.number, migration]));
  const applied = recorded(db, "migrations");
  const added = hasAdded(db) ? recorded(db, "added_migrations").filter((row) => byNumber.has(Number(row.number))) : [];
  for (const row of [...applied, ...added]) {
    const migration = byNumber.get(Number(row.number));
    if (!migration) {
      throw new HdbOpenError("unknown_migration", `hattera.db records migration ${row.number} (${row.name}), which this version of Hattera does not have.`);
    }
    if (migrationChecksum(migration) !== row.checksum) {
      throw new HdbOpenError("checksum_mismatch", `hattera.db migration ${migration.name}.ts changed after it was applied (checksum differs). Applied migrations must never be edited; add a new migration instead.`);
    }
  }
  const highest = applied.length ? Number(applied[applied.length - 1].number) : 0;
  if (highest !== version) {
    throw new HdbOpenError("unknown_migration", `hattera.db is at schema version ${version} but its highest recorded migration is ${highest}.`);
  }
  return new Set([...applied, ...added].map((row) => Number(row.number)));
}

/** As `migrations` (0001), for the additive ones. An older Hattera never
 * looks at it. */
const ADDED_TABLE = `CREATE TABLE IF NOT EXISTS added_migrations (
  number INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL, app_version TEXT NOT NULL
) STRICT`;

/** The listed migrations the database has not recorded, in number order. */
export function pendingMigrations(migrations: readonly HdbMigration[], applied: ReadonlySet<number>): HdbMigration[] {
  return migrations.filter((migration) => !applied.has(migration.number));
}

/** Whether opening with this list changes how the database is laid out or
 * recorded: a migration is pending, or an additive one was counted. */
export const needsUpdate = (db: DatabaseSync, migrations: readonly HdbMigration[], applied: ReadonlySet<number>): boolean =>
  pendingMigrations(migrations, applied).length > 0 || countedAdditive(db, migrations).length > 0;

/** Fills in what an older Hattera wrote without an additive migration. */
export function refill(db: DatabaseSync, migrations: readonly HdbMigration[]): void {
  for (const migration of migrations) if (migration.refill) db.exec(migration.refill);
}

/** Applies every pending migration in one transaction, so a failure or a
 * killed process leaves the old version. Must be called outside a transaction. */
export function applyPending(db: DatabaseSync, migrations: readonly HdbMigration[], applied: ReadonlySet<number>, appVersion: string, now: number): void {
  const pending = pendingMigrations(migrations, applied);
  if (!needsUpdate(db, migrations, applied)) return;
  const from = schemaVersion(db);
  db.exec("PRAGMA synchronous = FULL");
  db.exec("BEGIN IMMEDIATE");
  let current: HdbMigration | undefined;
  try {
    for (const migration of pending) {
      current = migration;
      db.exec(migration.sql);
      migration.data?.(db);
      if (migration.additive) db.exec(ADDED_TABLE);
      db.prepare(`INSERT INTO ${migration.additive ? "added_migrations" : "migrations"} (number, name, checksum, applied_at, app_version) VALUES (?, ?, ?, ?, ?)`)
        .run(migration.number, migration.name, migrationChecksum(migration), now, appVersion);
    }
    current = undefined;
    const counted = countedAdditive(db, migrations);
    if (counted.length) {
      db.exec(ADDED_TABLE);
      for (const number of counted) {
        db.prepare("INSERT INTO added_migrations (number, name, checksum, applied_at, app_version) SELECT number, name, checksum, applied_at, app_version FROM migrations WHERE number = ?").run(number);
        db.prepare("DELETE FROM migrations WHERE number = ?").run(number);
      }
    }
    db.exec(`PRAGMA user_version = ${sharedVersion(migrations)}`);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new HdbOpenError("migration_failed", `hattera.db migration ${current?.name ?? "?"}.ts failed, so the database stays at schema version ${from}: ${detail}`, { cause: error });
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}
