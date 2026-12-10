// 1b-07: a delegated run started from a room thread (phase-1b-slices 1b-07).
// One row per run the lead delegated from an open task thread: the thread
// gets the run's start line and its result card, never the transcript. A run
// a recovery moves to a new run (P1-16) is found through its root run, so it
// needs no row of its own. `thread_id` is a room thread in groups.json, with
// no foreign key: hattera.db never holds the thread itself.
import type { HdbMigration } from "../migrate.ts";

export const migration0012RoomThreadRuns: HdbMigration = {
  number: 12,
  name: "0012_room_thread_runs",
  sql: `
    CREATE TABLE room_thread_runs (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      thread_id TEXT NOT NULL,
      linked_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX room_thread_runs_thread ON room_thread_runs(thread_id, linked_at);
  `,
};
