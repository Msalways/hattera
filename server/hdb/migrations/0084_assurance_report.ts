// The assurance report's records (assurance-routing plan, slice 4, sections
// 6.4 and 7; owner decision D6). The routing report reads them
// (server/routing/assurance-report.ts).
//
// runs gain:
// - `fixes_run_id`: the delivered run whose defect this run fixes. The lead
//   marks a delegate or room ask as a fix (`fixes_related`) of the run its
//   related_run names; a later fix is one source of the escape rate;
// - `sample_rate` and `sampled`: the low-risk sampling decision (D6), taken
//   once in the transaction that settled a low-risk run with a lasting
//   result, from the run id against the rate then in force. Both are kept,
//   so a restart never draws again and the report shows the rate used.
//   Null on a run no decision was taken for (every older run);
// - `wrong_reason` and `wrong_at`: the owner marked the delivered result
//   wrong (the escape rate's other source). Undoing the mark clears both.
//
// review_chains gain `sampled`: a chain started by the low-risk sample, with
// the normal-risk policy's rounds and diversity. Older chains are not.
//
// pool_meta gains `low_risk_sample_rate`, the owner's share of low-risk
// lasting results that get a sampled review: 0 (never) to 1, 1 in 10 by
// default, next to the premium target and the lead's list cap.
//
// room_asks gain `fixes_run_id`: a room ask marked as a fix of a delivered
// run; the run its turn starts carries it (the table is append-only; adding
// a column writes no row).
//
// Number 0084: after 0083.
import type { HdbMigration } from "../migrate.ts";

export const migration0084AssuranceReport: HdbMigration = {
  number: 84,
  name: "0084_assurance_report",
  sql: `
    ALTER TABLE runs ADD COLUMN fixes_run_id TEXT;
    ALTER TABLE runs ADD COLUMN sample_rate REAL CHECK (sample_rate IS NULL OR (sample_rate >= 0 AND sample_rate <= 1));
    ALTER TABLE runs ADD COLUMN sampled INTEGER CHECK ((sampled IS NULL) = (sample_rate IS NULL) AND (sampled IS NULL OR sampled IN (0, 1)));
    ALTER TABLE runs ADD COLUMN wrong_reason TEXT CHECK (wrong_reason IS NULL OR length(wrong_reason) BETWEEN 1 AND 500);
    ALTER TABLE runs ADD COLUMN wrong_at INTEGER CHECK ((wrong_at IS NULL) = (wrong_reason IS NULL));
    CREATE INDEX runs_fixes ON runs(fixes_run_id) WHERE fixes_run_id IS NOT NULL;

    ALTER TABLE review_chains ADD COLUMN sampled INTEGER NOT NULL DEFAULT 0 CHECK (sampled IN (0, 1));

    ALTER TABLE pool_meta ADD COLUMN low_risk_sample_rate REAL NOT NULL DEFAULT 0.1
      CHECK (low_risk_sample_rate >= 0 AND low_risk_sample_rate <= 1);

    ALTER TABLE room_asks ADD COLUMN fixes_run_id TEXT;
  `,
};
