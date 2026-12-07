// P1-04: the minimal Run record with a frozen selection, and its append-only
// status history. Only the columns a phase 1 slice reads.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0002Runs: HdbMigration = {
  number: 2,
  name: "0002_runs",
  sql: `
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      parent_run_id TEXT REFERENCES runs(id),
      root_run_id TEXT NOT NULL REFERENCES runs(id),
      previous_run_id TEXT REFERENCES runs(id),
      kind TEXT NOT NULL CHECK (kind IN ('delegation', 'room_turn', 'lead_turn')),
      bot_id TEXT,
      role_id TEXT,
      thread_id TEXT,
      session_key TEXT,
      principal_id TEXT NOT NULL,
      place_id TEXT NOT NULL,
      requested_json TEXT NOT NULL CHECK (json_valid(requested_json)),
      route_decision_id TEXT,
      selection_source TEXT NOT NULL CHECK (selection_source IN ('lead', 'router_top', 'owner_override', 'bot_default', 'recovery')),
      actual_model TEXT,
      actual_source TEXT NOT NULL DEFAULT 'unknown' CHECK (actual_source IN ('engine_reported', 'switch_acknowledged', 'unknown')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'interrupted')),
      wait_kind TEXT CHECK (wait_kind IN ('quota')),
      failure_class TEXT,
      result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
      boot_id TEXT NOT NULL REFERENCES boots(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK ((actual_source = 'unknown') = (actual_model IS NULL)),
      CHECK ((status = 'waiting') = (wait_kind IS NOT NULL))
    ) STRICT;
    CREATE INDEX runs_root ON runs(root_run_id);
    CREATE INDEX runs_parent ON runs(parent_run_id);
    CREATE INDEX runs_previous ON runs(previous_run_id);
    CREATE INDEX runs_bot_status ON runs(bot_id, status);
    CREATE INDEX runs_role_status ON runs(role_id, status);
    CREATE INDEX runs_status ON runs(status);
    CREATE INDEX runs_thread ON runs(thread_id);
    CREATE INDEX runs_session_key ON runs(session_key);
    CREATE TRIGGER runs_requested_frozen BEFORE UPDATE OF requested_json ON runs
      WHEN NEW.requested_json IS NOT OLD.requested_json
    BEGIN
      SELECT RAISE(ABORT, 'runs: the requested selection is frozen; a different selection is a new run with previous_run_id');
    END;
    CREATE TABLE run_transitions (
      id INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      from_status TEXT,
      to_status TEXT NOT NULL,
      reason TEXT,
      at INTEGER NOT NULL,
      boot_id TEXT NOT NULL REFERENCES boots(id)
    ) STRICT;
    CREATE INDEX run_transitions_run ON run_transitions(run_id, id);
    ${appendOnlySql("run_transitions")}
  `,
};
