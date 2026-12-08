// A2: who set a pool entry's vendor. `engine` is what the engine's catalog
// reports for the model (refreshed on every sync); `owner` is the owner's
// own value from the pool page, which a sync never overwrites. Entries
// already in the pool took their vendor from the engine, so they start as
// `engine`. Number 0015 is one of the unused spares (0013 to 0015).
import type { HdbMigration } from "../migrate.ts";

export const migration0015PoolVendorSource: HdbMigration = {
  number: 15,
  name: "0015_pool_vendor_source",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN vendor_source TEXT NOT NULL DEFAULT 'engine' CHECK (vendor_source IN ('engine', 'owner'));
  `,
};
