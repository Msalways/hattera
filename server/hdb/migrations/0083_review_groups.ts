// Review groups for split work (assurance-routing plan, slice 3b, section
// 5.4 "Split work", C3; server/routing/review-chain.ts holds the rules).
//
// review_groups: a label the lead chose at delegate time for slices whose
// reviews it defers to one review of their integration, per lead and the
// conversation it delegated from (the label is the lead's; two leads, or
// two conversations, never share a group).
//
// runs gain:
// - `review_group_id`: the group the lead put the run in (a redo keeps it);
// - `review_deferred_at`: when the run's own review chain was deferred to
//   its group at its end (its policy asked for review, its risk was not
//   high). While it is set and `review_state` is still `none`, the run
//   reads review state `grouped` (runs.ts): reviewed by none yet, awaiting
//   the group's request_review. A group chain's start and end write
//   `review_state` over it. `grouped` is read, not stored: SQLite cannot
//   change review_state's CHECK without a rebuild of runs (0058's SP-5
//   technique), which this one derived value does not justify.
//
// review_chains gain, for a group's chain (null on a run's own):
// - `group_id`, `workspace_id` and `head_sha`: the integration workspace
//   and the head it reviews;
// - `anchor_run_id`: the run whose root holds the chain's review and rework
//   runs (the group's slice that ended last), and whose thread its end is
//   posted in. A run's own chain is keyed by that run, so it needs none.
// review_group_runs: the runs a group chain covers; its end writes their
// review state. One pending chain per group and integration workspace at a
// time (a partial unique index): a replayed request_review finds it.
//
// Number 0083: after 0082.
import type { HdbMigration } from "../migrate.ts";

export const migration0083ReviewGroups: HdbMigration = {
  number: 83,
  name: "0083_review_groups",
  sql: `
    CREATE TABLE review_groups (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
      requester_bot_id TEXT NOT NULL,
      requester_thread_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (requester_bot_id, requester_thread_id, label)
    ) STRICT;

    ALTER TABLE runs ADD COLUMN review_group_id TEXT REFERENCES review_groups(id);
    ALTER TABLE runs ADD COLUMN review_deferred_at INTEGER CHECK (review_deferred_at IS NULL OR review_group_id IS NOT NULL);
    CREATE INDEX runs_review_group ON runs(review_group_id) WHERE review_group_id IS NOT NULL;

    ALTER TABLE review_chains ADD COLUMN group_id TEXT REFERENCES review_groups(id);
    ALTER TABLE review_chains ADD COLUMN workspace_id TEXT;
    ALTER TABLE review_chains ADD COLUMN head_sha TEXT;
    ALTER TABLE review_chains ADD COLUMN anchor_run_id TEXT
      CHECK ((group_id IS NULL) = (anchor_run_id IS NULL) AND (group_id IS NULL) = (workspace_id IS NULL) AND (group_id IS NULL) = (head_sha IS NULL));
    CREATE UNIQUE INDEX review_chains_group_pending ON review_chains(group_id, workspace_id) WHERE state = 'pending' AND group_id IS NOT NULL;
    CREATE INDEX review_chains_group ON review_chains(group_id, workspace_id, head_sha) WHERE group_id IS NOT NULL;

    CREATE TABLE review_group_runs (
      chain_id TEXT NOT NULL REFERENCES review_chains(id),
      run_id TEXT NOT NULL REFERENCES runs(id),
      PRIMARY KEY (chain_id, run_id)
    ) STRICT;
    CREATE INDEX review_group_runs_run ON review_group_runs(run_id);
  `,
};
