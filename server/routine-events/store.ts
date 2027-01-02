// The events routines wait for, in hattera.db. An event is a row before it can
// start anything, and one row for good: `INSERT ... ON CONFLICT` on an id made
// of the routine, the start and the app's own name for it. Which run it
// started is kept twice, here and in the run itself (RoutineRun.events), so a
// stop between the two starts nothing a second time.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { EventFields, EventValue } from "../../shared/routine-conditions.ts";
import { EVENT_MAX_AGE_MS, type AppStart, type RoutineEventOutcome, type RoutineEventRow, type WatchTrouble } from "../../shared/routine-starts.ts";
import { currentStore } from "../hdb/store.ts";
import { inTransaction } from "../routing/transaction.ts";
import type { FoundEvent, Look, Watch } from "./source.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Why an event from before the routine went on is listed all the same. */
const CAME_LATE = "came late";
export const TOO_OLD = "What started this run was too old by the time it could start";
/** What an event said is kept this long, and that it was seen as long as the
 * app may still list it, and then this long. */
const FIELDS_KEPT_MS = 30 * DAY_MS;
const SEEN_KEPT_MS = 90 * DAY_MS;
/** The app's clock and this one are not the same. */
export const CLOCK_SLACK_MS = 2 * 60_000;
/** Its name stands among what the event said, so that both go together. */
const NAME = "@name", MAX_NAME = 80;
const KEPT_NAME = `CASE WHEN json_valid(fields) THEN json_extract(fields, '$."${NAME}"') END`;
const MAX_TEXT = 20_000, MAX_ITEMS = 200, MAX_FIELDS = 100;

export interface WatchRow extends Watch {
  since: number;
  /** `since`, or earlier where the clock was ahead when it was turned on. */
  countsFrom: number;
  /** `new`: the app has not been asked yet, or did not answer. `ending`: it
   * is wanted no more, and the app has not confirmed that yet. */
  state: "new" | "on" | "ending";
  bookmark?: string;
  lookedAt?: number;
  nextLookAt?: number;
  failingSince?: number;
  failures: number;
  failure?: WatchTrouble;
  /** What the person has been told since it last went well. */
  told: readonly WatchTrouble[];
  /** Its last look could not read everything. */
  missedAt?: number;
  /** What `start` said cannot be read any more. */
  broken?: true;
}
export interface WaitingEvent {
  id: string;
  routineId: string;
  startKey: string;
  key: string;
  at: number;
  dueAt?: number;
  fields: EventFields;
  /** The fields of which only the first part is kept. */
  cut: string[];
  /** What it said cannot be read any more. */
  unreadable?: true;
}

export const eventId = (watch: Pick<Watch, "routineId" | "key">, key: string): string =>
  createHash("sha256").update(JSON.stringify([watch.routineId, watch.key, key])).digest("hex");

/** What is kept as JSON, or null when it cannot be read. That is about this
 * one row: it must not hold up any other. */
function readKept<T extends object>(text: string): T | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value as T : null;
  } catch { return null; }
}

/** An event may say anything, of any length. */
export function clipped(fields: EventFields): { fields: EventFields; cut: string[] } {
  const cut = new Set<string>();
  const text = (key: string, value: string) => {
    if (value.length <= MAX_TEXT) return value;
    cut.add(key);
    return `${value.slice(0, MAX_TEXT)} (cut off here by Hattera)`;
  };
  const clip = (key: string, value: EventValue): EventValue => {
    if (typeof value === "string") return text(key, value);
    if (!Array.isArray(value)) return value;
    if (value.length > MAX_ITEMS) cut.add(key);
    return value.slice(0, MAX_ITEMS).map((item) => text(key, item));
  };
  const kept = Object.fromEntries(Object.entries(fields).slice(0, MAX_FIELDS).map(([key, value]) => [key, clip(key, value)]));
  return { fields: kept, cut: [...cut] };
}
/** What an event said, or null when it cannot be read. */
/** One line without anything that cannot be seen. */
function nameField(name: string | undefined): EventFields {
  const line = [...(name ?? "").slice(0, MAX_TEXT).replace(/\s+/gu, " ").replace(/\p{C}/gu, "").trim()];
  return line.length ? { [NAME]: line.length > MAX_NAME ? `${line.slice(0, MAX_NAME - 1).join("").trimEnd()}…` : line.join("") } : {};
}

