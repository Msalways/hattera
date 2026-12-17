// P2-18: the core workspace record and its writer lease.
//
// The core knows nothing about git: `kind` is a pack's string (P2-19 adds
// `git_worktree`), and `path_rel` is relative to the place's workspace root,
// never absolute (invariant 10; only path_registry holds absolute paths).
//
// One writer at a time (invariant 8): workspace_lease_holders has at most one
// row per workspace, held by a run or by the owner. A run the owner took the
// lease from is kept as `paused_run_id` and gets the lease back first when
// the owner releases it. Runs that asked while the lease was held wait in
// workspace_lease_waiters, oldest first; a run waits on one workspace at a
// time. workspace_lease_events is the append-only history of every take,
// wait, release, expiry and owner action.
//
// Number 0068: lane W's range (rnd/finish-plan.md section 3.5).
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0068Workspaces: HdbMigration = {
  number: 68,
  name: "0068_workspaces",
  sql: `
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (length(kind) > 0),
      purpose TEXT NOT NULL CHECK (purpose IN ('slice', 'integration', 'review', 'scratch')),
      branch TEXT,
      base_ref TEXT,
      base_sha TEXT,
      head_sha TEXT,
      state TEXT NOT NULL CHECK (state IN ('creating', 'setting-up', 'setup-failed', 'ready', 'active', 'idle', 'queued-for-merge', 'merging',
        'merged', 'archived', 'kept', 'removed', 'failed')),
      state_reason TEXT,
      path_rel TEXT NOT NULL CHECK (length(path_rel) > 0 AND substr(path_rel, 1, 1) NOT IN ('/', '\\') AND path_rel NOT GLOB '[A-Za-z]:*'
        AND path_rel NOT GLOB '*..*'),
      place_id TEXT NOT NULL,
      slice_key TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id, component_id) REFERENCES project_components(project_id, component_id),
      UNIQUE (place_id, path_rel)
    ) STRICT;
    CREATE INDEX workspaces_project ON workspaces(project_id, component_id, state);
    CREATE TABLE workspace_lease_holders (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
      holder_kind TEXT NOT NULL CHECK (holder_kind IN ('run', 'owner')),
      run_id TEXT REFERENCES runs(id),
      since INTEGER NOT NULL,
      expires_at INTEGER,
      paused_run_id TEXT REFERENCES runs(id),
      CHECK ((holder_kind = 'run') = (run_id IS NOT NULL)),
      CHECK (holder_kind = 'run' OR expires_at IS NULL),
      CHECK (paused_run_id IS NULL OR holder_kind = 'owner')
    ) STRICT;
    CREATE UNIQUE INDEX workspace_lease_holders_run ON workspace_lease_holders(run_id) WHERE run_id IS NOT NULL;
    CREATE INDEX workspace_lease_holders_paused ON workspace_lease_holders(paused_run_id) WHERE paused_run_id IS NOT NULL;
    CREATE TABLE workspace_lease_waiters (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
      since INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, run_id)
    ) STRICT;
    CREATE INDEX workspace_lease_waiters_order ON workspace_lease_waiters(workspace_id, seq);
    CREATE TABLE workspace_lease_events (
      id INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      event TEXT NOT NULL CHECK (event IN ('granted', 'queued', 'released', 'expired', 'reclaimed', 'left_queue', 'owner_took', 'owner_released', 'renewed')),
      holder TEXT NOT NULL CHECK (holder = 'owner' OR holder GLOB 'run:?*'),
      reason TEXT,
      at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX workspace_lease_events_workspace ON workspace_lease_events(workspace_id, id);
    ${appendOnlySql("workspace_lease_events")}
  `,
};
