// P2-22: evidence for project commands Hattera runs in a workspace
// (`run_checks`, and the tests it runs itself before it takes a "done"), and
// two timer kinds lane W needs. Number 0070: lane W's last number
// (rnd/finish-plan.md section 3.1; 0069 went to P2-21).
//
// - `blobs`: the index of content-addressed files under the data folder
//   (server/workspaces/blobs.ts), one row per sha256. A blob's file is
//   removed by retention (Q60: 30 days or 5 GB per project) and the row
//   keeps `pruned_at`; never while a live run's evidence names it.
// - `evidence`: one append-only row per command run: which run and
//   workspace, at which commit, which kind of command, how it ended, how
//   long it took, and the blob holding its full output. A ledger (the two
//   append-only triggers), so a restore carries it forward (P2-15).
// - timers: `workspace_janitor` (the janitor's daily report, P2-21) and
//   `evidence_prune` (blob retention). SQLite cannot change a CHECK, so the
//   table is rebuilt with its rows and indexes.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0070Evidence: HdbMigration = {
  number: 70,
  name: "0070_evidence",
  sql: `
    CREATE TABLE timers_next (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('run_resume', 'lead_switch_back', 'lease_expiry', 'capacity_recheck', 'outbox_retry', 'backup', 'workspace_janitor', 'evidence_prune')),
      ref TEXT NOT NULL CHECK (length(ref) > 0),
      due_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled')),
      fired_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at INTEGER NOT NULL,
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      CHECK ((state = 'fired') = (fired_at IS NOT NULL))
    ) STRICT;
    INSERT INTO timers_next (id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json)
      SELECT id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json FROM timers;
    DROP TABLE timers;
    ALTER TABLE timers_next RENAME TO timers;
    CREATE INDEX timers_due ON timers(due_at, id) WHERE state = 'pending';
    CREATE UNIQUE INDEX timers_one_pending ON timers(kind, ref) WHERE state = 'pending';
    CREATE INDEX timers_ref ON timers(ref, kind);

    CREATE TABLE blobs (
      sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
      size INTEGER NOT NULL CHECK (size >= 0),
      created_at INTEGER NOT NULL,
      pruned_at INTEGER
    ) STRICT;

    CREATE TABLE evidence (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      project_id TEXT NOT NULL,
      sha TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('command')),
      command_kind TEXT NOT NULL CHECK (command_kind IN ('build', 'test', 'lint', 'typecheck', 'check')),
      exit_code INTEGER,
      timed_out INTEGER NOT NULL DEFAULT 0 CHECK (timed_out IN (0, 1)),
      duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
      blob_sha TEXT NOT NULL REFERENCES blobs(sha256),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX evidence_run ON evidence(run_id);
    CREATE INDEX evidence_workspace ON evidence(workspace_id, created_at);
    CREATE INDEX evidence_blob ON evidence(blob_sha);
    ${appendOnlySql("evidence")}
  `,
};
