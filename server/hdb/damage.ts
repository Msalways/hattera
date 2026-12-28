// What a person can do about a hattera.db that this Hattera cannot open, and
// how a damaged one is told from one that is only locked or has no room. The
// words are short enough for a Needs you item, and the way they say is
// tested (workspace-backup.test.ts, copies.test.ts).
import type { DatabaseSync } from "node:sqlite";

export const MOVE_ASIDE = "move hattera.db, hattera.db-wal and hattera.db-shm out of its data folder, and start it again: it makes a new file.";
/** What only hattera.db holds. */
export const ONLY_IN_STORE = "model routing's choices, runs, projects, knowledge memory, and what routines saw in apps";
export const DAMAGED = `hattera.db is damaged. Stop Hattera, ${MOVE_ASIDE} Lost with the old one: ${ONLY_IN_STORE}. Bots and chats stay.`;

/** What the owner reads about a failure of hattera.db. Whoever it failed for
 * words it with SQLite's own two sentences for damage, which say no way out. */
export const storeWords = (why: string): string => /database disk image is malformed|file is not a database/.test(why) ? DAMAGED : why;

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
