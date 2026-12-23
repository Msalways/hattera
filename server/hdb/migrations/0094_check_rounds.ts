// Stage 1, slice 1: what each round of a project's test commands showed on
// one commit of a delegated run's work copy (server/workspaces/
// check-rounds.ts). `evidence` (0070) keeps how each command ended, but not
// the command itself, whether a filter narrowed it, or whether the work copy
// held only that commit's files, so it cannot say by itself that a commit
// was checked. `state_json` is a CheckRoundState (shared/check-state.ts).
// A ledger: a later round is a new row, and a restore carries it forward.
//
// Number 0094: 0091 is reserved for another slice; 0093 is evidence.ran.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0094CheckRounds: HdbMigration = {
  number: 94,
  name: "0094_check_rounds",
  sql: `
    CREATE TABLE check_rounds (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      sha TEXT NOT NULL CHECK (length(sha) > 0),
      state_json TEXT NOT NULL CHECK (json_valid(state_json) AND json_type(state_json) = 'object'),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX check_rounds_run ON check_rounds(run_id, sha);
    ${appendOnlySql("check_rounds")}
  `,
};
