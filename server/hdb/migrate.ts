// Forward-only migrations for hattera.db (knowledge-and-store ST1).
//
// A migration is a plain TypeScript object: a number, a name (its file name
// without the extension), the SQL that changes the schema, and an optional
// data step. The runner keeps one row per applied migration in `migrations`
// and the highest applied number in PRAGMA user_version.
//
// Numbers are reserved per slice (rnd/phase-1-slices.md section 3), so a
// list may have gaps while another branch writes the missing numbers. They
// apply in number order only: a database that already ran a higher number
// is refused when a lower one appears later (`out_of_order`), because that
// migration was written against a schema without the higher one.
//
// The checksum covers the number, the name and the SQL text. SQL is a string
// literal, so it reads the same in a checkout, under vitest and in the bundled
// server; a data step is code and is not part of the checksum.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface HdbMigration {
  /** Strictly increasing from 1. Numbers are reserved per slice, so the
   * list may skip one that another branch has not merged yet. */
  readonly number: number;
  /** The migration file name without its extension, such as `0001_meta`. */
  readonly name: string;
  readonly sql: string;
  /** Runs right after `sql`, in the same transaction. */
  readonly data?: (db: DatabaseSync) => void;
}

export type HdbOpenErrorCode = "schema_too_new" | "checksum_mismatch" | "unknown_migration" | "out_of_order" | "migration_failed" | "invalid_migrations";

export class HdbOpenError extends Error {
  readonly code: HdbOpenErrorCode;
  constructor(code: HdbOpenErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HdbOpenError";
    this.code = code;
  }
}

export function migrationChecksum(migration: HdbMigration): string {
  return createHash("sha256").update(`${migration.number}\n${migration.name}\n${migration.sql}`).digest("hex");
}

/** The list must be numbered in increasing order from 1, without duplicates,
 * and named. Returns the latest number. */
export function checkMigrationList(migrations: readonly HdbMigration[]): number {
  let previous = 0;
  migrations.forEach((migration, index) => {
    if (!Number.isInteger(migration.number) || migration.number <= previous || !migration.name) {
      throw new HdbOpenError("invalid_migrations", `hattera.db migrations must be numbered from 1 in increasing order, without duplicates, and named; found ${migration.number} (${migration.name || "no name"}) at position ${index + 1}`);
    }
    previous = migration.number;
  });
  return previous;
}

interface AppliedRow {
  number: number;
  name: string;
  checksum: string;
}

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number | bigint }).user_version);
}

/** Reads only. Refuses a schema newer than the code and any applied migration
 * whose file changed or disappeared. */
export function verifyApplied(db: DatabaseSync, migrations: readonly HdbMigration[]): number {
  const version = schemaVersion(db);
  const latest = checkMigrationList(migrations);
  if (version > latest) {
    throw new HdbOpenError("schema_too_new", `hattera.db has schema version ${version}, but this version of Hattera knows up to ${latest}. Update Hattera, or restore a backup from the backups folder.`);
  }
  if (version === 0) return 0;
  const applied = db.prepare("SELECT number, name, checksum FROM migrations ORDER BY number").all() as unknown as AppliedRow[];
  const byNumber = new Map(migrations.map((migration) => [migration.number, migration]));
  for (const row of applied) {
    const migration = byNumber.get(Number(row.number));
    if (!migration) {
      throw new HdbOpenError("unknown_migration", `hattera.db records migration ${row.number} (${row.name}), which this version of Hattera does not have.`);
    }
    if (migrationChecksum(migration) !== row.checksum) {
      throw new HdbOpenError("checksum_mismatch", `hattera.db migration ${migration.name}.ts changed after it was applied (checksum differs). Applied migrations must never be edited; add a new migration instead.`);
    }
  }
  const appliedNumbers = new Set(applied.map((row) => Number(row.number)));
  if (!appliedNumbers.has(version)) {
    throw new HdbOpenError("unknown_migration", `hattera.db is at schema version ${version} but records no migration ${version}.`);
  }
  const skipped = migrations.find((migration) => migration.number < version && !appliedNumbers.has(migration.number));
  if (skipped) {
    throw new HdbOpenError("out_of_order", `hattera.db is at schema version ${version}, but migration ${skipped.name}.ts (number ${skipped.number}) was never applied: it arrived after a later migration ran. Migrations apply in number order only; restore a backup from before version ${version}, or start from a new hattera.db.`);
  }
  return version;
}

/** Applies every migration after `from` in one transaction, so a failure or a
 * killed process leaves the old version. Must be called outside a transaction. */
export function applyPending(db: DatabaseSync, migrations: readonly HdbMigration[], from: number, appVersion: string, now: number): void {
  const pending = migrations.filter((migration) => migration.number > from);
  if (!pending.length) return;
  db.exec("PRAGMA synchronous = FULL");
  db.exec("BEGIN IMMEDIATE");
  let current: HdbMigration | undefined;
  try {
    for (const migration of pending) {
      current = migration;
      db.exec(migration.sql);
      migration.data?.(db);
      db.prepare("INSERT INTO migrations (number, name, checksum, applied_at, app_version) VALUES (?, ?, ?, ?, ?)")
        .run(migration.number, migration.name, migrationChecksum(migration), now, appVersion);
    }
    db.exec(`PRAGMA user_version = ${pending[pending.length - 1]!.number}`);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new HdbOpenError("migration_failed", `hattera.db migration ${current?.name ?? "?"}.ts failed, so the database stays at schema version ${from}: ${detail}`, { cause: error });
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}
