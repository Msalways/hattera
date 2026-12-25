// A check says something about work only when the work could not change it
// (server/workspaces/check-own.ts).
//
// - `run_starts`: the commit each run began at in a work copy, as Hattera read
//   it before the run's engine started. What a run's work is measured from
//   (work-base.ts) is read here, never from a ref. Written once for a run.
// - `evidence.no_verdict`: why a command's exit code says nothing about the
//   commit, as known when the command had ended: the work changed its checks
//   (`own_checks`), it still has to pass the ones it started with
//   (`pending`), or the work copy held more than the commit (`uncommitted`).
//   An older row says nothing.
// - `evidence_verdicts`: what those checks then said, one row for each evidence
//   row that was pending. One without it is of a run that was cut short.
// - `start_checks`: how work ended with the checks it started with
//   (check-rerun.ts), under all that decides it: the tree, and in
//   `inputs_json` the commands, the filter and the sandbox. Kept for a pass
//   and a failure; a pass is used again for the same input.
// - `evidence.rerun`: the row is of the second run, with the checks as they
//   were at the start (check-rerun.ts), so the work is counted once.
//
// Number 0098: after 0097.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0098ChecksFromTheStart: HdbMigration = {
  number: 98,
  name: "0098_checks_from_the_start",
  sql: `
    CREATE TABLE run_starts (
      run_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      sha TEXT NOT NULL CHECK (length(sha) > 0),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, workspace_id)
    ) STRICT;
    CREATE INDEX run_starts_workspace ON run_starts(workspace_id, created_at);
    ${appendOnlySql("run_starts")}
    ALTER TABLE evidence ADD COLUMN no_verdict TEXT CHECK (no_verdict IN ('own_checks', 'pending', 'uncommitted'));
    CREATE TABLE start_checks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      tree TEXT NOT NULL CHECK (length(tree) > 0),
      inputs_json TEXT NOT NULL CHECK (json_valid(inputs_json)),
      outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed')),
      results_json TEXT NOT NULL CHECK (json_valid(results_json) AND json_type(results_json) = 'array'),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX start_checks_input ON start_checks(project_id, component_id, tree);
    ${appendOnlySql("start_checks")}
    CREATE TABLE evidence_verdicts (
      evidence_id TEXT PRIMARY KEY REFERENCES evidence(id),
      verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'own_checks', 'start_checks')),
      start_checks_id TEXT REFERENCES start_checks(id),
      created_at INTEGER NOT NULL
    ) STRICT;
    ${appendOnlySql("evidence_verdicts")}
    ALTER TABLE evidence ADD COLUMN rerun INTEGER NOT NULL DEFAULT 0 CHECK (rerun IN (0, 1));
  `,
};
