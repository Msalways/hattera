// C8 (rnd/code-workspace.md): Hattera's own merge job holds the integration
// workspace's writer lease while it merges finished slices (`integrate`).
//
// The lease is the merge lock (P2-20), and invariant 8 allows one writer: a
// run, the owner, or now `merge`, Hattera's merge job. The job is not a run
// (no model, no engine, no thread), so it is not dressed up as one: its
// holder row names the job (`job_id`, a ulid per integrate call) and nothing
// else. A merge holder has no expiry (it ends with its call, or a restart
// clears it at boot after the worktree is put back) and never pauses a run.
// Its history rows are `merge:<job id>`.
//
// SQLite cannot change a CHECK, so both tables are rebuilt with their rows,
// indexes and (for the events) the append-only triggers. Nothing references
// either table, so dropping them breaks no foreign key.
//
// Number 0079: after 0078.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0079MergeLeaseHolder: HdbMigration = {
  number: 79,
  name: "0079_merge_lease_holder",
  sql: `
    CREATE TABLE workspace_lease_holders_next (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
      holder_kind TEXT NOT NULL CHECK (holder_kind IN ('run', 'owner', 'merge')),
      run_id TEXT REFERENCES runs(id),
      since INTEGER NOT NULL,
      expires_at INTEGER,
      paused_run_id TEXT REFERENCES runs(id),
      job_id TEXT,
      CHECK ((holder_kind = 'run') = (run_id IS NOT NULL)),
      CHECK ((holder_kind = 'merge') = (job_id IS NOT NULL)),
      CHECK (holder_kind = 'run' OR expires_at IS NULL),
      CHECK (paused_run_id IS NULL OR holder_kind = 'owner')
    ) STRICT;
    INSERT INTO workspace_lease_holders_next (workspace_id, holder_kind, run_id, since, expires_at, paused_run_id, job_id)
      SELECT workspace_id, holder_kind, run_id, since, expires_at, paused_run_id, NULL FROM workspace_lease_holders;
    DROP TABLE workspace_lease_holders;
    ALTER TABLE workspace_lease_holders_next RENAME TO workspace_lease_holders;
    CREATE UNIQUE INDEX workspace_lease_holders_run ON workspace_lease_holders(run_id) WHERE run_id IS NOT NULL;
    CREATE INDEX workspace_lease_holders_paused ON workspace_lease_holders(paused_run_id) WHERE paused_run_id IS NOT NULL;

    CREATE TABLE workspace_lease_events_next (
      id INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      event TEXT NOT NULL CHECK (event IN ('granted', 'queued', 'released', 'expired', 'reclaimed', 'left_queue', 'owner_took', 'owner_released', 'renewed')),
      holder TEXT NOT NULL CHECK (holder = 'owner' OR holder GLOB 'run:?*' OR holder GLOB 'merge:?*'),
      reason TEXT,
      at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO workspace_lease_events_next (id, workspace_id, event, holder, reason, at)
      SELECT id, workspace_id, event, holder, reason, at FROM workspace_lease_events;
    DROP TABLE workspace_lease_events;
    ALTER TABLE workspace_lease_events_next RENAME TO workspace_lease_events;
    CREATE INDEX workspace_lease_events_workspace ON workspace_lease_events(workspace_id, id);
    ${appendOnlySql("workspace_lease_events")}
  `,
};
