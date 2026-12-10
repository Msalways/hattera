// P1-21: the owner's model override for one bot in one group thread (plan
// 1d). One row per thread and bot; clearing the override deletes the row.
// The table holds only the current choice: every set and clear is also one
// `person` ModelChange of scope `thread` (scope id `botId/threadId`), which
// is the history. A room turn reads the row once, when it starts, and
// freezes what it read into its run, so a change applies from the next run.
import type { HdbMigration } from "../migrate.ts";

export const migration0007RoomOverrides: HdbMigration = {
  number: 7,
  name: "0007_room_overrides",
  sql: `
    CREATE TABLE room_thread_overrides (
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      selection_json TEXT NOT NULL CHECK (json_valid(selection_json) AND json_type(selection_json) = 'object'),
      set_by TEXT NOT NULL,
      set_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, bot_id)
    ) STRICT;
  `,
};
