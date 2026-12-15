// Model facts, lane B (pool admission rules): price never decides trust, so
// a model joins the pool only when the owner admits it, by hand or through a
// rule they wrote. A rule names one engine instance, the tier to admit at,
// and the generic facts a model must match (price basis, where that price
// came from, sign-in need); a null fact matches anything. One rule per
// engine and set of facts, so remembering the same rule again replaces its
// tier. Nothing in pool_entries changes: every entry keeps its status, so an
// install's pool stays as it was. 0033 is the first free number after 0032.
import type { HdbMigration } from "../migrate.ts";

export const migration0033PoolAdmissionRules: HdbMigration = {
  number: 33,
  name: "0033_pool_admission_rules",
  sql: `
    CREATE TABLE pool_admission_rules (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
      price_basis TEXT CHECK (price_basis IN ('free', 'subscription', 'metered')),
      price_source TEXT CHECK (price_source IN ('provider-listed', 'observed', 'probed', 'owner')),
      auth TEXT CHECK (auth IN ('none', 'present', 'missing')),
      tier TEXT NOT NULL CHECK (length(tier) > 0),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX pool_admission_rules_facts
      ON pool_admission_rules(instance_id, coalesce(price_basis, ''), coalesce(price_source, ''), coalesce(auth, ''));
  `,
};
