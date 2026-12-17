// P2-10: durable timers. A `waiting(quota)` run resumed from an in-process
// timer, so a restart turned it `interrupted`; the lead's switch back to its
// own model waited for the next lead turn. One table holds every timer the
// spine needs (plan section 3, timers): run resumes and the lead's
// switch-back now; lease expiry (P2-18), capacity rechecks (P2-12), outbox
// retries (P2-11) and backups (P2-15) later.
//
// A timer is `pending` until it fires (`fired`, claimed by an UPDATE that
// only a pending row passes, so it fires once even with two schedulers) or is
// cancelled. At most one pending timer per kind and ref: scheduling again
// moves it. `ref` is opaque (a run id for run_resume); it has no foreign key
// because a kind decides what it names. `payload_json` holds what the
// handler needs beyond the ref, such as where a resumed run's work started.
//
// A delegated run also records who asked for it (the lead bot and the thread
// it asked from), so a run that resumes after a restart can hand its turn
// back through that conversation without the process memory that held it.
// Plain columns, not references: bots and threads live outside hattera.db.
import type { HdbMigration } from "../migrate.ts";

export const migration0061Timers: HdbMigration = {
  number: 61,
  name: "0061_timers",
  sql: `
    CREATE TABLE timers (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('run_resume', 'lead_switch_back', 'lease_expiry', 'capacity_recheck', 'outbox_retry', 'backup')),
      ref TEXT NOT NULL CHECK (length(ref) > 0),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled')),
      fired_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at INTEGER NOT NULL,
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      CHECK ((state = 'fired') = (fired_at IS NOT NULL))
    ) STRICT;
    CREATE INDEX timers_due ON timers(due_at, id) WHERE state = 'pending';
    CREATE UNIQUE INDEX timers_one_pending ON timers(kind, ref) WHERE state = 'pending';
    CREATE INDEX timers_ref ON timers(ref, kind);
    ALTER TABLE runs ADD COLUMN requester_bot_id TEXT;
    ALTER TABLE runs ADD COLUMN requester_thread_id TEXT CHECK (requester_thread_id IS NULL OR requester_bot_id IS NOT NULL);
  `,
};
