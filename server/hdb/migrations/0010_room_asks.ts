// 1b-04: the lead's asks in room task threads (phase-1b-slices D2). When the
// lead calls coordinate_bots into a thread that is not an overview, each
// asked bot is routed when the lead asks, and one row per bot keeps the
// selection that ask froze (invariant 2), keyed by the bot's room handoff
// node. `ask_id` is the one coordinate_bots call the row belongs to: a
// discussion round (1b-05) is one ask, however many bots it named.
//
// `room_ask_runs` says which asks reached a run: one row when the asked
// bot's room turn started, written in the same transaction as that run.
// Both tables are append-only: an ask is never edited, and a re-ask is a
// new row.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0010RoomAsks: HdbMigration = {
  number: 10,
  name: "0010_room_asks",
  sql: `
    CREATE TABLE room_asks (
      node_id TEXT PRIMARY KEY,
      ask_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      asked_by TEXT NOT NULL,
      selection_json TEXT NOT NULL CHECK (json_valid(selection_json) AND json_type(selection_json) = 'object'),
      selection_source TEXT NOT NULL CHECK (selection_source IN ('lead', 'router_top')),
      route_decision_id TEXT REFERENCES route_decisions(id),
      reason TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX room_asks_thread ON room_asks(thread_id, created_at);
    CREATE INDEX room_asks_ask ON room_asks(ask_id);
    ${appendOnlySql("room_asks")}
    CREATE TABLE room_ask_runs (
      node_id TEXT PRIMARY KEY REFERENCES room_asks(node_id),
      run_id TEXT NOT NULL REFERENCES runs(id),
      started_at INTEGER NOT NULL
    ) STRICT;
    ${appendOnlySql("room_ask_runs")}
  `,
};
