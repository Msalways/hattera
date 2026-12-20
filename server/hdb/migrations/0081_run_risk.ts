// Task risk on runs and declared risk areas (assurance-routing plan, slice
// 2, sections 5.2, 5.3 and 8; server/routing/risk.ts holds the rules).
//
// runs gain the run's effective risk:
// - `risk` (`low | normal | high`) and `risk_source` (`lead | area | owner |
//   default`), with `risk_reason`;
// - `risk_raised_at` (`dispatch | done`) and `risk_area` (the pattern) when
//   a declared area raised it. Hattera raises a run's risk, never lowers
//   it: a trigger refuses an update that would.
// Old runs read as `normal` from `default`. Where the route decision an old
// run was routed with recorded the old high_risk flag (its profile's
// `highRisk`), the run reads as `high` from `lead`, with the alias's fixed
// reason: that flag was the lead's own judgement.
//
// project_components gain `risk_areas_json`: the component's declared
// areas, [{pattern, risk}], checked by the project store as commands_json
// is.
//
// room_asks gain the ask's `risk` and `risk_reason` (the table is
// append-only; adding a column writes no row). Older asks are `normal`.
//
// Number 0081: after 0080.
import type { HdbMigration } from "../migrate.ts";

export const migration0081RunRisk: HdbMigration = {
  number: 81,
  name: "0081_run_risk",
  sql: `
    ALTER TABLE runs ADD COLUMN risk TEXT NOT NULL DEFAULT 'normal' CHECK (risk IN ('low', 'normal', 'high'));
    ALTER TABLE runs ADD COLUMN risk_source TEXT NOT NULL DEFAULT 'default' CHECK (risk_source IN ('lead', 'area', 'owner', 'default'));
    ALTER TABLE runs ADD COLUMN risk_reason TEXT;
    ALTER TABLE runs ADD COLUMN risk_raised_at TEXT CHECK (risk_raised_at IN ('dispatch', 'done'));
    ALTER TABLE runs ADD COLUMN risk_area TEXT;
    UPDATE runs SET risk = 'high', risk_source = 'lead', risk_reason = 'set with the old high_risk flag'
      WHERE route_decision_id IN (SELECT id FROM route_decisions WHERE json_extract(profile_json, '$.highRisk') = 1);
    CREATE TRIGGER runs_risk_rules BEFORE UPDATE OF risk, risk_source, risk_reason, risk_raised_at, risk_area ON runs
      WHEN (CASE NEW.risk WHEN 'low' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END) < (CASE OLD.risk WHEN 'low' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END)
        OR (NEW.risk_raised_at IS NOT NULL AND (NEW.risk_source != 'area' OR NEW.risk_area IS NULL))
    BEGIN
      SELECT RAISE(ABORT, 'runs: a run''s risk is only raised, and only a risk area records a raise');
    END;
    ALTER TABLE project_components ADD COLUMN risk_areas_json TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(risk_areas_json) AND json_type(risk_areas_json) = 'array');
    ALTER TABLE room_asks ADD COLUMN risk TEXT NOT NULL DEFAULT 'normal' CHECK (risk IN ('low', 'normal', 'high'));
    ALTER TABLE room_asks ADD COLUMN risk_reason TEXT;
  `,
};
