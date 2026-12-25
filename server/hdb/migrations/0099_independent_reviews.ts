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
// runs gain an index by the account and model asked for: what a listed name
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
    CREATE INDEX runs_requested_model ON runs(json_extract(requested_json, '$.instanceId'), json_extract(requested_json, '$.model'));
  `,
};
