// 1b-05: the discussion budget in room task, decision and question threads
// (phase-1b-slices D7, Q99). One row per discussion: a lead's ask into such a
// thread opens one when none is open, each ask that reached a run spends a
// round, and `close_discussion` ends it as `decided` (the lead's decision,
// posted as its message and kept here) or moves it to `waiting_owner` (the
// lead asked the owner). The owner's grant raises `budget`.
//
// A thread holds at most one discussion that is `open` or `waiting_owner`
// (the partial unique index). `rounds_used` is the count as of the row's
// last change; the live count is read from room_asks (roundsRun). Build
// step 5 imports the `decided` rows as decision records (open point 10).
// `thread_id` is a room thread in groups.json, with no foreign key.
import type { HdbMigration } from "../migrate.ts";

export const migration0011RoomDiscussions: HdbMigration = {
  number: 11,
  name: "0011_room_discussions",
  sql: `
    CREATE TABLE room_discussions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      budget INTEGER NOT NULL CHECK (budget > 0),
      rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used >= 0),
      status TEXT NOT NULL CHECK (status IN ('open', 'waiting_owner', 'decided')),
      outcome_text TEXT,
      outcome_by TEXT,
      outcome_at INTEGER,
      outcome_message_id TEXT,
      CHECK (status != 'decided' OR (outcome_text IS NOT NULL AND outcome_by IS NOT NULL AND outcome_at IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX room_discussions_one_live ON room_discussions(thread_id) WHERE status IN ('open', 'waiting_owner');
    CREATE INDEX room_discussions_thread ON room_discussions(thread_id, opened_at);
  `,
};
