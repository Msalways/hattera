// Where events in an app come from. One small interface, so that the common
// part (watcher.ts) is the same for a service that tells Hattera at once, for
// one that has to be looked at every few minutes, and for any later one.
//
// A source only reads. It says what is there now, what is new since a
// bookmark, and what went wrong; whether something starts, how often and how
// late is decided by the watcher, never here.
import type { EventFields } from "../../shared/routine-conditions.ts";
import type { AppStart, OfferedStart, WatchTrouble } from "../../shared/routine-starts.ts";

/** One start of one routine. Each has its own list of what it has seen. */
export interface Watch {
  routineId: string;
  /** What is watched, as a short name (watchKey in server/routines.ts). */
  key: string;
  start: AppStart;
  /** When the routine went on. */
  since?: number;
}

export interface FoundEvent {
  /** The app's own name for it. It must be the same each time the event is
   * told, and a different one when a known item is to count again: a pull
   * request that was a draft and is ready now is another event, and for what
   * is ahead, its time is part of the name. */
  key: string;
  /** When it happened, or when what it is about begins. */
  at: number;
  fields: EventFields;
  /** What the person knows it by, for the list of what came in: at most a line. */
  name?: string;
  /** The account that is connected did it itself. It starts nothing. Not for
   * what is ahead: one's own meeting counts. */
  own?: true;
  /** It is about something ahead, such as a meeting: start only now. */
  dueAt?: number;
}

export interface Look {
  events: FoundEvent[];
  /** Given back at the next look. */
  bookmark?: string;
  /** There was more than it could read, so some may be missing. */
  more?: true;
  /** What went wrong after this much was read. It is kept all the same, and the
   * bookmark goes with it. */
  trouble?: WatchProblem;
}

/** Why a source cannot do what it was asked, in a form the screen has words for. */
export class WatchProblem extends Error {
  readonly why: WatchTrouble;
  readonly retryAfterMs: number | undefined;
  constructor(why: WatchTrouble, retryAfterMs?: number) {
    super(`The app cannot be watched: ${why}`);
    this.why = why;
    this.retryAfterMs = retryAfterMs;
  }
}

/** What the watcher hears from a source whose events arrive by themselves. */
export interface SourceListener {
  arrived(watch: Pick<Watch, "routineId" | "key">, events: FoundEvent[]): void;
  /** The line was broken, or may have been: catch up on every watch. */
  interrupted(): void;
  /** Somebody changed this connection, or it cannot be said which: what is in
   * trouble there may be right again. */
  changed(connection?: string): void;
}

export interface EventSource {
  /** How connections of this source begin: `<id>:<its own name for it>`. */
  readonly id: string;
  /** Every start it offers, for the connections there are now. */
  starts(signal: AbortSignal): Promise<OfferedStart[]>;
  /** Whether the events of this start arrive by themselves. If not, it is
   * looked at every few minutes. */
  arrives(start: AppStart): boolean;
  /** Begins to watch, and gives everything that is there already: none of it
   * starts anything, except at its time what is still ahead. Asked twice for the same watch, it does nothing new.
   * `watch.bookmark` is what it gave before, if it was watched until now. It
   * is there to undo things by, not to look since then: what is there, is seen.
   * With `note` it can keep a bookmark before it changes something in the app,
   * so that `stop` can undo it even when Hattera ends before this answers. */
  begin(watch: Watch & { bookmark?: string }, signal: AbortSignal, note?: (bookmark: string) => void): Promise<Look>;
  /** Asked for a watch it does not have, it does nothing. With the bookmark
   * it gave, when there is one: Hattera may have been started again since. */
  stop(watch: Watch & { bookmark?: string }, signal: AbortSignal): Promise<void>;
  /** What is new since the bookmark. It may tell again what it told before. */
  catchUp(watch: Watch, bookmark: string | undefined, signal: AbortSignal): Promise<Look>;
  /** What is wrong with a watch whose events arrive by themselves, or null. For
   * every source: "gone" when it can tell that without asking. */
  health(watch: Watch): WatchTrouble | null;
  /** What this start would have seen lately, for a person who is choosing it.
   * It only reads: nothing is watched or remembered from it. Left out where
   * the app has no way to give what is past. */
  past?(start: AppStart, signal: AbortSignal): Promise<Look>;
  /** Reads an event with a `dueAt` once more, just before it starts a run.
   * Null when it is off, or not at that time any more. */
  again?(watch: Watch, event: { key: string; at: number }, signal: AbortSignal): Promise<FoundEvent | null>;
  /** Called once, before anything else. */
  listen?(listener: SourceListener): void;
  /** Called at every round, a few times a minute, whatever is watched. */
  round?(): void;
  /** Hattera stands still or stops: no more lines. The next catchUp opens them. */
  close?(): void;
}

export const sourceOf = <T extends Pick<EventSource, "id">>(sources: readonly T[], start: Pick<AppStart, "connection">): T | undefined =>
  sources.find(({ id }) => start.connection?.startsWith(`${id}:`));
