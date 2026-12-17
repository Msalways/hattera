// An id an engine lists can start running another model: Claude Code's
// aliases (its "default" row, a family name) move to a newer model when
// Claude Code updates, under the same id. The engine says what an id runs
// now in its own words (the catalog option's `listedAs`, its display name),
// and the pool follows that:
// - `listed_as` is what the last sync saw the engine say the entry's id runs.
//   Null until an engine states it, so an upgrade raises no notice by itself.
// - `model_change_from`, `model_change_to` and `model_change_at`: the id now
//   runs another model. An entry an admission rule admitted goes back to
//   `offered` and waits for the owner (a rule does not admit it again while
//   the notice stands); one the owner admitted by hand stays and says what
//   it runs now. Either way until the owner acts on the entry.
// Number 0041: the first free one after own providers' 0040.
import type { HdbMigration } from "../migrate.ts";

export const migration0041PoolModelChanges: HdbMigration = {
  number: 41,
  name: "0041_pool_model_changes",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN listed_as TEXT;
    ALTER TABLE pool_entries ADD COLUMN model_change_from TEXT;
    ALTER TABLE pool_entries ADD COLUMN model_change_to TEXT;
    ALTER TABLE pool_entries ADD COLUMN model_change_at INTEGER;
  `,
};
