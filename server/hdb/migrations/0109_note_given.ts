// review_findings.given_run_id: the run a note was given to, for it to settle
// along with its own task (server/routing/notes.ts). A note is a minor finding
// still open when its review chain ended. Null while no run was given it, and
// on every row from before this one.
import type { HdbMigration } from "../migrate.ts";

export const migration0109NoteGiven: HdbMigration = {
  number: 109,
  name: "0109_note_given",
  additive: true,
  sql: `
    ALTER TABLE review_findings ADD COLUMN given_run_id TEXT
      CHECK (given_run_id IS NULL OR severity = 'minor');
    CREATE INDEX review_findings_given ON review_findings(given_run_id) WHERE given_run_id IS NOT NULL;
  `,
};
