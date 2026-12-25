// What the record of how models did reads about each run (server/routing/
// match-record.ts), kept from here on.
//
// - `run_segments.model_identity_json`: which model each turn ran on,
//   established when its engine reported it. `runs.model_identity_json`
//   (0100) holds the last turn's alone, and a run can have changed model
//   before that. Null on a turn whose engine reported none, and on one from
//   before this: never filled in later.
// - From here on a kept check state also says whether everything the work
//   changed is itself part of its checks (`onlyChecks`, shared/check-state.ts).
//   A pass without it is from before Hattera kept that it had looked.
//
// Number 0101: 0099 is another change's.
import type { HdbMigration } from "../migrate.ts";

export const migration0101TurnModelIdentity: HdbMigration = {
  number: 101,
  name: "0101_turn_model_identity",
  sql: `
    ALTER TABLE run_segments ADD COLUMN model_identity_json TEXT CHECK (model_identity_json IS NULL OR json_valid(model_identity_json));
  `,
};
