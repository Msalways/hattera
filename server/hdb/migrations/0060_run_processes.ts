// P2-09: every engine child Hattera spawns, so that after a hard crash the
// next boot can stop the ones still running (run-lifecycle summary 6, plan
// section 7). Engine children run in their own process group, so they
// outlive a killed server, holding quota and possibly writing files.
//
// A row is written when the child is spawned (`live`), before spawnCli
// returns, and becomes `exited` when it exits. At boot, before anything
// resumes, an earlier boot's `live` row whose process still matches on pid
// AND OS start time AND executable is stopped (`reaped`); any other becomes
// `gone`. Never pid alone: a recycled pid is someone else's process.
// `os_start_time` and `exe` are read from the operating system just after
// the spawn; a row still without them cannot be matched, so it is never
// signalled.
//
// `session_key` is the thread the driver spawned for, when it said; the run
// and its segment are the live run on that session at spawn time. A spawn
// no run owns (a 1:1 chat, an install, a probe) has neither and is swept
// the same way.
import type { HdbMigration } from "../migrate.ts";

export const migration0060RunProcesses: HdbMigration = {
  number: 60,
  name: "0060_run_processes",
  sql: `
    CREATE TABLE run_processes (
      id TEXT PRIMARY KEY,
      segment_id TEXT REFERENCES run_segments(id),
      run_id TEXT REFERENCES runs(id),
      session_key TEXT,
      pid INTEGER NOT NULL CHECK (pid > 0),
      pgid INTEGER CHECK (pgid > 0),
      os_start_time TEXT,
      exe TEXT,
      boot_id TEXT NOT NULL REFERENCES boots(id),
      state TEXT NOT NULL CHECK (state IN ('live', 'exited', 'reaped', 'gone')),
      exit_code INTEGER,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      CHECK ((state = 'live') = (ended_at IS NULL)),
      CHECK (segment_id IS NULL OR run_id IS NOT NULL)
    ) STRICT;
    CREATE INDEX run_processes_live ON run_processes(boot_id) WHERE state = 'live';
    CREATE INDEX run_processes_run ON run_processes(run_id, state);
    CREATE INDEX run_processes_segment ON run_processes(segment_id);
  `,
};
