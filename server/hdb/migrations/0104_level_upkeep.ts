// Hattera keeps the levels up to date (server/routing/pool.ts, placing.ts),
// and an entry says which model it is (stands-for.ts).
//
// - `pool_entries.older_than`: the newer version of the same account that the
//   entry stands right behind. `same_as`: the name whose row stands for this
//   one, for a short name beside its exact id and for a program's own choice
//   whose model is known. `own_choice`: its program picks the model itself
//   when this name is asked for (the driver's word).
// - `pool_entries.held`: it was offered before there were levels and nobody
//   took it in, so Hattera does not place it by itself. Everything that is in
//   no level when this runs is such an entry.
// - `pool_meta.keep_up_to_date`: 0 when Hattera asks before it places one.
// - `level_changes`: each place Hattera gave by itself. `moved_json`: where
//   the entries it moved for that stood, to put them back.
import type { HdbMigration } from "../migrate.ts";

const LEVEL = "('extra_hard', 'hard', 'normal', 'easy', 'very_easy')";

export const migration0104LevelUpkeep: HdbMigration = {
  number: 104,
  name: "0104_level_upkeep",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN older_than TEXT;
    ALTER TABLE pool_entries ADD COLUMN same_as TEXT;
    ALTER TABLE pool_entries ADD COLUMN own_choice INTEGER NOT NULL DEFAULT 0 CHECK (own_choice IN (0, 1));
    ALTER TABLE pool_entries ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1));
    UPDATE pool_entries SET held = 1 WHERE level IS NULL AND placed_by IS NULL;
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
};
