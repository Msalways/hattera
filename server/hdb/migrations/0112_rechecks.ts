// review_runs.recheck: whether the review was told that it is a recheck
// (server/routing/review-start.ts): the check before it found the job not
// ready, and Hattera could show what changed since. Only there does "for the
// lead: outside" (0111) mean something; a full check finds the work's own
// faults. 0 on a rework and on rows from before this.
import type { HdbMigration } from "../migrate.ts";

export const migration0112Rechecks: HdbMigration = {
  number: 112,
  name: "0112_rechecks",
  additive: true,
  sql: `
    ALTER TABLE review_runs ADD COLUMN recheck INTEGER NOT NULL DEFAULT 0
      CHECK (recheck = 0 OR (step = 'review' AND recheck = 1));
  `,
};
