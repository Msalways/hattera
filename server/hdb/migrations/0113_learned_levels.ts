// What Hattera does by itself to the level work starts at (server/routing/
// learned-levels.ts). route_decisions.raised_json: what it raised for this
// piece of work and why; null when it raised nothing, and on rows from before
// this. learned_undone: the owner took a learned change back, so the results a
// model had on that kind of work until then no longer count for it. What is
// learned itself is read from the runs and kept nowhere.
import type { HdbMigration } from "../migrate.ts";

export const migration0113LearnedLevels: HdbMigration = {
  number: 113,
  name: "0113_learned_levels",
  additive: true,
  sql: `
    ALTER TABLE route_decisions ADD COLUMN raised_json TEXT;
    CREATE TABLE learned_undone (
      role_id TEXT NOT NULL,
      level TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (role_id, level, instance_id, model, variant)
    );
  `,
};
