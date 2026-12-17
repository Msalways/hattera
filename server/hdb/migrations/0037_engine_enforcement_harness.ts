// Model facts, rule 5: an engine that reports no version of its own (the
// chat-completions family, whose tool loop and permission asks Hattera runs
// itself) was keyed by an empty version, so its permission check never ran
// again after a Hattera update that changed that code. Its identity now
// carries Hattera's version in `engine_harness` (empty for an engine that
// reports its version), and the key takes it in.
//
// The primary key changes, so the table is rebuilt. Every row keeps its
// results with an empty `engine_harness`: an engine that reports its version
// keeps matching, and one that reports none is checked once more under the
// version of Hattera it runs on now.
//
// Number 0037: the first free one after 0036.
import type { HdbMigration } from "../migrate.ts";

export const migration0037EngineEnforcementHarness: HdbMigration = {
  number: 37,
  name: "0037_engine_enforcement_harness",
  sql: `
    CREATE TABLE engine_enforcement_next (
      engine_kind TEXT NOT NULL,
      engine_cli TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      engine_harness TEXT NOT NULL DEFAULT '',
      probe_result TEXT CHECK (probe_result IN ('pass', 'fail', 'error')),
      probe_detail TEXT,
      probed_at INTEGER,
      probed_instance TEXT,
      owner_enforces INTEGER CHECK (owner_enforces IN (0, 1)),
      owner_at INTEGER,
      PRIMARY KEY (engine_kind, engine_cli, engine_version, engine_harness),
      CHECK ((probe_result IS NULL) = (probed_at IS NULL)),
      CHECK ((owner_enforces IS NULL) = (owner_at IS NULL))
    ) STRICT;
    INSERT INTO engine_enforcement_next (engine_kind, engine_cli, engine_version, engine_harness, probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at)
      SELECT engine_kind, engine_cli, engine_version, '', probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at FROM engine_enforcement;
    DROP TABLE engine_enforcement;
    ALTER TABLE engine_enforcement_next RENAME TO engine_enforcement;
  `,
};