function saidIn(row: Row): { fields: EventFields; cut: string[] } | null {
  const kept = readKept<EventFields>((row.fields as string | null) ?? "{}"), cut = row.cut ? readKept<string[]>(row.cut as string) : [];
  if (!kept || !cut) return null;
  const { [NAME]: _name, ...fields } = kept;
  return { fields, cut };
}
const NOT_READ: AppStart = { kind: "app", id: "", app: "", start: "" };

type Row = Record<string, string | number | null>;
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null)) as T;
const watchOf = (row: Row): WatchRow => defined({
  routineId: row.routine_id as string, key: row.start_key as string, start: readKept<AppStart>(row.start as string) ?? NOT_READ,
  broken: readKept(row.start as string) ? undefined : true, since: row.since as number,
  countsFrom: row.counts_from as number, state: row.state as WatchRow["state"],
  bookmark: row.bookmark as string, lookedAt: row.looked_at as number, nextLookAt: row.next_look_at as number,
  failingSince: row.failing_since as number, failures: row.failures as number, failure: row.failure as WatchTrouble,
  told: readKept<WatchTrouble[]>(row.told as string) ?? [], missedAt: row.missed_at as number,
});

export class RoutineEventStore {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  /** On a full disk SQLite ends the transaction itself: what is thrown stays
   * the reason then, which the watcher goes by. */
  private together<T>(work: () => T): T {
    return inTransaction(this.db, work);
  }

  /** Throws while nothing can be written here. It leaves nothing behind. */
  tryWriting(): void {
    this.together(() => {
      this.db.exec("INSERT INTO routine_watches (routine_id, start_key, since, counts_from, state, start) VALUES ('', '', 0, 0, 'new', '{}')");
      this.db.exec("DELETE FROM routine_watches WHERE routine_id = ''");
    });
  }

  watches(): WatchRow[] {
    return (this.db.prepare("SELECT * FROM routine_watches ORDER BY routine_id, start_key").all() as Row[]).map(watchOf);
  }
  watch({ routineId, key }: Pick<Watch, "routineId" | "key">): WatchRow | undefined {
    const row = this.db.prepare("SELECT * FROM routine_watches WHERE routine_id = ? AND start_key = ?").get(routineId, key) as Row | undefined;
    return row && watchOf(row);
  }

