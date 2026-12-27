// Scheduled backups of hattera.db (P2-15, invariant 5, Q60's track
// recommendation). A backup is a `VACUUM INTO` copy under backups/. It gets
// its name only once it is whole: written beside, opened, checked, and then
// renamed. One that fails is removed and the failure reported, so it takes
// no place among the kept ones. Kinds and how many are kept:
//
// - hourly, only while work is under way, which the routing spine says: 24;
// - daily: 7;
// - weekly: 4.
//
// The store fires them from durable `backup` timers (P2-10), one per kind,
// each setting its next one. Of the copies taken before a migration
// (open.ts) the newest MIGRATION_COPIES_KEPT stay, and always the last
// one's. The copy taken before a restore (restore.ts) is never pruned.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assertSound, isDamage } from "./damage.ts";
import { schemaVersion } from "./migrate.ts";
import { assertRoom } from "./room.ts";

export type BackupKind = "hourly" | "daily" | "weekly";
export const BACKUP_KINDS: readonly BackupKind[] = ["hourly", "daily", "weekly"];
export const BACKUP_PERIOD_MS: Record<BackupKind, number> = { hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000 };
export const BACKUP_KEEP: Record<BackupKind, number> = { hourly: 24, daily: 7, weekly: 4 };

const PREFIX = "hattera-scheduled-";

export const backupsDir = (dataDir: string) => join(dataDir, "backups");

const stampOf = (at: number) => new Date(at).toISOString().replace(/[:.]/g, "-");

const UNDER_WAY = ".partial";
/** A copy that is being written, or was when its process was killed: a name
 * made here, with UNDER_WAY. Nothing lists, counts or restores it. */
const PARTIAL = /^hattera-[0-9A-Za-z.+_-]+-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-\d+)?\.db\.partial(?:-journal)?$/;

export const isUnderWay = (file: string) => file.endsWith(UNDER_WAY);

/** Removes each file of `list` and returns those that went. Never throws:
 * one that cannot go (locked, or held open by another program) is said, keeps
 * no other from going, and is tried again with the next copy. */
function removeOld(list: () => readonly string[]): string[] {
  const attempt = (what: string, work: () => void) => {
    try {
      work();
      return true;
    } catch (error) {
      console.error(`[store] ${what} could not be removed, and is tried again with the next copy: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  let files: readonly string[] = [];
  attempt("old copies", () => { files = list(); });
  return files.filter((file) => attempt(basename(file), () => rmSync(file, { force: true })));
}

/** Removes what a kill left of a copy. One process writes copies at a time,
 * so whoever is about to write one, or has just started, owns them all. */
export function removeCutCopies(dir: string): void {
  if (!existsSync(dir)) return;
  removeOld(() => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && PARTIAL.test(entry.name)).map((entry) => join(dir, entry.name)));
}

/** A `VACUUM INTO` copy of `db` at `target`, there whole or not at all.
 * Outside any transaction; never onto an existing file. */
export function vacuumInto(db: DatabaseSync, target: string): void {
  if (existsSync(target)) throw new Error(`a backup already exists at ${target}`);
  removeCutCopies(dirname(target));
  const partial = `${target}${UNDER_WAY}`;
  try {
    db.exec(`VACUUM INTO '${partial.replaceAll("'", "''")}'`);
    assertWhole(partial, schemaVersion(db));
    const fd = openSync(partial, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(partial, target);
  } catch (error) {
    removeOld(() => [partial]);
    // Damage is the database's own, which a person must hear of, or only
    // this copy's.
    if (!isDamage(error)) throw error;
    assertSound(db);
    throw new Error(`the copy ${basename(target)} is not whole`, { cause: error });
  }
}

/** Throws unless the copy opens, holds together and has this schema. */
function assertWhole(file: string, schema: number): void {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    if (schemaVersion(copy) !== schema) throw new Error(`the copy ${basename(file)} is not whole`);
    assertSound(copy);
  } finally {
    copy.close();
  }
}

/** Takes one scheduled backup of this kind; returns its file. */
export function takeScheduledBackup(db: DatabaseSync, dataDir: string, kind: BackupKind, at: number, freeBytes?: (dir: string) => number): string {
  const { size } = db.prepare("SELECT page_count * page_size AS size FROM pragma_page_count, pragma_page_size").get() as { size: number };
  assertRoom(dataDir, size, "too little room", "", freeBytes);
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

/** The copies too many of a kind, given newest first. `made`, the one just
 * taken, never is, whatever the clock says: a clock that was wrong once
 * leaves copies of a later date. */
const tooMany = (newestFirst: readonly string[], keep: number, made: string) => newestFirst.slice(keep).filter((file) => file !== made);

/** After a scheduled backup was taken (`made`): removes the oldest ones of
 * its kind. */
export function pruneBackups(dataDir: string, kind: BackupKind, made: string): string[] {
  return removeOld(() => tooMany(scheduledBackups(dataDir, kind).reverse(), BACKUP_KEEP[kind], made));
}

export const MIGRATION_COPIES_KEPT = 3;
/** As migrationCopyStem names them, with vacuum's suffix for a second one in
 * the same millisecond. Nothing else in the folder matches. */
const MIGRATION_COPY = /^hattera-[0-9A-Za-z.+_-]+-s(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)(?:-(\d+))?\.db$/;

/** The name, without its ending, of the copy taken before a migration from
 * schema `version`. */
export function migrationCopyStem(appVersion: string, version: number, at: number): string {
  return `hattera-${appVersion.replace(/[^0-9A-Za-z.+-]/g, "_")}-s${version}-${stampOf(at)}`;
}

/** The copies taken before a migration, newest first. */
function migrationCopies(dataDir: string): { file: string; version: number }[] {
  const dir = backupsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const match = entry.isFile() ? MIGRATION_COPY.exec(entry.name) : null;
    return match ? [{ file: join(dir, entry.name), version: Number(match[1]), stamp: match[2]!, suffix: Number(match[3] ?? 1) }] : [];
  }).sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : b.suffix - a.suffix));
}

/** The copy an update that failed at an earlier start took of this very
 * database, or null. Every start that opens it adds a row to `boots`, so a
 * copy with the same ones misses nothing. */
export function migrationCopyOf(db: DatabaseSync, dataDir: string): string | null {
  const version = schemaVersion(db);
  const boots = (of: DatabaseSync) => JSON.stringify(of.prepare("SELECT id, clean_exit FROM boots ORDER BY id").all());
  for (const { file, version: copied } of migrationCopies(dataDir)) {
    if (copied !== version) continue;
    try {
      const copy = new DatabaseSync(file, { readOnly: true });
      try {
        if (boots(copy) !== boots(db)) continue;
      } finally {
        copy.close();
      }
      assertWhole(file, version);
      return file;
    } catch {
      // One that cannot be read is none: a new one is taken.
    }
  }
  return null;
}

/** After a migration succeeded: removes the oldest copies taken before one,
 * beyond the newest MIGRATION_COPIES_KEPT. `made` is this migration's own.
 * Returns the removed files. */
export function pruneMigrationCopies(dataDir: string, made: string): string[] {
  return removeOld(() => tooMany(migrationCopies(dataDir).map((copy) => copy.file), MIGRATION_COPIES_KEPT, made));
}

/** The next due time after `due` for a kind: one period on, or one period
 * from now when the server was down past it (no catch-up burst). */
export function nextBackupDue(kind: BackupKind, due: number, now: number): number {
  const next = due + BACKUP_PERIOD_MS[kind];
  return next > now ? next : now + BACKUP_PERIOD_MS[kind];
}
