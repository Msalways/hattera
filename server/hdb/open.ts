// hattera.db: the versioned database behind the store (store.ts, P1-01).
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

import { migrationCopyStem, pruneMigrationCopies } from "./backup.ts";
import { applyPending, checkMigrationList, HdbOpenError, pendingMigrations, schemaVersion, verifyApplied, type HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { ulid } from "./ulid.ts";

export { HdbOpenError } from "./migrate.ts";
export { appendOnlySql } from "./sql.ts";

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
  /** K-16: lets Hattera's own code load a native SQLite extension through
   * `db.loadExtension()` (only the sqlite-vec loadable the owner downloaded,
   * vector-index.ts). node:sqlite keeps the SQL function `load_extension()`
   * refused either way, and the method stays off until the loader turns it
   * on for its one call. */
  allowExtension?: boolean;
}

export function openHdb(options: OpenHdbOptions): Hdb {
  const migrations = options.migrations ?? HDB_MIGRATIONS;
  const latest = checkMigrationList(migrations);
  const now = options.now ?? (() => new Date());
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const file = join(options.dataDir, HDB_FILE_NAME);
  const isNew = !existsSync(file);
  if (isNew) closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true, allowExtension: options.allowExtension ?? false });
  try {
    if (options.allowExtension) db.enableLoadExtension(false);
    // Reads only until the schema is known to be one this code may touch.
    const applied = verifyApplied(db, migrations);
    try {
      chmodSync(file, 0o600);
    } catch {
      // Permissions are best effort on file systems that do not keep them.
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    let backupFile: string | null = null;
    if (applied.size > 0 && pendingMigrations(migrations, applied).length > 0) backupFile = backup(db, options.dataDir, options.appVersion, schemaVersion(db), now());
    try {
      applyPending(db, migrations, applied, options.appVersion, now().getTime());
    } catch (error) {
      // The owner's way back is the copy taken a moment ago: name it.
      if (!backupFile || !(error instanceof HdbOpenError)) throw error;
      throw new HdbOpenError(error.code, `${error.message} The copy taken before migrating is ${backupFile}.`, { cause: error.cause, backupFile });
    }
    if (backupFile) {
      try {
        pruneMigrationCopies(options.dataDir, backupFile);
      } catch (error) {
        // An old copy too many is no reason not to open.
        console.error(`[store] old copies of hattera.db could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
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
        try {
          db.prepare("UPDATE boots SET clean_exit = 1 WHERE id = ?").run(bootId);
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw isDamage(error) ? new Error(DAMAGED, { cause: error }) : error;
  }
}

/** What a person can do about a damaged hattera.db. It is short enough for a
 * Needs you item, and the way it says is tested (workspace-backup.test.ts). */
export const DAMAGED = "hattera.db is damaged. Stop Hattera, move hattera.db, hattera.db-wal and hattera.db-shm out of its data folder, and start it again: it makes a new file. "
  + "Lost with the old one: model routing's choices, runs, projects and knowledge memory. Bots and chats stay.";

/** Throws, as damage, when the pages of an open database do not hold together. */
export function assertSound(db: DatabaseSync): void {
  const { integrity_check: result } = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
  if (result !== "ok") throw Object.assign(new Error(result), { errcode: 11 });
}

/** Whether SQLite says that the file itself is damaged or no database, and
 * not that it is locked or that the disk is full. */
export function isDamage(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  // SQLITE_CORRUPT and SQLITE_NOTADB, with their extended codes.
  return typeof code === "number" && [11, 26].includes(code & 0xff);
}

/** A VACUUM INTO copy under backups/. Outside any transaction, and never onto
 * an existing file, so a second backup in the same millisecond gets a suffix. */
function backup(db: DatabaseSync, dataDir: string, appVersion: string, version: number, at: Date): string {
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stem = migrationCopyStem(appVersion, version, at.getTime());
  let target = join(dir, `${stem}.db`);
  for (let suffix = 2; existsSync(target); suffix += 1) target = join(dir, `${stem}-${suffix}.db`);
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } catch (error) {
    throw new HdbOpenError("migration_failed", `hattera.db could not be backed up to ${target} before migrating, so nothing was migrated: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return target;
}
