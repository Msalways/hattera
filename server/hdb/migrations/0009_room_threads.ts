// 1b-01: what a room thread is for (phase-1b-slices D1). One row per thread
// that has a kind other than an open `overview`, a card, or a close: the
// thread itself stays a GroupTask in groups.json with its messages in
// messages.db, and this table never stores a title or a message. A thread
// with no row is an open `overview`; nothing is backfilled.
//
// `card_json` holds { brief, done_check, open_questions } within the limits
// of shared/routing.ts TASK_CARD_LIMITS; a `task` thread must have one with a
// brief and a done check, an `overview` never has one. `slice_id` is filled
// by build step 11 and has no foreign key until then.
import type { HdbMigration } from "../migrate.ts";

export const migration0009RoomThreads: HdbMigration = {
  number: 9,
  name: "0009_room_threads",
  sql: `
    CREATE TABLE room_threads (
      thread_id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('overview', 'task', 'decision', 'question')),
      status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
      card_json TEXT CHECK (card_json IS NULL OR (json_valid(card_json) AND json_type(card_json) = 'object')),
      card_version INTEGER NOT NULL DEFAULT 0,
      slice_id TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      closed_by TEXT,
      close_note TEXT,
      CHECK (kind != 'task' OR card_json IS NOT NULL),
      CHECK (kind != 'overview' OR card_json IS NULL),
      CHECK ((status = 'closed') = (closed_at IS NOT NULL))
    ) STRICT;
    CREATE INDEX room_threads_group ON room_threads(group_id, status);
  `,
};
