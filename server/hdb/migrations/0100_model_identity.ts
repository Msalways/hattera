// One identity for a model (server/routing/model-identity.ts). Stored,
// because what a name stands for changes: an alias moves to a newer model.
//
// - `runs.model_identity_json`: which model the run ran on, established when
//   its engine reported it. Null on a run from before this: never filled in
//   from today's catalog, which may say something else.
// - `pool_entries.identity_json`: what the entry's name stood for at the last
//   sync that could tell, and `resolves_to`: the id its engine's listing said
//   it runs, as written. Information: nothing in the pool acts on either.
//
// Number 0100: 0098 and 0099 are other changes'.
import type { HdbMigration } from "../migrate.ts";

const JSON_OR_NULL = (column: string) => `TEXT CHECK (${column} IS NULL OR json_valid(${column}))`;

export const migration0100ModelIdentity: HdbMigration = {
  number: 100,
  name: "0100_model_identity",
  sql: `
    ALTER TABLE runs ADD COLUMN model_identity_json ${JSON_OR_NULL("model_identity_json")};
    ALTER TABLE pool_entries ADD COLUMN identity_json ${JSON_OR_NULL("identity_json")};
    ALTER TABLE pool_entries ADD COLUMN resolves_to TEXT;
  `,
};
