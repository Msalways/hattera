// Model facts, prices over time: a provider offers a model free for a while
// (a beta), then charges for it or drops it. The pool follows that:
// - `admitted_by_rule` names the owner's admission rule that put an entry in
//   the pool. When that rule no longer matches the model (its price left
//   free, or it left its catalog), the entry goes back to `offered`. Null for
//   an entry the owner admitted by hand, and for every entry an install had
//   before this migration: which rule admitted those was never recorded, so
//   they count as the owner's own and are never taken out.
// - `listed_free` is whether the last sync saw the engine's catalog list the
//   model free (a sourced, current price). 0 until the first sync after this
//   migration, so an upgrade raises no notice by itself.
// - `price_change` and `price_change_at`: an entry the owner admitted by
//   hand stays in the pool when its price leaves free, and this tells the
//   owner what it became (`metered`, `subscription`, `unknown`, or `gone`
//   from its catalog) and when, until they act on the entry or it is listed
//   free again.
// Number 0036: the first free one after the sign-in check lane's 0035.
import type { HdbMigration } from "../migrate.ts";

export const migration0036PoolPriceChanges: HdbMigration = {
  number: 36,
  name: "0036_pool_price_changes",
  sql: `
    ALTER TABLE pool_entries ADD COLUMN admitted_by_rule TEXT;
    ALTER TABLE pool_entries ADD COLUMN listed_free INTEGER NOT NULL DEFAULT 0 CHECK (listed_free IN (0, 1));
    ALTER TABLE pool_entries ADD COLUMN price_change TEXT CHECK (price_change IN ('metered', 'subscription', 'unknown', 'gone'));
    ALTER TABLE pool_entries ADD COLUMN price_change_at INTEGER;
  `,
};
