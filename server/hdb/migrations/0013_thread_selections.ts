// A6 (owner-questions A5, 2026-12-08): every session gets its own model.
//
// thread_selections: the frozen selection of one bot in one thread, for the
// sessions no run holds: a person's direct chat with a bot, and a bot's group
// turns with no owner override and no lead ask. One row per thread and bot.
// The router writes a row once, at the bot's first turn in the thread
// (source `router`, with its route decision); after that only the owner's
// switch replaces it (source `person`). Every write is also one ModelChange
// of scope `thread` (scope id `botId/threadId`), which is the history.
//
// The general role: what a bot that serves no role routes as. Data, like the
// six seed roles of 0006: its default tier is the pool's middle tier (the
// standard one) by position when this runs, it may run on every tier, and it
// names no model, engine or vendor. An owner role already named `general`
// is kept as it is.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const GENERAL_ROLE_ID = "general";

function seedGeneralRole(db: DatabaseSync): void {
  const { tiers_json: tiersJson } = db.prepare("SELECT tiers_json FROM pool_meta WHERE id = 1").get() as { tiers_json: string };
  const tiers = JSON.parse(tiersJson) as string[];
  const standard = tiers[Math.floor((tiers.length - 1) / 2)]!;
  const at = Date.now();
  db.prepare(`INSERT OR IGNORE INTO role_policy (role_id, default_tier, allowed_tiers_json, high_risk_tiers_json, diversity_json,
    required_json, bots_set_by_owner, source, created_at, updated_at) VALUES (?, ?, ?, '[]', '[]', '{}', 0, 'seed', ?, ?)`)
    .run(GENERAL_ROLE_ID, standard, JSON.stringify(tiers), at, at);
}

export const migration0013ThreadSelections: HdbMigration = {
  number: 13,
  name: "0013_thread_selections",
  sql: `
    CREATE TABLE thread_selections (
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      selection_json TEXT NOT NULL CHECK (json_valid(selection_json) AND json_type(selection_json) = 'object'),
      source TEXT NOT NULL CHECK (source IN ('router', 'person')),
      route_decision_id TEXT REFERENCES route_decisions(id),
      set_by TEXT NOT NULL,
      set_at INTEGER NOT NULL,
      CHECK (source = 'person' OR route_decision_id IS NOT NULL),
      PRIMARY KEY (thread_id, bot_id)
    ) STRICT;
    CREATE INDEX thread_selections_bot ON thread_selections(bot_id);
  `,
  data: seedGeneralRole,
};
