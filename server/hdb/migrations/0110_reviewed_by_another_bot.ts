// review_runs.other_bot: whether another bot than the work's makers did the
// review (server/routing/independence.ts byAnotherBot), written when it ends.
// Its verdict counts on this. `independence` (0099) goes on saying whether it
// also ran another model, so a review by another bot on the model that did the
// work is kept as exactly that. Null on a rework, on a review still going and
// on rows from before 0099; an independent review was always another bot's.
import type { HdbMigration } from "../migrate.ts";

export const migration0110ReviewedByAnotherBot: HdbMigration = {
  number: 110,
  name: "0110_reviewed_by_another_bot",
  additive: true,
  refill: "UPDATE review_runs SET other_bot = 1 WHERE independence = 'independent' AND other_bot IS NULL",
  sql: `
    ALTER TABLE review_runs ADD COLUMN other_bot INTEGER
      CHECK (other_bot IS NULL OR (step = 'review' AND other_bot IN (0, 1)));
    UPDATE review_runs SET other_bot = 1 WHERE independence = 'independent';
  `,
};
