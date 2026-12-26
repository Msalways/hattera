// Hattera keeps the levels up to date (server/routing/pool.ts, placing.ts),
// and an entry says which model it is (stands-for.ts).
//
// - `pool_entries.older_than`: the newer version of the same account that the
//   entry stands right behind. `same_as`: the name whose row stands for this
//   one, for a short name beside its exact id and for a program's own choice
//   whose model is known. `own_choice`: its program picks the model itself
//   when this name is asked for (the driver's word).
// - `pool_entries.owner_level`: the level that a tier the owner gave by hand
//   stands for, for Hattera's draft until the owner has saved levels. A tier
//   that a price or a rule gave says nothing about the owner's wish. By the
//   same measure as 0103: the general role's default tier is normal work,
//   above it hard, below it easy.
// - `pool_entries.resolves_at`: when the listing's word for what a name runs
//   (`resolves_to`) was first read or last changed, to tell whether it is newer
//   than what a run reported. `removed_as`: the model a removed name stood for,
//   since a removal is of the model, not of the name.
// - `pool_meta.keep_up_to_date`: 0 when Hattera asks before it places one.
// - `level_changes`: each place Hattera gave by itself. `moved_json`: where
//   the entries it moved for that stood, to put them back.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const LEVEL = "('extra_hard', 'hard', 'normal', 'easy', 'very_easy')";

const GENERAL_ROLE_ID = "general";

function levelsByHand(db: DatabaseSync): void {
  const tiers = JSON.parse((db.prepare("SELECT tiers_json FROM pool_meta WHERE id = 1").get() as { tiers_json: string }).tiers_json) as string[];
  const role = db.prepare("SELECT default_tier FROM role_policy WHERE role_id = ?").get(GENERAL_ROLE_ID) as { default_tier: string } | undefined;
  const normal = role && tiers.includes(role.default_tier) ? tiers.indexOf(role.default_tier) : Math.floor((tiers.length - 1) / 2);
  const set = db.prepare("UPDATE pool_entries SET owner_level = ? WHERE tier = ? AND tier_source = 'owner' AND admitted_by_rule IS NULL AND status <> 'removed_by_owner'");
  tiers.forEach((tier, at) => set.run(at === normal ? "normal" : at > normal ? "hard" : "easy", tier));
}

export const migration0104LevelUpkeep: HdbMigration = {
  number: 104,
  name: "0104_level_upkeep",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN older_than TEXT;
    ALTER TABLE pool_entries ADD COLUMN same_as TEXT;
    ALTER TABLE pool_entries ADD COLUMN own_choice INTEGER NOT NULL DEFAULT 0 CHECK (own_choice IN (0, 1));
    ALTER TABLE pool_entries ADD COLUMN owner_level TEXT CHECK (owner_level IN ${LEVEL});
    ALTER TABLE pool_entries ADD COLUMN resolves_at INTEGER;
    ALTER TABLE pool_entries ADD COLUMN removed_as TEXT;
    ALTER TABLE pool_meta ADD COLUMN keep_up_to_date INTEGER NOT NULL DEFAULT 1 CHECK (keep_up_to_date IN (0, 1));
    CREATE TABLE level_changes (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL,
      from_level TEXT CHECK (from_level IN ${LEVEL}),
      to_level TEXT NOT NULL CHECK (to_level IN ${LEVEL}),
      moved_json TEXT NOT NULL CHECK (json_valid(moved_json)),
      undone INTEGER NOT NULL DEFAULT 0 CHECK (undone IN (0, 1))
    ) STRICT;
  `,
  data: levelsByHand,
};
