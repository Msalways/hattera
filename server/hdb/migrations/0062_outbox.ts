// P2-11: the outbox, and what crash recovery reads of a cut turn.
//
// An outbox row announces a state change: written in the same transaction
// as the change, delivered after commit, at most once per key (the key is
// unique, and delivery claims the row before it acts), and tried again
// through an `outbox_retry` timer (P2-10) when delivery fails. Kinds:
// `wake_requester` (a delegated run ended or was interrupted: its lead is
// woken with the result), `notify_owner` and `post_thread`. `target` names
// who receives it (a bot id for a wake); the payload is the kind's.
//
// A cut turn is rerun once after a restart only when it made no tool call
// (Q63). The count is best effort: a tool call whose count could not be
// written marks its segment `tool_calls_unsure`, and such a segment is
// never taken for one without calls.
//
// `runs_requester` serves list_runs: the runs a lead asked for.
import type { HdbMigration } from "../migrate.ts";

export const migration0062Outbox: HdbMigration = {
  number: 62,
  name: "0062_outbox",
  sql: `
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE CHECK (length(key) > 0),
      kind TEXT NOT NULL CHECK (kind IN ('wake_requester', 'notify_owner', 'post_thread')),
      target TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
    ) STRICT;
    CREATE INDEX outbox_undelivered ON outbox(created_at, id) WHERE delivered_at IS NULL;
    CREATE INDEX runs_requester ON runs(requester_bot_id);
    ALTER TABLE run_segments ADD COLUMN tool_calls_unsure INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls_unsure IN (0, 1));
  `,
};
