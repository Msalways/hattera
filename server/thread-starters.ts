// Who each thread is for, when a signed-in person can be named: the person
// who opened it from a session, or — for a thread a bot opened while working
// on someone's request — the person that request came from. One small
// server-private file (<data>/thread-starters.json, 0600), never sent to a
// client and never part of a bot or room record, so no wire projection can
// leak it. It decides one thing only: on a workspace several people share,
// whose session may answer the cards raised in that thread
// (server/index.ts cardAnswerRefusal). A thread with no entry names nobody,
// and then anyone who may chat may answer, as before.
//
// It also names who opened each room, by the room's id (A4), under the file's
// `rooms` key: on a Cloud home that person may rename the room, and the
// room's opener counts as a starter of each of its threads. A room is never
// looked up through whichever of its threads is shown. Rooms opened before
// openers were kept by room take the person of the thread they opened with
// (adoptRoomOpeners), once.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

const KEY = /^p_[\w-]{22}$/;
const THREAD = /^[\w-]{1,128}$/;
/** Oldest entries go first past this; a thread that old has long settled. */
const MAX_ENTRIES = 50_000;

export class ThreadStarters {
  private readonly starters = new Map<string, string>();
  private readonly rooms = new Map<string, string>();
  /** The file already keeps rooms by id: nothing left to adopt. */
  private roomsKept = false;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return; // absent or unreadable: nobody is named, which is today's behaviour
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [threadId, person] of Object.entries(raw)) {
      if (THREAD.test(threadId) && typeof person === "string" && KEY.test(person)) this.starters.set(threadId, person);
    }
    const rooms = (raw as Record<string, unknown>).rooms;
    if (rooms && typeof rooms === "object" && !Array.isArray(rooms)) {
      this.roomsKept = true;
      for (const [roomId, person] of Object.entries(rooms)) {
        if (THREAD.test(roomId) && typeof person === "string" && KEY.test(person)) this.rooms.set(roomId, person);
      }
    }
  }

  /** Who opened the room, when a signed-in person can be named. */
  roomOpener(roomId: string): string | undefined {
    return this.rooms.get(roomId);
  }

  /** Record once; a room keeps the person who opened it. */
  setRoomOpener(roomId: string, person: string | undefined): void {
    if (!person || !KEY.test(person) || !THREAD.test(roomId) || this.rooms.has(roomId)) return;
    this.rooms.set(roomId, person);
    while (this.rooms.size > MAX_ENTRIES) this.rooms.delete(this.rooms.keys().next().value!);
    this.save();
  }

  /** Once, for a file written before rooms were kept by id: each room's
   * opener is the person of the thread it opened with (its oldest thread),
   * as recorded when the room was made. Later boots keep what this wrote. */
  adoptRoomOpeners(rooms: ReadonlyArray<{ id: string; openedWith: string | undefined }>): void {
    if (this.roomsKept) return;
    this.roomsKept = true;
    for (const room of rooms) {
      const person = room.openedWith ? this.starters.get(room.openedWith) : undefined;
      if (person && THREAD.test(room.id) && !this.rooms.has(room.id)) this.rooms.set(room.id, person);
    }
    this.save();
  }

  get(threadId: string): string | undefined {
    return this.starters.get(threadId);
  }

  /** The threads opened for one person, newest first, at most `limit`. */
  threadsOf(person: string, limit: number): string[] {
    const threads: string[] = [];
    for (const [threadId, starter] of [...this.starters].reverse()) {
      if (starter !== person) continue;
      threads.push(threadId);
      if (threads.length >= limit) break;
    }
    return threads;
  }

  /** Everyone a thread here was opened for. */
  people(): Set<string> {
    return new Set(this.starters.values());
  }

  /** Name `to` for every thread whose person `move` accepts: a one-time
   * migration (server/cloud-owner.ts), not an ordinary record. The threads
   * that changed. */
  reassign(move: (person: string) => boolean, to: string): string[] {
    if (!KEY.test(to)) return [];
    const moved: string[] = [];
    for (const [threadId, person] of this.starters) {
      if (person === to || !move(person)) continue;
      this.starters.set(threadId, to);
      moved.push(threadId);
    }
    let roomsMoved = false;
    for (const [roomId, person] of this.rooms) {
      if (person === to || !move(person)) continue;
      this.rooms.set(roomId, to);
      roomsMoved = true;
    }
    if (moved.length || roomsMoved) writeFileAtomic(this.file, this.serialized(), { mode: 0o600 });
    return moved;
  }

  /** Record once; a thread keeps the person it was first opened for. */
  set(threadId: string, person: string | undefined): void {
    if (!person || !KEY.test(person) || !THREAD.test(threadId) || this.starters.has(threadId)) return;
    this.starters.set(threadId, person);
    while (this.starters.size > MAX_ENTRIES) this.starters.delete(this.starters.keys().next().value!);
    this.save();
  }

  /** `rooms` is written once rooms are kept by id (adopted or recorded),
   * even empty, so the one-time adoption never runs again. */
  private serialized(): string {
    const rooms = this.roomsKept || this.rooms.size ? { rooms: Object.fromEntries(this.rooms) } : {};
    return JSON.stringify({ ...Object.fromEntries(this.starters), ...rooms }) + "\n";
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, this.serialized(), { mode: 0o600 });
    } catch (error) {
      // Kept in memory for this run; after a restart the thread or room names nobody.
      console.warn(`thread starters: could not save ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
