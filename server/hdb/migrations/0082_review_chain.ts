// The review chain (assurance-routing plan, slice 3a, sections 4.2, 5.4
// and 8; server/routing/review-chain.ts holds the rules).
//
// role_definitions gain `assurance_json`: how strongly the role's work is
// checked, per task risk, {low, normal, high} of {review, rounds,
// diversity}. The table is append-only; this migration alone fills the new
// column of the versions that exist (the triggers are set again after), and
// every later version is written with it. Seeds:
// - a doing role (writer class `writer` or `none`, not the knowledge role):
//   low off with no rounds; normal reviewed when the result is lasting, one
//   round, another model preferred; high always reviewed, two rounds,
//   another model required where the pool has one;
// - a reviewing role (writer class `reader`) and the knowledge role: off at
//   every level. Reviews are not reviewed.
//
// runs gain:
// - `review_state` (`none | pending | passed | blocked | unreviewed`): where
//   the review of the run's work stands; old runs read `none`;
// - `assurance_json`: the executor role's assurance, frozen on a delegated
//   root run at creation, so an owner edit never changes a live chain;
// - `brief_json`: the delegate brief the run was given ({title, brief}),
//   kept so a review bundle and a rework brief can be built after a restart.
//
// review_chains: one per reviewed piece of work, keyed by the run whose end
// started it. review_runs: each review and rework run of a chain, with its
// round, the run it reviews or reworks, the review's verdict and how far its
// model differs from the work's. review_findings: each finding of a review,
// with its severity, its evidence, the rework's answer and its fate.
//
// outbox: the new kind `start_review`; timers: the new kind
// `review_recheck`. SQLite cannot change a CHECK, so both tables are
// rebuilt with their rows and indexes (as 0070 did for timers).
//
// Number 0082: after 0081.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const OFF = { review: "off", rounds: 0, diversity: "preferred" } as const;
const DOING = {
  low: OFF,
  normal: { review: "lasting", rounds: 1, diversity: "preferred" },
  high: { review: "always", rounds: 2, diversity: "required" },
} as const;
const CHECKED_BY_NOBODY = { low: OFF, normal: OFF, high: OFF } as const;
const KNOWLEDGE_ROLE_ID = "knowledge";

function seedAssurance(db: DatabaseSync): void {
  db.exec("DROP TRIGGER role_definitions_no_update");
  const versions = db.prepare("SELECT role_id, version, writer_class FROM role_definitions").all() as { role_id: string; version: number; writer_class: string }[];
  const update = db.prepare("UPDATE role_definitions SET assurance_json = ? WHERE role_id = ? AND version = ?");
  for (const found of versions) {
    const policy = found.writer_class === "reader" || found.role_id === KNOWLEDGE_ROLE_ID ? CHECKED_BY_NOBODY : DOING;
    update.run(JSON.stringify(policy), found.role_id, found.version);
  }
  db.exec("CREATE TRIGGER role_definitions_no_update BEFORE UPDATE ON role_definitions BEGIN SELECT RAISE(ABORT, 'role_definitions is append-only'); END;");
}

export const migration0082ReviewChain: HdbMigration = {
  number: 82,
  name: "0082_review_chain",
  sql: `
    ALTER TABLE role_definitions ADD COLUMN assurance_json TEXT CHECK (assurance_json IS NULL OR json_valid(assurance_json));

    ALTER TABLE runs ADD COLUMN review_state TEXT NOT NULL DEFAULT 'none' CHECK (review_state IN ('none', 'pending', 'passed', 'blocked', 'unreviewed'));
    ALTER TABLE runs ADD COLUMN assurance_json TEXT CHECK (assurance_json IS NULL OR json_valid(assurance_json));
    ALTER TABLE runs ADD COLUMN brief_json TEXT CHECK (brief_json IS NULL OR json_valid(brief_json));

    CREATE TABLE review_chains (
      id TEXT PRIMARY KEY,
      root_run_id TEXT NOT NULL,
      risk TEXT NOT NULL CHECK (risk IN ('low', 'normal', 'high')),
      rounds INTEGER NOT NULL CHECK (rounds >= 0),
      diversity TEXT NOT NULL CHECK (diversity IN ('preferred', 'required')),
      lasting INTEGER NOT NULL CHECK (lasting IN (0, 1)),
      state TEXT NOT NULL CHECK (state IN ('pending', 'passed', 'blocked', 'unreviewed')),
      round INTEGER NOT NULL CHECK (round >= 1),
      work_run_id TEXT NOT NULL,
      wake_each INTEGER NOT NULL DEFAULT 0 CHECK (wake_each IN (0, 1)),
      waiting TEXT,
      end_reason TEXT,
      accepted_reason TEXT,
      accepted_by TEXT,
      accepted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER,
      CHECK ((state = 'pending') = (ended_at IS NULL))
    ) STRICT;
    CREATE INDEX review_chains_root ON review_chains(root_run_id);
    CREATE INDEX review_chains_pending ON review_chains(created_at) WHERE state = 'pending';

    CREATE TABLE review_runs (
      run_id TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL REFERENCES review_chains(id),
      step TEXT NOT NULL CHECK (step IN ('review', 'rework')),
      round INTEGER NOT NULL CHECK (round >= 1),
      reviewed_run_id TEXT NOT NULL,
      verdict TEXT CHECK (verdict IN ('approve', 'changes')),
      diversity_json TEXT CHECK (diversity_json IS NULL OR json_valid(diversity_json)),
      created_at INTEGER NOT NULL,
      CHECK (step = 'review' OR verdict IS NULL)
    ) STRICT;
    CREATE INDEX review_runs_chain ON review_runs(chain_id, round, step);

    CREATE TABLE review_findings (
      id TEXT PRIMARY KEY,
      chain_id TEXT NOT NULL REFERENCES review_chains(id),
      review_run_id TEXT NOT NULL,
      reviewed_run_id TEXT NOT NULL,
      round INTEGER NOT NULL CHECK (round >= 1),
      severity TEXT NOT NULL CHECK (severity IN ('blocking', 'minor')),
      text TEXT NOT NULL CHECK (length(text) > 0),
      evidence TEXT NOT NULL,
      repeats TEXT,
      fate TEXT NOT NULL DEFAULT 'open' CHECK (fate IN ('open', 'fixed', 'disputed', 'accepted-open')),
      fate_reason TEXT,
      response TEXT CHECK (response IN ('fixed', 'disputed')),
      response_evidence TEXT,
      response_run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK ((response IS NULL) = (response_run_id IS NULL))
    ) STRICT;
    CREATE INDEX review_findings_chain ON review_findings(chain_id, round);

    CREATE TABLE outbox_next (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE CHECK (length(key) > 0),
      kind TEXT NOT NULL CHECK (kind IN ('wake_requester', 'notify_owner', 'post_thread', 'start_review')),
      target TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
    ) STRICT;
    INSERT INTO outbox_next (id, key, kind, target, payload_json, created_at, delivered_at, attempts)
      SELECT id, key, kind, target, payload_json, created_at, delivered_at, attempts FROM outbox;
    DROP TABLE outbox;
    ALTER TABLE outbox_next RENAME TO outbox;
    CREATE INDEX outbox_undelivered ON outbox(created_at, id) WHERE delivered_at IS NULL;

    CREATE TABLE timers_next (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('run_resume', 'lead_switch_back', 'lease_expiry', 'capacity_recheck', 'outbox_retry', 'backup', 'workspace_janitor', 'evidence_prune', 'review_recheck')),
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
  data: seedAssurance,
};
