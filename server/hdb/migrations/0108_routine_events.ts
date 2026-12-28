// What routines that start from an app have seen there, and what became of it
// (server/routine-events/store.ts).
//
// An event is written before anything can start from it. Its id is made of
// the routine, the start and the app's own name for the event, so the same
// event is one row however often it is told, and after a restored backup too.
//
// Not append-only: an event waits before it starts something, and old ones
// are deleted. `outcome`, `state` and `failure` have no CHECK, since SQLite can only
// change one by building the table again.
//
// `told`: which troubles the person was told of since it last went well, by
// name. `not_before`: until then the app itself wants no question. `left_at`:
// since when an app never confirmed that something is off there.
// Nothing here writes these two yet: they are for the part that watches the
// first app, and are here since a table is easier to make than to change.
//
// timers: the new kind `old_records`, the daily clearing of records that are
// too old to keep; the ref says which (server/old-records.ts). The table is
// built again for its CHECK, with its rows and indexes, as in 0082 and 0086.
import type { HdbMigration } from "../migrate.ts";

export const migration0108RoutineEvents: HdbMigration = {
  number: 108,
  name: "0108_routine_events",
  sql: `
    CREATE TABLE routine_watches (
      routine_id TEXT NOT NULL,
      start_key TEXT NOT NULL,
      since INTEGER NOT NULL,
      counts_from INTEGER NOT NULL,
      state TEXT NOT NULL,
      start TEXT NOT NULL,
      bookmark TEXT,
      looked_at INTEGER,
      next_look_at INTEGER,
      failing_since INTEGER,
      failures INTEGER NOT NULL DEFAULT 0,
      failure TEXT,
      told TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(told)),
      missed_at INTEGER,
      not_before INTEGER,
      left_at INTEGER,
      PRIMARY KEY (routine_id, start_key)
    ) STRICT;
    CREATE TABLE routine_events (
      id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL,
      start_key TEXT NOT NULL,
      event_key TEXT NOT NULL,
      what TEXT NOT NULL,
      happened_at INTEGER NOT NULL,
      due_at INTEGER,
      saved_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      fields TEXT,
      cut TEXT,
      outcome TEXT NOT NULL,
      reason TEXT,
      run_id TEXT,
      settled_at INTEGER
    ) STRICT;
    CREATE INDEX routine_events_by_routine ON routine_events(routine_id, outcome, happened_at);
    CREATE INDEX routine_events_by_start ON routine_events(routine_id, start_key, saved_at);
    CREATE INDEX routine_events_seen ON routine_events(seen_at);

    CREATE TABLE timers_next (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('run_resume', 'lead_switch_back', 'lease_expiry', 'capacity_recheck', 'outbox_retry', 'backup', 'workspace_janitor', 'evidence_prune', 'review_recheck', 'review_wait_deadline', 'old_records')),
      ref TEXT NOT NULL CHECK (length(ref) > 0),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled')),
      fired_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at INTEGER NOT NULL,
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      CHECK ((state = 'fired') = (fired_at IS NOT NULL))
    ) STRICT;
    INSERT INTO timers_next (id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json)
      SELECT id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json FROM timers;
    DROP TABLE timers;
    ALTER TABLE timers_next RENAME TO timers;
    CREATE INDEX timers_due ON timers(due_at, id) WHERE state = 'pending';
    CREATE UNIQUE INDEX timers_one_pending ON timers(kind, ref) WHERE state = 'pending';
    CREATE INDEX timers_ref ON timers(ref, kind);
  `,
};
