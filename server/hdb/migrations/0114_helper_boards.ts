// Helpers a bot asked during its turn (server/helpers/): one row per board and
// one per task. A task asked again replaces its answer in its own row. `told`:
// its asker has read how it ended, so the next wait says only what is new.
import type { HdbMigration } from "../migrate.ts";

export const migration0114HelperBoards: HdbMigration = {
  number: 114,
  name: "0114_helper_boards",
  additive: true,
  sql: `
    CREATE TABLE helper_boards (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX helper_boards_thread ON helper_boards (thread_id, created_at);
    CREATE TABLE helper_tasks (
      board_id TEXT NOT NULL REFERENCES helper_boards (id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      ask_json TEXT NOT NULL,
      state TEXT NOT NULL,
      result_json TEXT NOT NULL,
      told INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (board_id, name)
    );
  `,
};
