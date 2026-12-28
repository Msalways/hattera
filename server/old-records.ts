// Clears records that are too old to keep, once a day: one kind of durable
// timer for all of them, and its ref says which records. A part that has
// something to clear adds a line to OLD_RECORDS and needs no timer of its own.
//
// It needs the open store and nothing of routing, so it runs wherever
// hattera.db is open.
import type { DatabaseSync } from "node:sqlite";

import { RoutineEventStore } from "./routine-events/store.ts";
import type { TimerService } from "./routing/timers.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Its own fired timers, one a day, as long as the store keeps its own. */
const HISTORY_KEPT_MS = 90 * DAY_MS;
export type OldRecords = Record<string, (db: DatabaseSync, now: number) => void>;
export const OLD_RECORDS: OldRecords = {
  routine_events: (db, now) => new RoutineEventStore(db).clean(now),
};

/** Call it once where the store starts, before its timers do. The first
 * clearing is due at once, each next one a day after the last, so a long
 * sleep costs one clearing and not one for each day. */
export function clearOldRecordsDaily(store: { db: DatabaseSync; timers: Pick<TimerService, "handle" | "schedule" | "pending"> },
  records: OldRecords = OLD_RECORDS, now: () => number = Date.now): void {
  const { db, timers } = store;
  timers.handle("old_records", (timer) => {
    if (!Object.hasOwn(records, timer.ref)) throw new Error(`nothing here clears old ${timer.ref}`);
    // Also after one that failed: the next day it is tried again.
    try {
      records[timer.ref]!(db, now());
      db.prepare("DELETE FROM timers WHERE kind = 'old_records' AND state = 'fired' AND fired_at < ?").run(now() - HISTORY_KEPT_MS);
    }
    finally { timers.schedule("old_records", timer.ref, now() + DAY_MS); }
  });
  for (const ref of Object.keys(records)) {
    if (!timers.pending({ kind: "old_records", ref }).length) timers.schedule("old_records", ref, now());
  }
}
