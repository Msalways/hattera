// Nobody reviews their own work (owner decision A13, rule 3; the rules are in
// server/routing/independence.ts and review-chain.ts).
//
// review_runs gain, for a review run, written when it ends:
// - `reviewer_bot_id`: the bot that did the review;
// - `reviewer_model`: the model its engine reported, exactly as given; null
//   when the engine reported none (never a copy of what was asked for);
// - `independence`: `independent`, `same` (the work's own bot or model) or
//   `unconfirmed` (not known to be another model). Only an independent
//   review's verdict is taken; the others keep a null verdict. Null on a rework, on a review still going,
//   and on every row from before this, which was never judged.
//
// review_chains gain:
// - `unreviewed_for`: why nothing independent could review the work the chain
//   ended unreviewed for (`no_reviewer`, `no_model`, `no_independent_model`:
//   review-chain.ts OWNER_WAITS). Null when it ended for any other cause. No
//   CHECK list of the reasons: SQLite cannot change one without a rebuild;
// - `unavailable_since`: when the chain's wait for a model that comes back on
//   its own began, so that wait has an end.
//
// - `accepted_run_id`: the run whose work an acceptance was given for. It
//   covers that work and what it was made from, never a later rework. Null on
//   acceptances from before this, which cover the chain as they did.
//
// review_answers gain `head_sha`: the commit an acceptance of a whole run was
// given for.
//
// runs gain where and when their work was merged (`merged_into`,
// `merged_at`): a work copy is used again after a merge, so its state says it
// of no run. Work merged before this is marked, with no `merged_into`, so
// that nobody is asked about it: by the state of its work copy, or by the
// round of checks its merge kept.
//
// runs gain an index by their work copy, and one by the account and model asked for: what a listed name
// last ran as is read from them for every pool entry at a review's start.
//
// Number 0099: after 0082 and 0085; 0098 belongs to another change.
import type { HdbMigration } from "../migrate.ts";

export const migration0099IndependentReviews: HdbMigration = {
  number: 99,
  name: "0099_independent_reviews",
  sql: `
    ALTER TABLE review_runs ADD COLUMN reviewer_bot_id TEXT;
    ALTER TABLE review_runs ADD COLUMN reviewer_model TEXT;
    ALTER TABLE review_runs ADD COLUMN independence TEXT
      CHECK (independence IS NULL OR (step = 'review' AND independence IN ('independent', 'same', 'unconfirmed')));
    ALTER TABLE review_chains ADD COLUMN unreviewed_for TEXT
      CHECK (unreviewed_for IS NULL OR state = 'unreviewed');
    ALTER TABLE review_chains ADD COLUMN unavailable_since INTEGER;
    ALTER TABLE review_chains ADD COLUMN accepted_run_id TEXT;
    ALTER TABLE review_answers ADD COLUMN head_sha TEXT;
    ALTER TABLE runs ADD COLUMN merged_at INTEGER;
    ALTER TABLE runs ADD COLUMN merged_into TEXT CHECK (merged_into IS NULL OR merged_at IS NOT NULL);
    UPDATE runs SET merged_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE status = 'succeeded' AND (
      workspace_id IN (SELECT id FROM workspaces WHERE purpose = 'slice' AND state IN ('merged', 'removed', 'archived'))
      OR id IN (SELECT c.run_id FROM check_rounds c JOIN workspaces w ON w.id = c.workspace_id WHERE w.purpose = 'integration' AND c.workspace_id IS NOT runs.workspace_id));
    CREATE INDEX runs_workspace ON runs(workspace_id) WHERE workspace_id IS NOT NULL;
    CREATE INDEX runs_merged_into ON runs(merged_into) WHERE merged_into IS NOT NULL;
    CREATE INDEX runs_requested_model ON runs(json_extract(requested_json, '$.instanceId'), json_extract(requested_json, '$.model'));
  `,
};
