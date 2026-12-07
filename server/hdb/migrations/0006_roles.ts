// P1-11: role tiers, bot roles, and the lead's constant selection with its
// backup list. A role names tiers (the pool's own labels), never a model;
// which models sit in a tier is the owner's pool edit.
//
// The seed is data: six roles, each placed by a tier's position in the
// pool's tier list at the time this runs (lowest, middle, highest), so it
// holds no tier name of its own and no engine, vendor or model (P1-02 rule;
// scripts/check-model-literals.mjs guards this file). Owner decisions behind
// it (owner-questions A3, question 17): strong lead and planning, mid-tier
// doing roles, cheap mechanical work; review roles on the middle tier with
// the top tier only for a high-risk brief; a verifier preferably on another
// vendor than the builder (phase-1-slices section 7, point 3).
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

type Position = "lowest" | "middle" | "highest";

interface SeedRole {
  roleId: string;
  defaultTier: Position;
  /** `all`, or every tier up to and including the default. */
  allowed: "all" | "up_to_default";
  /** Tiers above the default become high-risk-only. */
  highRiskAboveDefault: boolean;
  diversity: { differentFrom: string; level: "vendor"; required: boolean }[];
}

const SEED: readonly SeedRole[] = [
  { roleId: "lead", defaultTier: "highest", allowed: "all", highRiskAboveDefault: false, diversity: [] },
  { roleId: "planner", defaultTier: "highest", allowed: "all", highRiskAboveDefault: false, diversity: [] },
  { roleId: "builder", defaultTier: "middle", allowed: "all", highRiskAboveDefault: false, diversity: [] },
  { roleId: "designer", defaultTier: "middle", allowed: "all", highRiskAboveDefault: false, diversity: [] },
  { roleId: "verifier", defaultTier: "middle", allowed: "up_to_default", highRiskAboveDefault: true,
    diversity: [{ differentFrom: "builder", level: "vendor", required: false }] },
  { roleId: "mechanical", defaultTier: "lowest", allowed: "all", highRiskAboveDefault: false, diversity: [] },
];

function seed(db: DatabaseSync): void {
  const { tiers_json: tiersJson } = db.prepare("SELECT tiers_json FROM pool_meta WHERE id = 1").get() as { tiers_json: string };
  const tiers = JSON.parse(tiersJson) as string[];
  const index: Record<Position, number> = { lowest: 0, middle: Math.floor((tiers.length - 1) / 2), highest: tiers.length - 1 };
  const at = Date.now();
  const insert = db.prepare(`INSERT INTO role_policy (role_id, default_tier, allowed_tiers_json, high_risk_tiers_json, diversity_json,
    required_json, bots_set_by_owner, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '{}', 0, 'seed', ?, ?)`);
  for (const role of SEED) {
    const position = index[role.defaultTier];
    const allowed = role.allowed === "all" ? tiers : tiers.slice(0, position + 1);
    const highRisk = role.highRiskAboveDefault ? tiers.slice(position + 1) : [];
    insert.run(role.roleId, tiers[position]!, JSON.stringify(allowed), JSON.stringify(highRisk), JSON.stringify(role.diversity), at, at);
  }
}

export const migration0006Roles: HdbMigration = {
  number: 6,
  name: "0006_roles",
  sql: `
    CREATE TABLE role_policy (
      role_id TEXT PRIMARY KEY,
      default_tier TEXT NOT NULL,
      allowed_tiers_json TEXT NOT NULL CHECK (json_valid(allowed_tiers_json) AND json_type(allowed_tiers_json) = 'array'),
      high_risk_tiers_json TEXT NOT NULL CHECK (json_valid(high_risk_tiers_json) AND json_type(high_risk_tiers_json) = 'array'),
      diversity_json TEXT NOT NULL CHECK (json_valid(diversity_json) AND json_type(diversity_json) = 'array'),
      required_json TEXT NOT NULL CHECK (json_valid(required_json) AND json_type(required_json) = 'object'),
      bots_set_by_owner INTEGER NOT NULL CHECK (bots_set_by_owner IN (0, 1)),
      source TEXT NOT NULL CHECK (source IN ('seed', 'owner')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE bot_roles (
      role_id TEXT NOT NULL REFERENCES role_policy(role_id),
      bot_id TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (role_id, bot_id)
    ) STRICT;
    CREATE INDEX bot_roles_bot ON bot_roles(bot_id);
    CREATE TABLE lead_selection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      selection_json TEXT CHECK (selection_json IS NULL OR json_valid(selection_json)),
      backups_json TEXT NOT NULL CHECK (json_valid(backups_json) AND json_type(backups_json) = 'array'),
      updated_at INTEGER
    ) STRICT;
    INSERT INTO lead_selection (id, selection_json, backups_json, updated_at) VALUES (1, NULL, '[]', NULL);
  `,
  data: seed,
};
