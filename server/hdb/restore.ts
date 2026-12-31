// Restoring hattera.db from a backup, with the ledgers carried forward
// (P2-15, invariant 5): a restore rewinds the mutable tables to the backup
// and never rewinds a ledger.
//
// Offline only: it holds the data folder's lock, as a server does from its
// start to its end, so neither works beside the other. Steps:
// 1. Check the backup (integrity) and its schema: a backup newer than this
//    code is refused; an older one is migrated forward on a working copy.
//    The current database must be at this code's schema (start Hattera once
//    first), so both have the same tables.
// 2. Keep the current database as a backup itself (`VACUUM INTO`, checked).
// 3. Carry forward every ledger table's rows the backup lacks, matched on the
//    table's primary key. Ledger tables are found from the schema, never a
//    hand list: a table is a ledger when it has appendOnlySql's two
//    triggers. Foreign keys are off for this step (SP-5: a carried row may
//    point at a row the backup never had, which a commit-time check would
//    refuse), and `foreign_key_check` then reports those references instead
//    of failing: history may refer to the future.
// 4. Runs that were live in the backup become `interrupted` with reason
//    `restored` (one transition row each); their open turns end and their
//    resume timers are cancelled, and they leave the capacity queue (P2-12).
//    An announcement the current database had already delivered stays
//    delivered.
// 5. One `restores` row; the working copy is checked, made a single file,
//    and moved into place.
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { acquireDataDirLease, type DataDirLease } from "../data-dir-lease.ts";
import { backupsDir, isUnderWay, vacuumInto } from "./backup.ts";
import { assertSound, DAMAGED, isDamage, MOVE_ASIDE } from "./damage.ts";
import { checkMigrationList, neededVersion, needsUpdate, sharedVersion, verifyApplied, type HdbMigration } from "./migrate.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { HDB_FILE_NAME, openHdb } from "./open.ts";
import { ulid } from "./ulid.ts";

export class RestoreRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreRefused";
  }
}

export interface DanglingReference {
  table: string;
  parent: string;
  rows: number;
}

export interface RestoreReport {
  id: string;
  backupFile: string;
  backupSchema: number;
  preRestoreFile: string;
  /** Rows carried forward, per ledger table (tables with none are left out). */
  carried: Record<string, number>;
  dangling: DanglingReference[];
  interruptedRuns: string[];
}

export interface RestoreOptions {
  dataDir: string;
  backupFile: string;
  appVersion: string;
  migrations?: readonly HdbMigration[];
  now?: () => number;
}

/** A file with the journal of a write that was cut short beside it, opened
 * for reading. */
const SQLITE_READONLY_ROLLBACK = 776;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The schema a Hattera has to know to use this file. */
function versionOf(file: string, migrations: readonly HdbMigration[]): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assertSound(db);
    return neededVersion(db, migrations);
  } finally {
    db.close();
  }
}

/** Whether it lacks one of this code's migrations, an additive one too: the
 * rows carried forward need the same columns on both sides. */
function isBehind(file: string, migrations: readonly HdbMigration[]): boolean {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return needsUpdate(db, migrations, verifyApplied(db, migrations));
  } finally {
    db.close();
  }
}

/** Tables made append-only by appendOnlySql: both of its triggers, with its
 * message. The registry restore reads (P2-15). */
export function ledgerTables(db: DatabaseSync, schema = "main"): string[] {
  const rows = db.prepare(`SELECT tbl_name AS name, sql FROM ${quote(schema)}.sqlite_schema WHERE type = 'trigger'
    AND (name = tbl_name || '_no_update' OR name = tbl_name || '_no_delete') ORDER BY tbl_name, name`).all() as { name: string; sql: string }[];
  const found = new Map<string, number>();
  for (const row of rows) {
    if (row.sql.includes(`'${row.name} is append-only'`)) found.set(row.name, (found.get(row.name) ?? 0) + 1);
  }
  return [...found].filter(([, triggers]) => triggers === 2).map(([name]) => name).sort();
}

/** Copies the rows of `cur.<table>` that `main.<table>` lacks, by primary
 * key. Returns how many. */
function carryTable(db: DatabaseSync, table: string): number {
  const columns = (db.prepare(`SELECT name, pk FROM main.pragma_table_info(?) ORDER BY cid`).all(table) as { name: string; pk: number }[]);
  const keys = columns.filter((column) => column.pk > 0).map((column) => column.name);
  if (!keys.length) throw new RestoreRefused(`ledger table ${table} has no primary key, so its new rows cannot be told apart`);
  const list = columns.map((column) => quote(column.name)).join(", ");
  const match = keys.map((key) => `m.${quote(key)} = c.${quote(key)}`).join(" AND ");
  const result = db.prepare(`INSERT INTO main.${quote(table)} (${list}) SELECT ${columns.map((column) => `c.${quote(column.name)}`).join(", ")}
    FROM cur.${quote(table)} c WHERE NOT EXISTS (SELECT 1 FROM main.${quote(table)} m WHERE ${match}) ORDER BY ${keys.map((key) => `c.${quote(key)}`).join(", ")}`).run();
  return Number(result.changes);
}

