// S1 routing (pool admission): a model an engine offers joins the pool on
// its own only when it is free. A priced model, or one whose price nobody
// reports, is listed as `offered` until the owner admits it, and a model
// with no known price has no tier until the owner picks one: an unknown
// price is never placed in a tier by default.
//
// SQLite cannot change a CHECK, so pool_entries is rebuilt with the new
// status and a nullable tier, copying every row as it was: an existing
// install keeps each entry's status, tier and vendor, so nothing the owner
// already routes to drops out. Only models found from now on follow the
// rule. Nothing references pool_entries by key. Number 0030 is the first
// free one after lane W's spare (0029).
import type { HdbMigration } from "../migrate.ts";

export const migration0030PoolAdmission: HdbMigration = {
  number: 30,
  name: "0030_pool_admission",
  sql: `
    CREATE TABLE pool_entries_next (
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL DEFAULT '',
      vendor TEXT,
      tier TEXT,
      tier_source TEXT NOT NULL CHECK (tier_source IN ('suggested', 'owner')),
      tier_basis TEXT NOT NULL CHECK (tier_basis IN ('free', 'price', 'no_price', 'owner')),
      status TEXT NOT NULL CHECK (status IN ('in_pool', 'offered', 'removed_by_owner')),
      place TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      added_reason TEXT NOT NULL CHECK (added_reason IN ('seed', 'catalog_new', 'migration')),
      updated_at INTEGER NOT NULL,
      vendor_source TEXT NOT NULL DEFAULT 'engine' CHECK (vendor_source IN ('engine', 'owner')),
      PRIMARY KEY (instance_id, model, variant),
      CHECK ((tier_source = 'owner') = (tier_basis = 'owner')),
      CHECK (tier IS NOT NULL OR (status <> 'in_pool' AND tier_basis = 'no_price'))
    ) STRICT;
    INSERT INTO pool_entries_next (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at, vendor_source)
      SELECT instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at, vendor_source FROM pool_entries;
    DROP TABLE pool_entries;
    ALTER TABLE pool_entries_next RENAME TO pool_entries;
    CREATE INDEX pool_entries_status ON pool_entries(status);
  `,
};
