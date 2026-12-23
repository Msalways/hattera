// The rounds of test commands Hattera ran for a run (0094), each kept as
// what it showed on one commit: append-only, latest wins. An evidence row
// says how one command ended, but not which command it was, whether a filter
// narrowed it, or whether the files it ran on were the commit's own; a round
// is recorded only when that is known (check-gate.ts), so a result taken
// later, also after a restart, can say what the latest round showed.
import type { DatabaseSync } from "node:sqlite";

import type { CheckRoundState } from "../../shared/check-state.ts";
import { ulid } from "../hdb/ulid.ts";

export interface CheckRounds {
  record(runId: string, workspaceId: string, state: CheckRoundState & { sha: string }): void;
  /** The run's latest round on that commit, or null. */
  latest(runId: string, sha: string): CheckRoundState | null;
}

export function createCheckRounds(db: DatabaseSync, now: () => number = Date.now): CheckRounds {
  return {
    record(runId, workspaceId, state) {
      const at = now();
      db.prepare("INSERT INTO check_rounds (id, run_id, workspace_id, sha, state_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(ulid(at), runId, workspaceId, state.sha, JSON.stringify(state), at);
    },
    latest(runId, sha) {
      const row = db.prepare("SELECT state_json FROM check_rounds WHERE run_id = ? AND sha = ? ORDER BY rowid DESC LIMIT 1").get(runId, sha) as { state_json: string } | undefined;
      return row ? JSON.parse(row.state_json) as CheckRoundState : null;
    },
  };
}
