// K-04 (knowledge-slices, owner decision 2 of 2026-12-15): knowledge work,
// fact extraction and enrichment, runs on the cheapest capable model in the
// owner's pool, chosen by the router, never on the conversation's own engine
// unless the router ranks it first.
//
// The `knowledge` role is data, like the seed roles of 0006 and the general
// role of 0013: its default tier is the pool's lowest by position when this
// runs, it may run on every tier (the owner may narrow that like any role),
// it does no code work (writer class `none`), and its runs are one
// tool-free text call with no session (`required.oneShot`), so an engine
// that cannot make that call is excluded as `no-one-shot`. It names no
// model, engine or vendor (scripts/check-model-literals.mjs guards this
// file). An owner role already named `knowledge` is kept as it is.
//
// Number 0050: reserved for K-04 in rnd/knowledge-slices.md section 0.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const KNOWLEDGE_ROLE_ID = "knowledge";

function seedKnowledgeRole(db: DatabaseSync): void {
  const { tiers_json: tiersJson } = db.prepare("SELECT tiers_json FROM pool_meta WHERE id = 1").get() as { tiers_json: string };
  const tiers = JSON.parse(tiersJson) as string[];
  const at = Date.now();
  db.prepare(`INSERT OR IGNORE INTO role_policy (role_id, default_tier, allowed_tiers_json, high_risk_tiers_json, diversity_json,
    required_json, bots_set_by_owner, source, created_at, updated_at, writer_class) VALUES (?, ?, ?, '[]', '[]', ?, 0, 'seed', ?, ?, 'none')`)
    .run(KNOWLEDGE_ROLE_ID, tiers[0]!, JSON.stringify(tiers), JSON.stringify({ oneShot: true }), at, at);
}

export const migration0050KnowledgeRole: HdbMigration = {
  number: 50,
  name: "0050_knowledge_role",
  sql: "",
  data: seedKnowledgeRole,
};