  /** From now on this start counts. What is there already is seen, except
   * what is still ahead: its time has yet to come. And when the app answers
   * long after the routine went on, except what happened since then. */
  begin(watch: Watch, since: number, present: Look, now: number, nextLookAt: number | undefined): void {
    this.together(() => {
      this.settleWaiting(watch, "stopped", now);
      this.db.prepare(`INSERT OR REPLACE INTO routine_watches (routine_id, start_key, since, counts_from, state, start, bookmark, looked_at, next_look_at, missed_at)
        VALUES (?, ?, ?, ?, 'on', ?, ?, ?, ?, ?)`).run(watch.routineId, watch.key, since, Math.min(since, now), JSON.stringify(watch.start), present.bookmark ?? null, now, nextLookAt ?? null, present.more ? now : null);
      for (const event of present.events) {
        const counts = event.dueAt !== undefined ? event.dueAt > now : event.at > since + CLOCK_SLACK_MS && event.at <= now;
        this.write(watch, event, !counts ? "before" : event.own && event.dueAt === undefined ? "own" : "waiting", now);
      }
    });
  }
  /** The app could not be asked yet. The routine stays on, so what is wrong
   * is kept here. */
  expect(watch: Watch, since: number, now: number): WatchRow {
    const known = this.watch(watch);
    if (known?.since !== since || known.state !== "new") {
      // What the source left in the app is still there, so its bookmark stays.
      this.db.prepare(`INSERT OR REPLACE INTO routine_watches (routine_id, start_key, since, counts_from, state, start, bookmark) VALUES (?, ?, ?, ?, 'new', ?, ?)`)
        .run(watch.routineId, watch.key, since, Math.min(since, now), JSON.stringify(watch.start), known?.bookmark ?? null);
    }
    return this.watch(watch)!;
  }
  /** The routine says itself what the row could not. */
  mend(watch: Watch): void {
    this.db.prepare("UPDATE routine_watches SET start = ? WHERE routine_id = ? AND start_key = ?").run(JSON.stringify(watch.start), watch.routineId, watch.key);
  }
  /** Something is about to change in the app, and this says how to undo it. */
  note(watch: Watch, since: number, bookmark: string, now: number): void {
    this.expect(watch, since, now);
    this.db.prepare("UPDATE routine_watches SET bookmark = ? WHERE routine_id = ? AND start_key = ?").run(bookmark, watch.routineId, watch.key);
  }
  /** The clock was ahead when it was turned on. */
  countFrom(watch: Pick<Watch, "routineId" | "key">, from: number): void {
    this.db.prepare("UPDATE routine_watches SET counts_from = ? WHERE routine_id = ? AND start_key = ?").run(from, watch.routineId, watch.key);
  }
  /** It is wanted no more: from now on what waited there starts nothing,
   * whenever the app confirms it. */
  ending(watch: Pick<Watch, "routineId" | "key">, now: number): void {
    this.together(() => {
      this.settleWaiting(watch, "stopped", now);
      this.db.prepare(`UPDATE routine_watches SET state = 'ending', failing_since = NULL, failures = 0, failure = NULL, told = '[]', next_look_at = NULL
        WHERE routine_id = ? AND start_key = ?`).run(watch.routineId, watch.key);
    });
  }

  /** What came to light, with the bookmark that says so: both or neither.
   * False when this start is not watched since then any more. After a look that
   * did not get to its end (`trouble`) what is wrong there stays as it was. */
  save(watch: Watch, since: number, look: Look, now: number, looked?: { nextLookAt: number | undefined }): boolean {
    return this.together(() => {
      const row = this.watch(watch);
      if (!row || row.since !== since) return false;
      for (const event of look.events) {
        const before = event.dueAt === undefined && !event.own && event.at < row.countsFrom - CLOCK_SLACK_MS;
        this.write(watch, event, before ? "before" : event.own && event.dueAt === undefined ? "own" : "waiting", now, before ? CAME_LATE : null);
      }
      if (look.trouble) {
        this.db.prepare("UPDATE routine_watches SET bookmark = COALESCE(?, bookmark), missed_at = COALESCE(?, missed_at) WHERE routine_id = ? AND start_key = ?")
          .run(look.bookmark ?? null, look.more ? now : null, watch.routineId, watch.key);
      } else if (looked) {
        this.db.prepare(`UPDATE routine_watches SET bookmark = COALESCE(?, bookmark), looked_at = ?, next_look_at = ?, missed_at = COALESCE(?, missed_at),
          failing_since = NULL, failures = 0, failure = NULL, told = '[]' WHERE routine_id = ? AND start_key = ?`)
          .run(look.bookmark ?? null, now, looked.nextLookAt ?? null, look.more ? now : null, watch.routineId, watch.key);
      }
      return true;
    });
  }

  /** An event known already stays what it became. Only what is still ahead is
   * read anew, and waits again after its routine was off or it was called off.
   * That it was seen is noted once a day: many apps list the same at each look. */
  private write(watch: Watch, event: FoundEvent, outcome: RoutineEventOutcome, now: number, reason: string | null = null): void {
    const waits = outcome === "waiting";
    const kept = waits ? clipped(event.fields) : null;
    // What was there already when the routine went on is not listed.
    const said = { ...kept?.fields, ...(outcome === "before" && !reason ? {} : nameField(event.name)) };
    const fields = kept || Object.keys(said).length ? JSON.stringify(said) : null, cut = kept?.cut.length ? JSON.stringify(kept.cut) : null;
    this.db.prepare(`INSERT INTO routine_events (id, routine_id, start_key, event_key, what, happened_at, due_at, saved_at, seen_at, fields, cut, outcome, settled_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seen_at = excluded.seen_at WHERE seen_at < excluded.seen_at - ${DAY_MS}`)
      .run(eventId(watch, event.key), watch.routineId, watch.key, event.key, `${watch.start.app}: ${watch.start.start}`, event.at, event.dueAt ?? null, now, now,
        fields, cut, outcome, waits ? null : now, reason);
    if (waits && event.dueAt !== undefined && event.at > now) {
      this.db.prepare(`UPDATE routine_events SET outcome = 'waiting', settled_at = NULL, fields = ?, cut = ?, due_at = ?
        WHERE id = ? AND outcome IN ('waiting', 'stopped', 'gone', 'unreadable')`).run(fields, cut, event.dueAt, eventId(watch, event.key));
    }
  }

