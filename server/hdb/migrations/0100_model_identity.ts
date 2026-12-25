// One identity for a model (server/routing/model-identity.ts). Stored,
// because what a name stands for changes: an alias moves to a newer model.
//
// - `runs.model_identity_json`: which model the run ran on, established when
//   its engine reported it. Null on a run from before this: never filled in
//   from today's catalog, which may say something else.
// - `pool_entries.identity_json`: what the entry's name stood for at the last
//   sync that could tell. A sync that finds another model behind it asks the
//   owner (0041's model change).
// - `pool_entries.refused_identity_json`: the model the owner removed under
//   this name, so the "no" also holds under another name or account.
//   `refused_name_only`: the owner has since allowed that model elsewhere, so
//   the "no" holds for this name alone.
// - `pool_entries.owner_tier`: the tier the owner set by hand. `tier_source`
//   cannot tell it from a rule's, so a price change or a model that left and
//   came back overwrote it. Filled from what is stored: an owner's tier that
//   no rule in force explains is the owner's.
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
    ALTER TABLE pool_entries ADD COLUMN refused_identity_json ${JSON_OR_NULL("refused_identity_json")};
    ALTER TABLE pool_entries ADD COLUMN refused_name_only INTEGER NOT NULL DEFAULT 0 CHECK (refused_name_only IN (0, 1));
    ALTER TABLE pool_entries ADD COLUMN owner_tier TEXT;
    UPDATE pool_entries SET owner_tier = tier WHERE tier_source = 'owner'
      AND NOT EXISTS (SELECT 1 FROM pool_admission_rules r WHERE r.id = pool_entries.admitted_by_rule AND r.tier = pool_entries.tier);
  `,
};
