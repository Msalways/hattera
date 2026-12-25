// One identity for a model (server/routing/model-identity.ts). Stored,
// because what a name stands for changes: an alias moves to a newer model.
//
// - `runs.model_identity_json`: which model the run ran on, established when
//   its engine reported it. Null on a run from before this: never filled in
//   from today's catalog, which may say something else.
// - `pool_entries.identity_json`: what the entry's name stood for at the last
//   sync that could tell, and `resolves_to`: the id its engine's listing said
//   it runs, as written. A sync that finds another behind the name asks the
//   owner (0041's model change).
// - `model_refusals`: a model the owner said no to, everywhere, with the name
//   they said it under. Apart from that name's own row, so that restoring a
//   name never takes the "no" to a model back. Empty after this: a removal
//   from before was of a name on an account, and stays that.
// - `pool_entries.refused_by`: the refusal that holds an entry out. Kept until
//   the owner decides or the entry is known to be another model.
//   `allowed_by_name`: the owner let this name in all the same.
// - `pool_entries.owner_tier`: the tier the owner set by hand, from now on.
//   `tier_source` cannot tell it from a rule's, and neither can what is
//   stored, so nothing is filled in for the entries there are.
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
    ALTER TABLE pool_entries ADD COLUMN owner_tier TEXT;
    ALTER TABLE pool_entries ADD COLUMN refused_by TEXT;
    ALTER TABLE pool_entries ADD COLUMN allowed_by_name INTEGER NOT NULL DEFAULT 0 CHECK (allowed_by_name IN (0, 1));
    CREATE TABLE model_refusals (
      id TEXT PRIMARY KEY,
      identity_json TEXT NOT NULL CHECK (json_valid(identity_json)),
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `,
};
