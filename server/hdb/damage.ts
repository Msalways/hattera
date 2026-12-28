// What a person can do about a hattera.db that this Hattera cannot open, and
// how a damaged one is told from one that is only locked or has no room. The
// words are short enough for a Needs you item, and the way they say is
// tested (workspace-backup.test.ts, copies.test.ts).
import type { DatabaseSync } from "node:sqlite";

export const MOVE_ASIDE = "move hattera.db, hattera.db-wal and hattera.db-shm out of its data folder, and start it again: it makes a new file.";
/** What only hattera.db holds. */
export const ONLY_IN_STORE = "model routing's choices, runs, projects, knowledge memory, and what routines saw in apps";
export const DAMAGED = `hattera.db is damaged. Stop Hattera, ${MOVE_ASIDE} Lost with the old one: ${ONLY_IN_STORE}. Bots and chats stay.`;

/** An update that failed names its own way back (open.ts). */
export const COPY_TAKEN = "The copy taken before migrating is";
/** What the owner reads about a failure of hattera.db. Whoever it failed for
 * words it with SQLite's own sentences for damage, which say no way out. */
export const storeWords = (why: string): string =>
  !why.includes(COPY_TAKEN) && /database disk image is malformed|malformed database schema|file is not a database/.test(why) ? DAMAGED : why;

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

/** Whether it is the disk or a lock, and not what was asked: it works again
 * once that passes. */
export function mayPass(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  // SQLITE_BUSY, LOCKED, READONLY, IOERR, FULL and CANTOPEN.
  return code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && [5, 6, 8, 10, 13, 14].includes(errcode & 0xff);
}
