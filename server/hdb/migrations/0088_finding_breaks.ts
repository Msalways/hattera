// A review finding says which line of the brief it breaks, and Hattera
// checks the quote (assurance fix A1; server/routing/brief-quote.ts and
// review-chain.ts hold the rules).
//
// review_findings gain:
// - `breaks`: the reviewer's quote of the brief line the finding says the
//   work violates. Null when the reviewer said `none`, and on every row from
//   before this migration;
// - `breaks_verified`: 1 when Hattera found the quote in the brief (its
//   goal, scope or done check; a review group's member briefs). Such a
//   finding is stored blocking, and only the owner can accept a review it
//   holds open (decision L6). 0 otherwise, and on old rows;
// - `reviewer_severity`: the severity the reviewer gave, kept apart from
//   `severity`, the one Hattera stored. Null on old rows, which read as
//   their `severity`.
//
// review_runs gain:
// - `outcome`: what the review decided, which since A1 follows the stored
//   findings, not the reviewer's verdict word (`verdict`, kept as given):
//   `passed`, `rework` or `blocked`. Null on old rows and on reworks;
// - `quote_refusals`: how many of the review run's submissions were sent
//   back because a `breaks` quote was not found in the brief. After
//   QUOTE_REFUSALS_MAX the next is taken with the quote marked unverified,
//   so a review never ends unreviewed over a quote;
// - `refused_result_json`: the last submission sent back that way. If the
//   run ends with no later one taken, the chain takes this one, its quotes
//   unverified, rather than end the review unreviewed.
//
// review_answers (new): each answer to a finding, as its own row, never
// overwriting the finding (A1). A break holds for a run until an answer
// about work in that run's lineage closes it, so a sibling redo's answer,
// or the owner's accept of another run, changes nothing for it:
// - `finding_id`: the finding answered; null only for an owner's accept
//   of a whole run whose lineage was too long to check;
// - `kind`: repeat (still holds; `repeat_finding_id` is the new row),
//   fixed (with `evidence`), disputed (the rework's dispute, accepted), or
//   accepted (the owner, or an acceptance of the finding's own chain);
// - `run_id`: the run the answer is about: the run a review reviewed, or
//   the run accepted;
// - `review_run_id`: the review run that gave it; null for an accept;
// - `by`: who answered (a review run, the owner, a lead).
//
// Number 0088: 0087 is the memory slice's (0087_episode_flush_scope, on
// v2/mem-40-project-memory, before this one in the stack); numbers are
// reserved per slice, so this branch may skip it.
import type { HdbMigration } from "../migrate.ts";

export const migration0088FindingBreaks: HdbMigration = {
  number: 88,
  name: "0088_finding_breaks",
  sql: `
    ALTER TABLE review_findings ADD COLUMN breaks TEXT
      CHECK (breaks IS NULL OR length(breaks) > 0);
    ALTER TABLE review_findings ADD COLUMN breaks_verified INTEGER NOT NULL DEFAULT 0
      CHECK (breaks_verified IN (0, 1) AND (breaks_verified = 0 OR breaks IS NOT NULL));
    ALTER TABLE review_findings ADD COLUMN reviewer_severity TEXT
      CHECK (reviewer_severity IS NULL OR reviewer_severity IN ('blocking', 'minor'));
    ALTER TABLE review_runs ADD COLUMN outcome TEXT
      CHECK (outcome IS NULL OR (step = 'review' AND outcome IN ('passed', 'rework', 'blocked')));
    ALTER TABLE review_runs ADD COLUMN quote_refusals INTEGER NOT NULL DEFAULT 0
      CHECK (quote_refusals >= 0);
    CREATE TABLE review_answers (
      id TEXT PRIMARY KEY,
      finding_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('repeat', 'fixed', 'disputed', 'accepted')),
      run_id TEXT NOT NULL CHECK (length(run_id) > 0),
      review_run_id TEXT,
      repeat_finding_id TEXT,
      evidence TEXT,
      by TEXT NOT NULL CHECK (length(by) > 0),
      created_at INTEGER NOT NULL,
      CHECK (finding_id IS NOT NULL OR kind = 'accepted'),
      CHECK ((kind = 'repeat') = (repeat_finding_id IS NOT NULL))
    ) STRICT;
    CREATE INDEX review_answers_finding ON review_answers(finding_id, kind);
    CREATE INDEX review_answers_run ON review_answers(run_id, kind);
    ALTER TABLE review_runs ADD COLUMN refused_result_json TEXT
      CHECK (refused_result_json IS NULL OR json_valid(refused_result_json));
  `,
};