  failed(watch: Watch, failure: WatchTrouble, now: number, nextLookAt: number): WatchRow | undefined {
    this.db.prepare(`UPDATE routine_watches SET failing_since = COALESCE(failing_since, ?), failures = failures + 1, failure = ?, next_look_at = ?
      WHERE routine_id = ? AND start_key = ?`).run(now, failure, nextLookAt, watch.routineId, watch.key);
    return this.watch(watch);
  }
  markTold(watch: Pick<Watch, "routineId" | "key">, why: WatchTrouble): void {
    this.db.prepare("UPDATE routine_watches SET told = ? WHERE routine_id = ? AND start_key = ?").run(JSON.stringify([why]), watch.routineId, watch.key);
  }
  lookSoon(watch: Pick<Watch, "routineId" | "key">, at: number): void {
    this.db.prepare("UPDATE routine_watches SET next_look_at = ? WHERE routine_id = ? AND start_key = ?").run(at, watch.routineId, watch.key);
  }

  /** It is watched no more, and what still waited starts nothing. */
  end(watch: Pick<Watch, "routineId" | "key">, now: number): void {
    this.together(() => {
      this.settleWaiting(watch, "stopped", now);
      this.db.prepare("DELETE FROM routine_watches WHERE routine_id = ? AND start_key = ?").run(watch.routineId, watch.key);
    });
  }
  private settleWaiting(watch: Pick<Watch, "routineId" | "key">, outcome: RoutineEventOutcome, now: number): void {
    this.db.prepare(`UPDATE routine_events SET outcome = ?, settled_at = ?, fields = CASE WHEN ${KEPT_NAME} IS NOT NULL THEN json_object('${NAME}', ${KEPT_NAME}) END WHERE routine_id = ? AND start_key = ? AND outcome = 'waiting'`).run(outcome, now, watch.routineId, watch.key);
  }

  /** Oldest first. One about something ahead waits for its time. */
  waiting(routineId: string, now: number): WaitingEvent[] {
    return (this.db.prepare(`SELECT * FROM routine_events WHERE routine_id = ? AND outcome = 'waiting' AND (due_at IS NULL OR due_at <= ?)
      ORDER BY COALESCE(due_at, happened_at), saved_at, id`).all(routineId, now) as Row[]).map((row) => {
      const said = saidIn(row);
      return defined({
        id: row.id as string, routineId: row.routine_id as string, startKey: row.start_key as string, key: row.event_key as string,
        at: row.happened_at as number, dueAt: row.due_at as number, ...(said ?? { fields: {}, cut: [], unreadable: true as const }),
      });
    });
  }
  /** What it said is kept in full only for the run it started. Of any other
   * only its name and `shown` are kept: what the person needs to see which one
   * it was, and why it started nothing. */
  settle(id: string, outcome: Exclude<RoutineEventOutcome, "waiting">, now: number, more: { runId?: string; reason?: string; shown?: EventFields } = {}): void {
    this.db.prepare(`UPDATE routine_events SET outcome = ?1, settled_at = ?2, run_id = ?3, reason = ?4,
      fields = CASE WHEN ?1 = 'started' THEN fields WHEN ${KEPT_NAME} IS NULL THEN ?5 ELSE json_set(COALESCE(?5, '{}'), '$."${NAME}"', ${KEPT_NAME}) END
      WHERE id = ?6 AND outcome = 'waiting'`)
      .run(outcome, now, more.runId ?? null, more.reason ?? null, more.shown ? JSON.stringify(clipped(more.shown).fields) : null, id);
  }
  /** Every event that waits, of all routines, whatever its time. */
  unsettled(): string[] {
    return (this.db.prepare("SELECT id FROM routine_events WHERE outcome = 'waiting'").all() as Row[]).map((row) => row.id as string);
  }
  /** How many events started this routine since then. */
  startedSince(routineId: string, since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM routine_events WHERE routine_id = ? AND outcome = 'started' AND settled_at > ?").get(routineId, since) as { n: number }).n;
  }

