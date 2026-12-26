// The owner's yes to spending money, by itself (server/routing/billing.ts,
// pool.ts). Until now admitting a model to the pool was the only yes an
// account that charges per use ever got.
//
// - `account_money`: one row per account. `billing` is how it was paid for
//   when its engine last said, for the times the engine gives no answer;
//   `yes_at` is when the owner said yes to the whole account.
// - `model_money_yes`: the models the owner had admitted one by one before
//   accounts had a yes. Each counts for that model alone, and only where its
//   account needs a yes at all. Nothing is added to it later.
import type { HdbMigration } from "../migrate.ts";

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
      PRIMARY KEY (instance_id, model, variant)
    ) STRICT;
    INSERT INTO model_money_yes (instance_id, model, variant, admitted_at)
      SELECT instance_id, model, variant, updated_at FROM pool_entries WHERE status = 'in_pool';
  `,
};
