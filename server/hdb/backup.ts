// Scheduled backups of hattera.db (P2-15, invariant 5, Q60's track
// recommendation). A backup is a `VACUUM INTO` copy under backups/, checked
// with `integrity_check` before it counts; one that fails the check is
// removed and the failure reported. Kinds and how many are kept:
//
// - hourly, only while work is under way, which the routing spine says: 24;
// - daily: 7;
// - weekly: 4.
//
// The store fires them from durable `backup` timers (P2-10), one per kind,
// each setting its next one. The copies taken before a migration
// (open.ts) and before a restore (restore.ts) are named differently and
// are never pruned here.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type BackupKind = "hourly" | "daily" | "weekly";
export const BACKUP_KINDS: readonly BackupKind[] = ["hourly", "daily", "weekly"];
export const BACKUP_PERIOD_MS: Record<BackupKind, number> = { hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000 };
export const BACKUP_KEEP: Record<BackupKind, number> = { hourly: 24, daily: 7, weekly: 4 };

const PREFIX = "hattera-scheduled-";

export const backupsDir = (dataDir: string) => join(dataDir, "backups");

const stampOf = (at: number) => new Date(at).toISOString().replace(/[:.]/g, "-");

/** A `VACUUM INTO` copy of `db` at `target`, then checked. Outside any
 * transaction; never onto an existing file. Throws, leaving no file, when
 * the copy is not sound. */
export function vacuumInto(db: DatabaseSync, target: string): void {
  if (existsSync(target)) throw new Error(`a backup already exists at ${target}`);
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  const check = new DatabaseSync(target, { readOnly: true });
  let result: string;
  try {
    result = (check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  } finally {
    check.close();
  }
  if (result !== "ok") {
    rmSync(target, { force: true });
    throw new Error(`the backup at ${target} failed its integrity check (${result}) and was removed`);
  }
}

/** Takes one scheduled backup of this kind; returns its file. */
export function takeScheduledBackup(db: DatabaseSync, dataDir: string, kind: BackupKind, at: number): string {
  const dir = backupsDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stem = `${PREFIX}${kind}-${stampOf(at)}`;
  let target = join(dir, `${stem}.db`);
  for (let suffix = 2; existsSync(target); suffix += 1) target = join(dir, `${stem}-${suffix}.db`);
  vacuumInto(db, target);
  return target;
}

/** The scheduled backups of a kind, oldest first. */
export function scheduledBackups(dataDir: string, kind: BackupKind): string[] {
  const dir = backupsDir(dataDir);
  if (!existsSync(dir)) return [];
  // The ISO stamp sorts in time order; a same-stamp suffix sorts after.
  return readdirSync(dir).filter((name) => name.startsWith(`${PREFIX}${kind}-`) && name.endsWith(".db")).sort().map((name) => join(dir, name));
}

/** Removes the oldest scheduled backups beyond each kind's count. */
export function pruneBackups(dataDir: string, keep: Record<BackupKind, number> = BACKUP_KEEP): string[] {
  const removed: string[] = [];
  for (const kind of BACKUP_KINDS) {
    const files = scheduledBackups(dataDir, kind);
    for (const file of files.slice(0, Math.max(0, files.length - keep[kind]))) {
      rmSync(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

/** The next due time after `due` for a kind: one period on, or one period
 * from now when the server was down past it (no catch-up burst). */
export function nextBackupDue(kind: BackupKind, due: number, now: number): number {
  const next = due + BACKUP_PERIOD_MS[kind];
  return next > now ? next : now + BACKUP_PERIOD_MS[kind];
}
