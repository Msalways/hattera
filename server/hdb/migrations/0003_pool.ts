// P1-05: the model pool. One row per selection (engine instance, model,
// variant) the owner can route to, seeded from every ready engine's catalog.
// Rows are never deleted: a model that leaves its catalog stays, shown as
// unavailable, so the runs and decisions that name it still resolve.
import type { HdbMigration } from "../migrate.ts";

export const migration0003Pool: HdbMigration = {
  number: 3,
  name: "0003_pool",
  sql: `
    CREATE TABLE pool_entries (
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT '',
      vendor TEXT,
      tier TEXT NOT NULL,
      tier_source TEXT NOT NULL CHECK (tier_source IN ('suggested', 'owner')),
      tier_basis TEXT NOT NULL CHECK (tier_basis IN ('free', 'price', 'no_price', 'owner')),
      status TEXT NOT NULL CHECK (status IN ('in_pool', 'removed_by_owner')),
      place TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      added_reason TEXT NOT NULL CHECK (added_reason IN ('seed', 'catalog_new', 'migration')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (instance_id, model, variant),
      CHECK ((tier_source = 'owner') = (tier_basis = 'owner'))
    ) STRICT;
    CREATE INDEX pool_entries_status ON pool_entries(status);
    CREATE TABLE pool_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      tiers_json TEXT NOT NULL CHECK (json_valid(tiers_json)),
      seeded_at INTEGER
    ) STRICT;
    INSERT INTO pool_meta (id, version, tiers_json, seeded_at) VALUES (1, 0, '["economy","standard","premium"]', NULL);
  `,
};