/** Removes a closed database's WAL and journal companions. */
function removeCompanions(file: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${file}${suffix}`, { force: true });
}

/** The lock a start takes, with the same rules for one a crash left. */
function holdDataDir(dataDir: string): DataDirLease {
  try {
    return acquireDataDirLease(dataDir);
  } catch (error) {
    throw new RestoreRefused(`Hattera has to be stopped first (hattera stop). ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function restoreHdb(options: RestoreOptions): Promise<RestoreReport> {
  if (!existsSync(options.backupFile)) throw new RestoreRefused(`there is no backup at ${options.backupFile}`);
  if (!existsSync(join(options.dataDir, HDB_FILE_NAME))) throw new RestoreRefused(`there is no hattera.db in ${options.dataDir} to restore into; start Hattera once so that it makes one, stop it, then restore`);
  const lease = holdDataDir(options.dataDir);
  try {
    return restoreHeld(options);
  } finally {
    try {
      lease.release();
    } catch (error) {
      // What was done stands. The next start takes over the lock of a
      // process that ended.
      console.error(`The lock of ${options.dataDir} could not be released: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** The restore, while nothing else works on the data folder. */
function restoreHeld(options: RestoreOptions): RestoreReport {
  const migrations = options.migrations ?? HDB_MIGRATIONS;
  checkMigrationList(migrations);
  const latest = sharedVersion(migrations);
  const now = options.now ?? Date.now;
  const currentFile = join(options.dataDir, HDB_FILE_NAME);

  if (isUnderWay(options.backupFile)) throw new RestoreRefused(`${options.backupFile} was still being written when Hattera stopped, so it is not whole. Choose another copy.`);
  let backupSchema: number;
  try {
    backupSchema = versionOf(options.backupFile, migrations);
  } catch (error) {
    // Also one whose journal says that its writing never ended.
    if (!isDamage(error) && (error as { errcode?: unknown } | null)?.errcode !== SQLITE_READONLY_ROLLBACK) throw error;
    throw new RestoreRefused(`${options.backupFile} is damaged, so nothing was restored. Choose another copy.`);
  }
  if (backupSchema > latest) throw new RestoreRefused(`the backup has schema version ${backupSchema}, newer than this version of Hattera knows (${latest}); restore it with the version that made it`);
  // VACUUM INTO of a full disk, or a file that was never one.
  if (backupSchema === 0) throw new RestoreRefused(`${options.backupFile} holds no records of Hattera`);
  let currentSchema: number;
  try {
    currentSchema = versionOf(currentFile, migrations);
  } catch (error) {
    throw isDamage(error) ? new RestoreRefused(`${DAMAGED} Then stop it and restore.`) : error;
  }
  if (currentSchema > latest) throw new RestoreRefused(`hattera.db has schema version ${currentSchema}, newer than this version of Hattera knows (${latest}). Update Hattera, or, while it is stopped, ${MOVE_ASIDE} Then stop it and restore.`);
  if (currentSchema !== latest || isBehind(currentFile, migrations)) {
    throw new RestoreRefused(`hattera.db has schema version ${currentSchema}, not all of this version's ${latest}; start Hattera once so it migrates, stop it, then restore`);
  }

  const at = now();
  const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
  // A working copy beside the database, migrated forward by the ordinary
  // open (which also writes a boots row for the restore).
  const workDir = join(options.dataDir, `restore-${stamp}`);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const workFile = join(workDir, HDB_FILE_NAME);
  try {
    copyFileSync(options.backupFile, workFile);
    const migrated = openHdb({ dataDir: workDir, appVersion: options.appVersion, migrations });
    const restoreBoot = migrated.bootId;
    migrated.close();

    // The database being replaced is kept as a backup itself.
    mkdirSync(backupsDir(options.dataDir), { recursive: true, mode: 0o700 });
    const preRestoreFile = join(backupsDir(options.dataDir), `hattera-pre-restore-${stamp}.db`);
    const current = new DatabaseSync(currentFile);
    try {
      vacuumInto(current, preRestoreFile);
      current.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      current.close();
    }

    const db = new DatabaseSync(workFile, { enableForeignKeyConstraints: false });
    let report: RestoreReport;
    try {
      db.exec(`ATTACH DATABASE '${currentFile.replaceAll("'", "''")}' AS cur`);
      db.exec("BEGIN IMMEDIATE");
      try {
        const carried: Record<string, number> = {};
        const ledgers = ledgerTables(db);
        const currentLedgers = ledgerTables(db, "cur");
        if (ledgers.join() !== currentLedgers.join()) throw new RestoreRefused(`the backup's ledgers (${ledgers.join(", ")}) differ from hattera.db's (${currentLedgers.join(", ")})`);
        for (const table of ledgers) {
          const count = carryTable(db, table);
          if (count) carried[table] = count;
        }
        // The quota thresholds rewind with the other settings, but their
        // versions are a ledger (0071) and were carried forward: record the
        // rewind as the next version, so the current row's version stays the
        // newest and the next change does not reuse a carried version.
        const policy = db.prepare("SELECT version FROM main.quota_policy WHERE id = 1").get() as { version: number | bigint } | undefined;
        const newest = Number((db.prepare("SELECT max(version) AS v FROM main.quota_policy_versions").get() as { v: number | bigint | null }).v ?? 0);
        if (policy && newest > Number(policy.version)) {
          db.prepare("UPDATE main.quota_policy SET version = ?, updated_at = ?, updated_by = 'restore' WHERE id = 1").run(newest + 1, at);
          db.prepare(`INSERT INTO main.quota_policy_versions (version, avoid_above_percent, wait_within_minutes, lead_reserve_percent, set_at, set_by)
            SELECT version, avoid_above_percent, wait_within_minutes, lead_reserve_percent, ?, 'restore' FROM main.quota_policy WHERE id = 1`).run(at);
        }

        // An announcement already delivered stays delivered (at most once).
        db.exec(`UPDATE main.outbox SET delivered_at = (SELECT c.delivered_at FROM cur.outbox c WHERE c.key = outbox.key), attempts = (SELECT c.attempts FROM cur.outbox c WHERE c.key = outbox.key)
          WHERE delivered_at IS NULL AND EXISTS (SELECT 1 FROM cur.outbox c WHERE c.key = outbox.key AND c.delivered_at IS NOT NULL)`);

        // Runs live in the backup cannot be: interrupted, reason restored.
        const live = db.prepare("SELECT id, status FROM main.runs WHERE status IN ('queued', 'running', 'waiting') ORDER BY created_at, id").all() as { id: string; status: string }[];
        for (const run of live) {
          db.prepare("UPDATE main.runs SET status = 'interrupted', wait_kind = NULL, interrupt_reason = 'restored', boot_id = ?, updated_at = ? WHERE id = ?").run(restoreBoot, at, run.id);
          db.prepare("INSERT INTO main.run_transitions (run_id, from_status, to_status, reason, at, boot_id) VALUES (?, ?, 'interrupted', 'restored from a backup', ?, ?)").run(run.id, run.status, at, restoreBoot);
          db.prepare("UPDATE main.run_segments SET status = 'interrupted', stop_reason = 'restored', ended_at = ? WHERE run_id = ? AND status = 'running'").run(at, run.id);
          db.prepare("UPDATE main.timers SET state = 'cancelled' WHERE kind = 'run_resume' AND ref = ? AND state = 'pending'").run(run.id);
          db.prepare("DELETE FROM main.run_queue WHERE entry_kind = 'run' AND ref = ?").run(run.id);
        }

        const dangling = new Map<string, DanglingReference>();
        for (const row of db.prepare("PRAGMA main.foreign_key_check").all() as { table: string; parent: string }[]) {
          const key = `${row.table}\u0000${row.parent}`;
          const entry = dangling.get(key) ?? { table: row.table, parent: row.parent, rows: 0 };
          entry.rows += 1;
          dangling.set(key, entry);
        }
        const id = ulid(at);
        report = { id, backupFile: options.backupFile, backupSchema, preRestoreFile, carried, dangling: [...dangling.values()], interruptedRuns: live.map((run) => run.id) };
        db.prepare(`INSERT INTO main.restores (id, restored_at, backup_file, backup_schema, pre_restore_file, carried_json, dangling_json, interrupted_runs)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, at, basename(options.backupFile), backupSchema, basename(preRestoreFile), JSON.stringify(carried), JSON.stringify(report.dangling), live.length);
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      db.exec("DETACH DATABASE cur");
      const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
      if (integrity !== "ok") throw new Error(`the restored database failed its integrity check (${integrity}); hattera.db was not replaced`);
      // One file, so nothing of it is left in a WAL beside the move.
      db.exec("PRAGMA journal_mode = DELETE");
    } finally {
      db.close();
    }

    // The swap. The old database was checkpointed and closed, so its WAL
    // companions hold nothing; they go first, so none is ever read against
    // the restored file. The rename then replaces hattera.db in one step:
    // a kill at any point leaves either database whole.
    removeCompanions(currentFile);
    renameSync(workFile, currentFile);
    return report;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
