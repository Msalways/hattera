// Lane C (model facts, rule 5): whether an engine enforces permissions per
// call is probed, not assumed. One row per engine identity: its driver kind,
// the command it runs (empty when the harness runs the tools itself) and the
// version it reported (empty when it reported none). A new version is a new
// identity, so it is checked again.
//
// The probe's own verdict and the owner's override are kept apart: the owner
// can vouch for an engine that failed or could not be checked, and the probe's
// result stays visible beside that override. With neither, the engine is
// unchecked and routing treats it as unknown.
//
// Number 0034: lane B of the same plan takes 0033 for its admission rules.
import type { HdbMigration } from "../migrate.ts";

export const migration0034EngineEnforcement: HdbMigration = {
  number: 34,
  name: "0034_engine_enforcement",
  sql: `
    CREATE TABLE engine_enforcement (
      engine_kind TEXT NOT NULL,
      engine_cli TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      probe_result TEXT CHECK (probe_result IN ('pass', 'fail', 'error')),
      probe_detail TEXT,
      probed_at INTEGER,
      probed_instance TEXT,
      owner_enforces INTEGER CHECK (owner_enforces IN (0, 1)),
      owner_at INTEGER,
      PRIMARY KEY (engine_kind, engine_cli, engine_version),
      CHECK ((probe_result IS NULL) = (probed_at IS NULL)),
      CHECK ((owner_enforces IS NULL) = (owner_at IS NULL))
    ) STRICT;
  `,
};
