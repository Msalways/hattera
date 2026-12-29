// The store never takes the last room of a disk from the rest of Hattera:
// before it makes, updates or copies hattera.db, it looks at what is free.
import { freeVolumeBytes } from "../free-space.ts";

const MB = 1024 * 1024;

/** What stays free for messages.db and hattera.db to go on writing: each
 * one's log grows to about 4 MB before SQLite takes it back. */
export const ROOM_LEFT = 8 * MB;
/** What a new hattera.db takes: 2.5 MB at its highest, the file and its log
 * (measured with 106 migrations). */
export const NEW_STORE = 3 * MB;

const inMb = (bytes: number) => `${Math.round((bytes / MB) * 10) / 10} MB`;

/** Throws when `dir`'s disk has less free than `needs` and ROOM_LEFT.
 * `undone` says what was not done, `way` what to do about it. A disk that does not say goes on: what
 * does not fit then fails by itself. */
export function assertRoom(dir: string, needs: number, undone: string, way: string, freeBytes: (dir: string) => number = freeVolumeBytes): void {
  let free: number;
  try {
    free = freeBytes(dir);
  } catch {
    return;
  }
  if (free >= needs + ROOM_LEFT) return;
  throw Object.assign(new Error(`${undone}: ${inMb(free)} are free, and it needs ${inMb(needs + ROOM_LEFT)}. ${inMb(ROOM_LEFT)} of them stay free for bots and chats.${way}`), { code: "ENOSPC" });
}
