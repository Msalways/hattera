// The calls bots make to connected apps (server/connections/call-log.ts): one
// row per call that does something or reads content. It holds who called what
// and how it ended, never what was sent or answered, nor an address or a key.
//
// A row is written before the call goes out, with no outcome, and completed
// when it ends. One still without an outcome at the next start was cut off.
//
// Not append-only, for that reason and because old rows are deleted. So a
// restored backup holds the calls up to the backup only (hdb/restore.ts
// carries forward append-only tables).
//
// `outcome` has no CHECK: the permission step adds refusals to it, and SQLite
// can only change a CHECK by building the table again.
import type { HdbMigration } from "../migrate.ts";

export const migration0106ConnectionCalls: HdbMigration = {
  number: 106,
  name: "0106_connection_calls",
  sql: `
    CREATE TABLE connection_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      connection TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('tool', 'resource', 'prompt', 'other')),
      name TEXT NOT NULL,
      sent_bytes INTEGER NOT NULL CHECK (sent_bytes >= 0),
      outcome TEXT,
      duration_ms INTEGER,
      received_bytes INTEGER
    ) STRICT;
    CREATE INDEX connection_calls_at ON connection_calls(at);
  `,
};
