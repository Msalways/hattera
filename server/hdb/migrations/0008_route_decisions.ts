// P1-13: one immutable route decision per run creation (model-routing 2.1
// RouteDecision): the ranked candidates, every exclusion with its code, the
// choice, who made it and why, the pool version and the quota snapshot time.
// A run points at its decision through runs.route_decision_id.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0008RouteDecisions: HdbMigration = {
  number: 8,
  name: "0008_route_decisions",
  sql: `
    CREATE TABLE route_decisions (
      id TEXT PRIMARY KEY,
      decided_at INTEGER NOT NULL,
      role_id TEXT NOT NULL,
      requested_by_json TEXT NOT NULL CHECK (json_valid(requested_by_json)),
      profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
      constraints_json TEXT NOT NULL CHECK (json_valid(constraints_json)),
      policy_json TEXT NOT NULL CHECK (json_valid(policy_json)),
      pool_version INTEGER NOT NULL,
      quota_snapshot_at INTEGER,
      candidates_json TEXT NOT NULL CHECK (json_valid(candidates_json) AND json_type(candidates_json) = 'array'),
      excluded_json TEXT NOT NULL CHECK (json_valid(excluded_json) AND json_type(excluded_json) = 'array'),
      chosen_instance_id TEXT NOT NULL,
      chosen_model TEXT NOT NULL,
      chosen_variant TEXT NOT NULL,
      chosen_vendor TEXT,
      chosen_tier TEXT NOT NULL,
      chosen_by TEXT NOT NULL CHECK (chosen_by IN ('router-top', 'lead-override')),
      reason TEXT,
      concerns_json TEXT NOT NULL CHECK (json_valid(concerns_json) AND json_type(concerns_json) = 'array'),
      CHECK (chosen_by = 'router-top' OR reason IS NOT NULL)
    ) STRICT;
    CREATE INDEX route_decisions_role ON route_decisions(role_id, decided_at);
    ${appendOnlySql("route_decisions")}
  `,
};
