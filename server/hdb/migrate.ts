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

interface AppliedRow {
  number: number;
  name: string;
  checksum: string;
}

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number | bigint }).user_version);
}

/** Reads only. Refuses a schema newer than the code and any applied migration
 * whose file changed or disappeared. Returns the applied numbers. */
export function verifyApplied(db: DatabaseSync, migrations: readonly HdbMigration[]): ReadonlySet<number> {
  const version = schemaVersion(db);
  const latest = migrations.at(-1)?.number ?? 0;
  if (version > latest) {
    throw new HdbOpenError("schema_too_new", `hattera.db has schema version ${version}, but this version of Hattera knows up to ${latest}. Update Hattera, or stop it, ${MOVE_ASIDE} To put back a copy from backups, stop it and run "hattera db restore FILE".`);
  }
  if (version === 0) return new Set();
  const byNumber = new Map(migrations.map((migration) => [migration.number, migration]));
  const applied = db.prepare("SELECT number, name, checksum FROM migrations ORDER BY number").all() as unknown as AppliedRow[];
  for (const row of applied) {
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
  return new Set(applied.map((row) => Number(row.number)));
}

/** The listed migrations the database has not recorded, in number order. */
export function pendingMigrations(migrations: readonly HdbMigration[], applied: ReadonlySet<number>): HdbMigration[] {
  return migrations.filter((migration) => !applied.has(migration.number));
}

/** Applies every pending migration in one transaction, so a failure or a
 * killed process leaves the old version. Must be called outside a transaction. */
export function applyPending(db: DatabaseSync, migrations: readonly HdbMigration[], applied: ReadonlySet<number>, appVersion: string, now: number): void {
  const pending = pendingMigrations(migrations, applied);
  if (!pending.length) return;
  const from = schemaVersion(db);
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
    db.exec(`PRAGMA user_version = ${migrations.at(-1)?.number ?? 0}`);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    const detail = error instanceof Error ? error.message : String(error);
    throw new HdbOpenError("migration_failed", `hattera.db migration ${current?.name ?? "?"}.ts failed, so the database stays at schema version ${from}: ${detail}`, { cause: error });
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}
