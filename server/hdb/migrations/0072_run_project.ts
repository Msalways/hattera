// Memory eval fix M1: project scoping.
//
// run_project: the project a run works on (the lead's `project`, else the
// project of its workspace), written with the run and never changed, as
// run_audience is. A delegated run's worker opens its knowledge session with
// it, so knowledge_search covers `project:{project}` and not only the run's
// envelope (runtime.ts pinnedCoreFor). A child run inherits its parent's
// project, and a redo the project of the run it redoes (runs.ts).
//
// The general role, for an owner-only audience, may now search
// `project:{project}`. The placeholder is filled only when the conversation
// itself is in a project (its bot works in a registered project's folder),
// so a personal bot outside any project still sees no project memory, and a
// bot in a project's folder sees that one project's memory, as it saw the
// facts it learned there when they were all filed under personal:owner.
// The row is owner-editable data like the rest of the 0053 seed.
//
// Number 0072: lane A's spare in rnd/finish-plan.md section 3.1.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0072RunProject: HdbMigration = {
  number: 72,
  name: "0072_run_project",
  sql: `
    CREATE TABLE run_project (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      project TEXT NOT NULL CHECK (length(project) > 0 AND project NOT GLOB '*[ :*]*')
    ) STRICT;
    ${appendOnlySql("run_project")}
    INSERT OR IGNORE INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source)
      VALUES ('general', 'owner', 'project:{project}', 'searchable', 'seed');
  `,
};
