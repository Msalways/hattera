// P1-09: the ModelChange ledger (model-routing summary 7). One append-only
// row per change of a selection, with where it came from. `from_json` and
// `to_json` are the selections before and after; null is "none of its own"
// (a thread that follows its bot) or, for an imported v1 choice, "not known".
//
// The v1 import keys its rows by scope and scope id (actor `v1-import`), so
// each bot, thread and workspace default is imported at most once.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0004ModelChanges: HdbMigration = {
  number: 4,
  name: "0004_model_changes",
  sql: `
    CREATE TABLE model_changes (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('run', 'thread', 'bot', 'workspace', 'lead')),
      scope_id TEXT NOT NULL,
      from_json TEXT CHECK (from_json IS NULL OR json_valid(from_json)),
      to_json TEXT CHECK (to_json IS NULL OR json_valid(to_json)),
      source TEXT NOT NULL CHECK (source IN ('person', 'lead', 'router', 'recovery', 'escalation', 'heal', 'migration', 'policy')),
      actor TEXT NOT NULL,
      reason TEXT,
      run_id TEXT REFERENCES runs(id)
    ) STRICT;
    CREATE INDEX model_changes_scope ON model_changes(scope, scope_id, at);
    CREATE INDEX model_changes_run ON model_changes(run_id);
    CREATE UNIQUE INDEX model_changes_v1_import ON model_changes(scope, scope_id) WHERE source = 'migration' AND actor = 'v1-import';
    ${appendOnlySql("model_changes")}
  `,
};