  /** What an event said, for the run it started. */
  event(id: string): { what: string; at: number; fields: EventFields; cut: string[] } | null {
    const row = this.db.prepare("SELECT what, happened_at, fields, cut FROM routine_events WHERE id = ?").get(id) as Row | undefined;
    const said = row?.fields ? saidIn(row) : null;
    return said && { what: row!.what as string, at: row!.happened_at as number, ...said };
  }
  /** Why these events are too old now for the run that waited, or null. */
  tooLate(ids: readonly string[], now: number): string | null {
    for (const id of ids) {
      const row = this.db.prepare("SELECT happened_at, due_at FROM routine_events WHERE id = ?").get(id) as Row | undefined;
      if (!row || !isLate({ at: row.happened_at as number, dueAt: (row.due_at as number | null) ?? undefined }, now)) continue;
      return row.due_at === null ? TOO_OLD : "What this run was for had begun by the time it could start";
    }
    return null;
  }
  /** When a look last found more than it could read, so that some may be missing. */
  missedAt(routineId: string): number | undefined {
    return (this.db.prepare("SELECT MAX(missed_at) AS at FROM routine_watches WHERE routine_id = ?").get(routineId) as { at: number | null }).at ?? undefined;
  }

  /** The latest events of a routine, by name, without what else they said. What was there
   * already when it went on is not one of them, only what came in late from
   * before that. */
  list(routineId: string, most: number): RoutineEventRow[] {
    return (this.db.prepare(`SELECT id, happened_at, saved_at, outcome, reason, run_id, ${KEPT_NAME} AS name FROM routine_events
      WHERE routine_id = ? AND (outcome <> 'before' OR reason IS NOT NULL) ORDER BY saved_at DESC, happened_at DESC, id LIMIT ?`).all(routineId, most) as Row[]).map((row) => defined({
      id: row.id as string, at: row.happened_at as number, savedAt: row.saved_at as number, outcome: row.outcome as RoutineEventOutcome,
      name: row.name as string, reason: row.reason as string, runId: row.run_id as string,
    }));
  }

  clean(now: number): void {
    this.together(() => {
      this.db.prepare("UPDATE routine_events SET fields = NULL WHERE fields IS NOT NULL AND outcome <> 'waiting' AND settled_at < ?").run(now - FIELDS_KEPT_MS);
      this.db.prepare("DELETE FROM routine_events WHERE outcome <> 'waiting' AND seen_at < ?").run(now - SEEN_KEPT_MS);
    });
  }
  /** The routine is deleted. */
  forget(routineId: string): void {
    this.db.prepare("DELETE FROM routine_events WHERE routine_id = ?").run(routineId);
  }
  /** Events of a routine that is not there any more, which could not be
   * deleted when it was. */
  forgetOthers(routineIds: readonly string[]): void {
    this.db.prepare("DELETE FROM routine_events WHERE routine_id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(routineIds));
  }
}

/** The one entrance to it. Null while hattera.db is not open: then no routine
 * can wait for an app, the ones that do say so, and all else goes on. */
export function routineEventStore(): RoutineEventStore | null {
  const db = currentStore()?.hdb.db;
  return db ? new RoutineEventStore(db) : null;
}

/** Too old to start something: the day has moved on. For what is ahead, once
 * it has begun. */
export const isLate = (event: Pick<WaitingEvent, "at" | "dueAt">, now: number): boolean =>
  event.dueAt === undefined ? now - event.at > EVENT_MAX_AGE_MS : now >= event.at;
