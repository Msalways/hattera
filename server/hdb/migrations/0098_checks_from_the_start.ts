// A check says something about work only when the work could not change it
// (server/workspaces/check-own.ts).
//
// - `run_starts`: the commit each run began at in a work copy, as Hattera read
//   it before the run's engine started. What a run's work is measured from
//   (work-base.ts) is read here, never from a ref. Written once for a run.
// - `evidence.no_verdict`: why a command's exit code says nothing about the
//   commit: the work changed its checks (`own_checks`), it does not pass the
//   ones it started with (`start_checks`), or the work copy held more than the
//   commit (`uncommitted`). An older row says nothing.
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
    ALTER TABLE evidence ADD COLUMN no_verdict TEXT CHECK (no_verdict IN ('own_checks', 'start_checks', 'uncommitted'));
    ALTER TABLE evidence ADD COLUMN rerun INTEGER NOT NULL DEFAULT 0 CHECK (rerun IN (0, 1));
  `,
};
