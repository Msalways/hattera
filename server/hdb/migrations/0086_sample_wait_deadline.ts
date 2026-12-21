// A sampled review waits for the owner a bounded time (reviewer lookup
// plan, section 4.5; owner decision R5; server/routing/review-chain.ts
// holds the rules).
//
// review_chains gain:
// - `owner_wait_since`: when the chain's current wait that only the owner
//   can end (review-chain.ts OWNER_WAITS: no usable reviewer, no model in
//   the pool) began. Set on entering such a wait, kept while the wait goes
//   on (also when its reason moves between two such reasons), cleared with
//   the wait or when it becomes one that ends on its own. Recorded on every
//   chain; only a sampled chain has a deadline from it. Stored, so a restart
//   neither restarts nor loses the wait's clock;
// - `skipped_for`: the owner-only wait a sampled chain ended unreviewed for
//   when it reached its deadline (a skipped sample; the routing report
//   counts them). Null on every other chain.
//
// timers: the new kind `review_wait_deadline`, the sampled chain's deadline
// (keyed by the chain). SQLite cannot change a CHECK, so the table is
// rebuilt with its rows and indexes, as 0082 did.
//
// Number 0086: after 0084 (review_chains.sampled) and 0085
// (review_chains.waiting_reason), which it depends on.
import type { HdbMigration } from "../migrate.ts";

export const migration0086SampleWaitDeadline: HdbMigration = {
  number: 86,
  name: "0086_sample_wait_deadline",
  sql: `
    ALTER TABLE review_chains ADD COLUMN owner_wait_since INTEGER
      CHECK (owner_wait_since IS NULL OR waiting IS NOT NULL);
    ALTER TABLE review_chains ADD COLUMN skipped_for TEXT
      CHECK (skipped_for IS NULL OR (sampled = 1 AND state = 'unreviewed'));

    CREATE TABLE timers_next (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('run_resume', 'lead_switch_back', 'lease_expiry', 'capacity_recheck', 'outbox_retry', 'backup', 'workspace_janitor', 'evidence_prune', 'review_recheck', 'review_wait_deadline')),
      ref TEXT NOT NULL CHECK (length(ref) > 0),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled')),
      fired_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at INTEGER NOT NULL,
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      CHECK ((state = 'fired') = (fired_at IS NOT NULL))
    ) STRICT;
    INSERT INTO timers_next (id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json)
      SELECT id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json FROM timers;
    DROP TABLE timers;
    ALTER TABLE timers_next RENAME TO timers;
    CREATE INDEX timers_due ON timers(due_at, id) WHERE state = 'pending';
    CREATE UNIQUE INDEX timers_one_pending ON timers(kind, ref) WHERE state = 'pending';
    CREATE INDEX timers_ref ON timers(ref, kind);
  `,
};
