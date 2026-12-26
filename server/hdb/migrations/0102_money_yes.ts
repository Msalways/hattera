// The owner's yes to spending money, by itself (server/routing/billing.ts,
// pool.ts). Until now admitting a model to the pool was the only yes an
// account that charges per use ever got.
//
// - `account_money`: one row per account. `billing` is how it was paid for
//   when its engine last said, for the times the engine gives no answer;
//   `yes_at` is when the owner said yes to the whole account.
// - `model_money_yes`: the models that ran before accounts had a yes: those
//   the owner had admitted one by one, and what conversations, rooms and the
//   lead were set to. Each counts for that model alone, and only where its
//   account needs a yes at all. One the owner had removed gets none, also
//   where something still names it. The bots' own models are not in this
//   database: `pool_meta.own_models_yes_at` says when they were added, once
//   (pool.ts keepOwnModels). Nothing is added to it later. `was_set`: it was
//   set somewhere, so it counts also when it was never admitted.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

type Selection = { instanceId?: unknown; model?: unknown; variant?: unknown };

function keepWhatRuns(db: DatabaseSync): void {
  const selections = (sql: string) => (db.prepare(sql).all() as { json: string | null }[]).flatMap(({ json }) => (json === null ? [] : [JSON.parse(json) as Selection | Selection[]].flat()));
  const add = db.prepare(`INSERT INTO model_money_yes (instance_id, model, variant, admitted_at, was_set) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (instance_id, model, variant) DO UPDATE SET was_set = 1`);
  const removed = db.prepare("SELECT 1 FROM pool_entries WHERE instance_id = ? AND model = ? AND variant = ? AND status = 'removed_by_owner'");
  const at = Date.now();
  for (const { instanceId, model, variant } of [
    ...selections("SELECT DISTINCT selection_json AS json FROM thread_selections"), ...selections("SELECT DISTINCT selection_json AS json FROM room_thread_overrides"),
    ...selections("SELECT selection_json AS json FROM lead_selection"), ...selections("SELECT backups_json AS json FROM lead_selection"),
  ]) {
    if (typeof instanceId !== "string" || typeof model !== "string") continue;
    const key = [instanceId, model, typeof variant === "string" ? variant : ""] as const;
    if (!removed.get(...key)) add.run(...key, at);
  }
}

export const migration0102MoneyYes: HdbMigration = {
  number: 102,
  name: "0102_money_yes",
  sql: `
    CREATE TABLE account_money (
      instance_id TEXT PRIMARY KEY,
      billing TEXT CHECK (billing IN ('subscription', 'free', 'per-use')),
      yes_at INTEGER
    ) STRICT;
    CREATE TABLE model_money_yes (
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      variant TEXT NOT NULL,
      admitted_at INTEGER NOT NULL,
      was_set INTEGER NOT NULL DEFAULT 0 CHECK (was_set IN (0, 1)),
      PRIMARY KEY (instance_id, model, variant)
    ) STRICT;
    INSERT INTO model_money_yes (instance_id, model, variant, admitted_at)
      SELECT instance_id, model, variant, updated_at FROM pool_entries WHERE status = 'in_pool';
    ALTER TABLE pool_meta ADD COLUMN own_models_yes_at INTEGER;
  `,
  data: keepWhatRuns,
};
