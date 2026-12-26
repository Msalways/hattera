// The owner's levels (shared/routing.ts LEVELS; server/routing/router.ts).
// Each holds an ordered list of pool entries from any providers, and work is
// chosen from the level it is said to be. They replace the price tiers, whose
// columns stay as they were and choose nothing any more.
//
// - `pool_entries.level` and `position`: where an entry stands; null for
//   none. `placed_by`: who put it there, or left it out. `is_new`: it came
//   with an engine Hattera already knew, and nobody has placed it.
// - `pool_meta.groups_by`: whose levels they are. `owner` only once the owner
//   has saved them. `level_text_json`: the owner's own words per level.
// - `route_decisions.why`: why this model took the work, in words;
//   `work_level`: the level it started at.
// - `role_policy.level`: how hard a role's work is when nobody says. Roles
//   take it from their default tier as below, so no role's work changes
//   level at the upgrade.
// - `run_levels`: the owner's own word on how hard one piece of work is
//   (server/routing/work-so-far.ts), kept with the run it was said of.
//
// An install that has tiers starts from them: what was admitted at the
// general role's default tier is normal work, above it hard, below it easy,
// each in the order it was added. That stays Hattera's proposal until the
// owner accepts it, since a stored tier does not say who chose it (a rule or
// a price wrote it too). What was removed stays removed, and what was never
// admitted stands in no level.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const GENERAL_ROLE_ID = "general";

function placeByTier(db: DatabaseSync): void {
  const { tiers_json: tiersJson } = db.prepare("SELECT tiers_json FROM pool_meta WHERE id = 1").get() as { tiers_json: string };
  const tiers = JSON.parse(tiersJson) as string[];
  const role = db.prepare("SELECT default_tier FROM role_policy WHERE role_id = ?").get(GENERAL_ROLE_ID) as { default_tier: string } | undefined;
  const normal = role && tiers.includes(role.default_tier) ? tiers.indexOf(role.default_tier) : Math.floor((tiers.length - 1) / 2);
  const place = db.prepare("UPDATE pool_entries SET level = ?, position = ?, placed_by = 'hattera' WHERE rowid = ?");
  const admitted = db.prepare("SELECT rowid AS id, tier FROM pool_entries WHERE status = 'in_pool' ORDER BY added_at, rowid").all() as { id: number; tier: string }[];
  const levelOf = (tier: string) => {
    const at = tiers.indexOf(tier);
    return at < 0 || at === normal ? "normal" : at > normal ? "hard" : "easy";
  };
  admitted.forEach(({ id, tier }, position) => place.run(levelOf(tier), position, id));
  const setLevel = db.prepare("UPDATE role_policy SET level = ? WHERE role_id = ?");
  for (const { role_id: roleId, default_tier: tier } of db.prepare("SELECT role_id, default_tier FROM role_policy").all() as { role_id: string; default_tier: string }[]) setLevel.run(levelOf(tier), roleId);
}

export const migration0103Levels: HdbMigration = {
  number: 103,
  name: "0103_levels",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN level TEXT CHECK (level IN ('extra_hard', 'hard', 'normal', 'easy', 'very_easy'));
    ALTER TABLE pool_entries ADD COLUMN position INTEGER;
    ALTER TABLE pool_entries ADD COLUMN placed_by TEXT CHECK (placed_by IN ('owner', 'hattera'));
    ALTER TABLE pool_entries ADD COLUMN is_new INTEGER NOT NULL DEFAULT 0 CHECK (is_new IN (0, 1));
    ALTER TABLE pool_meta ADD COLUMN groups_by TEXT NOT NULL DEFAULT 'hattera' CHECK (groups_by IN ('owner', 'hattera'));
    ALTER TABLE pool_meta ADD COLUMN level_text_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(level_text_json));
    ALTER TABLE role_policy ADD COLUMN level TEXT CHECK (level IN ('extra_hard', 'hard', 'normal', 'easy', 'very_easy'));
    ALTER TABLE route_decisions ADD COLUMN why TEXT;
    ALTER TABLE route_decisions ADD COLUMN work_level TEXT;
    CREATE TABLE run_levels (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      level TEXT NOT NULL CHECK (level IN ('extra_hard', 'hard', 'normal', 'easy', 'very_easy')),
      set_at INTEGER NOT NULL
    ) STRICT;
  `,
  data: placeByTier,
};
