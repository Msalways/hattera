// Own providers ("Add provider" in Settings, Engines).
//
// 1. Each provider the owner adds is an engine of its own for the permission
//    check: its address, headers and models (or its agent's settings) are
//    what decide how it behaves, so two of them on the same driver are never
//    one engine. `engine_instance` holds its instance id and joins the key;
//    it is empty for every other engine, so every stored row keeps matching.
//    The primary key changes, so the table is rebuilt.
// 2. An admission rule may name a price nobody stated (`unknown`): the owner
//    opts a named engine's unpriced models into the pool. Rules still never
//    admit on a price whose source is unknown unless they say so. The CHECK
//    changes, so the table is rebuilt with its rows and index.
//
// Number 0040: reserved for this change (0037 to 0039 are taken in the stack).
import type { HdbMigration } from "../migrate.ts";

export const migration0040OwnProviders: HdbMigration = {
  number: 40,
  name: "0040_own_providers",
  sql: `
    CREATE TABLE engine_enforcement_next (
      engine_kind TEXT NOT NULL,
      engine_cli TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      engine_harness TEXT NOT NULL DEFAULT '',
      engine_instance TEXT NOT NULL DEFAULT '',
      probe_result TEXT CHECK (probe_result IN ('pass', 'fail', 'error')),
      probe_detail TEXT,
      probed_at INTEGER,
      probed_instance TEXT,
      owner_enforces INTEGER CHECK (owner_enforces IN (0, 1)),
      owner_at INTEGER,
      PRIMARY KEY (engine_kind, engine_cli, engine_version, engine_harness, engine_instance),
      CHECK ((probe_result IS NULL) = (probed_at IS NULL)),
      CHECK ((owner_enforces IS NULL) = (owner_at IS NULL))
    ) STRICT;
    INSERT INTO engine_enforcement_next (engine_kind, engine_cli, engine_version, engine_harness, engine_instance, probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at)
      SELECT engine_kind, engine_cli, engine_version, engine_harness, '', probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at FROM engine_enforcement;
    DROP TABLE engine_enforcement;
    ALTER TABLE engine_enforcement_next RENAME TO engine_enforcement;

    CREATE TABLE pool_admission_rules_next (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
      price_basis TEXT CHECK (price_basis IN ('free', 'subscription', 'metered', 'unknown')),
      price_source TEXT CHECK (price_source IN ('provider-listed', 'observed', 'probed', 'owner')),
      auth TEXT CHECK (auth IN ('none', 'present', 'missing')),
      tier TEXT NOT NULL CHECK (length(tier) > 0),
      created_at INTEGER NOT NULL,
      CHECK (price_basis IS NOT 'unknown' OR price_source IS NULL)
    ) STRICT;
    INSERT INTO pool_admission_rules_next SELECT id, instance_id, price_basis, price_source, auth, tier, created_at FROM pool_admission_rules;
    DROP TABLE pool_admission_rules;
    ALTER TABLE pool_admission_rules_next RENAME TO pool_admission_rules;
    CREATE UNIQUE INDEX pool_admission_rules_facts
      ON pool_admission_rules(instance_id, coalesce(price_basis, ''), coalesce(price_source, ''), coalesce(auth, ''));
  `,
};
