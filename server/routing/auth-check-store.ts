// What Hattera's sign-in checks showed, per model of an engine instance
// (model facts, rule 3; migration 0035). A check that got an answer (signed
// in or refused) is what routing reads beside the runs' own outcomes
// (model-auth.ts); a check that could not tell changes only the last check
// the pool page shows, never that answer.
import type { DatabaseSync } from "node:sqlite";

import type { AuthCheckOutcome, ModelAuthCheck } from "../../shared/routing.ts";
import type { AuthCheckRecord, ModelRef } from "./model-auth.ts";

export interface AuthCheckStore {
  get(key: ModelRef): AuthCheckRecord | null;
  /** Every model's record, for routing to read with the runs. */
  list(): AuthCheckRecord[];
  record(key: ModelRef, check: ModelAuthCheck): AuthCheckRecord;
}

interface Row {
  instance_id: string;
  model: string;
  observed: "signed-in" | "refused" | null;
  observed_at: number | null;
  last_outcome: AuthCheckOutcome;
  last_detail: string;
  last_at: number;
  last_automatic: number;
}

const COLUMNS = "instance_id, model, observed, observed_at, last_outcome, last_detail, last_at, last_automatic";

const recordOf = (row: Row): AuthCheckRecord => ({
  instanceId: row.instance_id,
  model: row.model,
  observed: row.observed !== null && row.observed_at !== null ? { outcome: row.observed, at: row.observed_at } : null,
  last: { outcome: row.last_outcome, detail: row.last_detail, checkedAt: row.last_at, automatic: row.last_automatic === 1 },
});

export interface AuthCheckStoreOptions {
  /** A check's result was recorded. */
  written?(): void;
}

export function createAuthCheckStore(db: DatabaseSync, options: AuthCheckStoreOptions = {}): AuthCheckStore {
  const get = (key: ModelRef): AuthCheckRecord | null => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM model_auth_checks WHERE instance_id = ? AND model = ?`).get(key.instanceId, key.model) as Row | undefined;
    return row ? recordOf(row) : null;
  };
  return {
    get,
    list() {
      return (db.prepare(`SELECT ${COLUMNS} FROM model_auth_checks ORDER BY instance_id, model`).all() as unknown as Row[]).map(recordOf);
    },
    record(key, check) {
      const answered = check.outcome === "error" ? null : check.outcome;
      db.prepare(`INSERT INTO model_auth_checks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (instance_id, model) DO UPDATE SET
          observed = COALESCE(excluded.observed, observed), observed_at = COALESCE(excluded.observed_at, observed_at),
          last_outcome = excluded.last_outcome, last_detail = excluded.last_detail,
          last_at = excluded.last_at, last_automatic = excluded.last_automatic`)
        .run(key.instanceId, key.model, answered, answered === null ? null : check.checkedAt,
          check.outcome, check.detail, check.checkedAt, check.automatic ? 1 : 0);
      options.written?.();
      return get(key)!;
    },
  };
}
