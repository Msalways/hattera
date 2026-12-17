// S1 routing: the owner's target share of delegated runs on the pool's
// highest tier. Stored only: the routing report shows the current share
// beside it, and nothing recalibrates the router from outcomes yet. Null is
// "no target set". 0031 is the next free number after 0030.
import type { HdbMigration } from "../migrate.ts";

export const migration0031PremiumTarget: HdbMigration = {
  number: 31,
  name: "0031_premium_target",
  sql: `
    ALTER TABLE pool_meta ADD COLUMN premium_target_share REAL
      CHECK (premium_target_share IS NULL OR (premium_target_share >= 0 AND premium_target_share <= 1));
  `,
};
