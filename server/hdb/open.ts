// hattera.db: the versioned store for the v2 routing spine (P1-01).
//
// One writer connection per process. WAL with synchronous NORMAL; migrations
// commit with FULL. Before any pending migration on an existing database a
// VACUUM INTO copy goes to backups/. A database newer than the code is
// refused before anything is written. Each open records a boot; close marks
// it clean.
//
// node:sqlite facts this relies on (rnd/spikes/SP-1-node-sqlite.md): foreign
// keys are on by default; VACUUM INTO fails inside a transaction and onto an
// existing file; a trigger abort fails only its statement, not the
// surrounding transaction.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { applyPending, checkMigrationList, HdbOpenError, verifyApplied, type HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { ulid } from "./ulid.ts";

export { HdbOpenError } from "./migrate.ts";

export const HDB_FILE_NAME = "hattera.db";
/** How long the writer waits for a lock held by another connection. */
const BUSY_TIMEOUT_MS = 5_000;

export interface Hdb {
  readonly db: DatabaseSync;
  readonly file: string;
  readonly schemaVersion: number;
  /** The boots row this open wrote. */
  readonly bootId: string;
  /** The copy taken before migrating, or null when nothing was pending (or
   * the database was new). */
  readonly backupFile: string | null;
  /** Marks this boot clean and closes the connection. Safe to call twice. */
  close(): void;
}

export interface OpenHdbOptions {
  dataDir: string;
  appVersion: string;
  migrations?: readonly HdbMigration[];
  now?: () => Date;
}

export function openHdb(options: OpenHdbOptions): Hdb {
  const migrations = options.migrations ?? HDB_MIGRATIONS;
  const latest = checkMigrationList(migrations);
  const now = options.now ?? (() => new Date());
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const file = join(options.dataDir, HDB_FILE_NAME);
  const isNew = !existsSync(file);
  if (isNew) closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true });
  try {
    // Reads only until the schema is known to be one this code may touch.
    const version = verifyApplied(db, migrations);
    try {
      chmodSync(file, 0o600);
    } catch {
      // Permissions are best effort on file systems that do not keep them.
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    let backupFile: string | null = null;
    if (version > 0 && version < latest) backupFile = backup(db, options.dataDir, options.appVersion, version, now());
    applyPending(db, migrations, version, options.appVersion, now().getTime());
    const startedAt = now().getTime();
    const bootId = ulid(startedAt);
    db.prepare("INSERT INTO boots (id, started_at, app_version, clean_exit) VALUES (?, ?, ?, 0)").run(bootId, startedAt, options.appVersion);
    let closed = false;
    return {
      db,
      file,
      schemaVersion: latest,
      bootId,
      backupFile,
      close() {
        if (closed) return;
        closed = true;
        db.prepare("UPDATE boots SET clean_exit = 1 WHERE id = ?").run(bootId);
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A VACUUM INTO copy under backups/. Outside any transaction, and never onto
 * an existing file, so a second backup in the same millisecond gets a suffix. */
function backup(db: DatabaseSync, dataDir: string, appVersion: string, version: number, at: Date): string {
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  const safeVersion = appVersion.replace(/[^0-9A-Za-z.+-]/g, "_");
  const stem = `hattera-${safeVersion}-s${version}-${stamp}`;
  let target = join(dir, `${stem}.db`);
  for (let suffix = 2; existsSync(target); suffix += 1) target = join(dir, `${stem}-${suffix}.db`);
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } catch (error) {
    throw new HdbOpenError("migration_failed", `hattera.db could not be backed up to ${target} before migrating, so nothing was migrated: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return target;
}

const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;

/** SQL that makes a table append-only: UPDATE and DELETE raise
 * `<table> is append-only`. Put it in the migration that creates the table.
 * The abort fails only that statement; a caller's transaction stays open. */
export function appendOnlySql(table: string): string {
  if (!TABLE_NAME.test(table)) throw new Error(`appendOnlySql: invalid table name ${JSON.stringify(table)}`);
  return `
    CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
  `;
}
