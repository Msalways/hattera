// P2-08: one row per engine turn inside a run (run-lifecycle summary 1 and
// 4). A run is one or more turns; crash recovery (P2-11) reads whether the
// cut turn made progress, and usage belongs to the turn. A segment is
// written before its turn is dispatched (write before act) and ended when
// the run leaves running or starts its next turn. At most one segment per
// run runs at a time, so a recovered turn can never run beside the one it
// replaces.
//
// `instance_id` and `model_requested` copy the run's frozen selection: a
// run's segments never change model (a model change is a new run).
// `account_ref` is the account whose quota the turn spends; today that is
// the engine instance (0005_quota keys accounts by instance id).
// `engine_ref` is the engine's own handle for the turn's session. It is
// opaque: only server/drivers/ may read it (segments.test.ts checks).
import type { HdbMigration } from "../migrate.ts";

export const migration0059RunSegments: HdbMigration = {
  number: 59,
  name: "0059_run_segments",
  sql: `
    CREATE TABLE run_segments (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      seq INTEGER NOT NULL CHECK (seq >= 1),
      reason TEXT NOT NULL CHECK (reason IN ('initial', 'continuation', 'resume', 'wake', 'recovery', 'rerun_after_restart')),
      instance_id TEXT NOT NULL,
      account_ref TEXT,
      model_requested TEXT NOT NULL,
      model_actual TEXT,
      actual_source TEXT NOT NULL DEFAULT 'unknown' CHECK (actual_source IN ('engine_reported', 'switch_acknowledged', 'unknown')),
      engine_ref TEXT,
      tool_calls INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls >= 0),
      files_touched INTEGER NOT NULL DEFAULT 0 CHECK (files_touched >= 0),
      status TEXT NOT NULL CHECK (status IN ('running', 'ended', 'interrupted')),
      stop_reason TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      boot_id TEXT NOT NULL REFERENCES boots(id),
      CHECK ((actual_source = 'unknown') = (model_actual IS NULL)),
      CHECK ((status = 'running') = (ended_at IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX run_segments_run_seq ON run_segments(run_id, seq);
    CREATE UNIQUE INDEX run_segments_open ON run_segments(run_id) WHERE status = 'running';
    CREATE INDEX run_segments_running ON run_segments(status, boot_id) WHERE status = 'running';
  `,
};
