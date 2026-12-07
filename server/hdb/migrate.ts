// Forward-only migrations for hattera.db (knowledge-and-store ST1).
//
// A migration is a plain TypeScript object: a number, a name (its file name
// without the extension), the SQL that changes the schema, and an optional
// data step. The runner keeps one row per applied migration in `migrations`
// and the highest applied number in PRAGMA user_version.
//
// The checksum covers the number, the name and the SQL text. SQL is a string
// literal, so it reads the same in a checkout, under vitest and in the bundled
// server; a data step is code and is not part of the checksum.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface HdbMigration {
  /** 1, 2, 3, ... without gaps. Numbers are reserved per slice. */
  readonly number: number;
  /** The migration file name without its extension, such as `0001_meta`. */
  readonly name: string;
  readonly sql: string;
  /** Runs right after `sql`, in the same transaction. */
  readonly data?: (db: DatabaseSync) => void;
}

export type HdbOpenErrorCode = "schema_too_new" | "checksum_mismatch" | "unknown_migration" | "migration_failed" | "invalid_migrations";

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

/** The list must be numbered 1, 2, 3, ... in order. Returns the latest number. */
export function checkMigrationList(migrations: readonly HdbMigration[]): number {
  migrations.forEach((migration, index) => {
    if (migration.number !== index + 1 || !migration.name) {
      throw new HdbOpenError("invalid_migrations", `hattera.db migrations must be numbered 1, 2, 3, ... in order and named; found ${migration.number} (${migration.name || "no name"}) at position ${index + 1}`);
    }
  });
  return migrations.length;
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
  const latest = migrations.length;
  if (version > latest) {
    throw new HdbOpenError("schema_too_new", `hattera.db has schema version ${version}, but this version of Hattera knows up to ${latest}. Update Hattera, or restore a backup from the backups folder.`);
  }
  if (version === 0) return 0;
  const applied = db.prepare("SELECT number, name, checksum FROM migrations ORDER BY number").all() as unknown as AppliedRow[];
  for (const row of applied) {
    const migration = migrations[Number(row.number) - 1];
    if (!migration) {
      throw new HdbOpenError("unknown_migration", `hattera.db records migration ${row.number} (${row.name}), which this version of Hattera does not have.`);
    }
    if (migrationChecksum(migration) !== row.checksum) {
      throw new HdbOpenError("checksum_mismatch", `hattera.db migration ${migration.name}.ts changed after it was applied (checksum differs). Applied migrations must never be edited; add a new migration instead.`);
    }
  }
  if (applied.length !== version) {
    throw new HdbOpenError("unknown_migration", `hattera.db is at schema version ${version} but records ${applied.length} applied migrations.`);
  }
  return version;
}

/** Applies every migration after `from` in one transaction, so a failure or a
 * killed process leaves the old version. Must be called outside a transaction. */
export function applyPending(db: DatabaseSync, migrations: readonly HdbMigration[], from: number, appVersion: string, now: number): void {
  const pending = migrations.slice(from);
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
    db.exec(`PRAGMA user_version = ${migrations.length}`);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new HdbOpenError("migration_failed", `hattera.db migration ${current?.name ?? "?"}.ts failed, so the database stays at schema version ${from}: ${detail}`, { cause: error });
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}
