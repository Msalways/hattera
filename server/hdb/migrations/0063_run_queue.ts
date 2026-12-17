// P2-12: the durable capacity queue. A delegated run that finds no free slot
// waits here on its target, a role (any bound bot that frees a slot) or a
// named bot, instead of on one chosen bot in process memory; a lead's ask in
// a room task thread waits in the same line for its bot. The queue drains in
// `seq` order, first in, first out per target, and survives a restart.
//
// One row per waiting entry; the row goes when the entry starts or ends, so
// this is state, not a ledger. `ref` is the run id for a run (also kept in
// `run_id`, which references runs and is indexed, SP-5) or the room handoff
// node id for an ask (room handoffs live outside hattera.db). `payload_json`
// keeps what starting a run needs after a restart: its title, brief and the
// lead's turn facts.
import type { HdbMigration } from "../migrate.ts";

export const migration0063RunQueue: HdbMigration = {
  number: 63,
  name: "0063_run_queue",
  sql: `
    CREATE TABLE run_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_kind TEXT NOT NULL CHECK (entry_kind IN ('run', 'room_ask')),
      ref TEXT NOT NULL CHECK (length(ref) > 0),
      run_id TEXT REFERENCES runs(id),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('role', 'bot')),
      target_id TEXT NOT NULL CHECK (length(target_id) > 0),
      enqueued_at INTEGER NOT NULL,
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      UNIQUE (entry_kind, ref),
      CHECK ((entry_kind = 'run') = (run_id IS NOT NULL AND run_id = ref)),
      CHECK (entry_kind = 'run' OR target_kind = 'bot')
    ) STRICT;
    CREATE INDEX run_queue_target ON run_queue(target_kind, target_id, seq);
    CREATE INDEX run_queue_run ON run_queue(run_id);
  `,
};
