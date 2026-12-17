// P2-16: RoleDefinition v1. A role's definition is versioned and append-only:
// what its runs do to code (writer class, from 0029), whether it may
// delegate, and the name of the result shape its runs return. The routing
// part (tiers, diversity, bots) stays in role_policy. The current definition
// is the highest version; an edit writes a new version, and a run records the
// version it started with in runs.role_version, so an edit applies from the
// next run (D-6).
//
// Carried over as data: every role already in role_policy becomes version 1
// with the writer class 0029 (or the owner, or a later seed) gave it, so
// nothing about routing changes. Only the lead may delegate. Phase 2 has one
// result shape, `submit_result`'s. Then role_policy.writer_class is dropped,
// so the class has one home. No engine, vendor or model is named here
// (scripts/check-model-literals.mjs guards this file).
//
// runs.role_version is added only when the runs table does not have it yet:
// P2-07 (lane R) rebuilds runs with the same column, and whichever lands
// first adds it.
//
// Number 0066: lane W's range (rnd/finish-plan.md section 3.5).
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

const DELEGATING_ROLES: ReadonlySet<string> = new Set(["lead"]);
const OUTPUT_SCHEMA = "submit_result";

function carryOver(db: DatabaseSync): void {
  const roles = db.prepare("SELECT role_id, writer_class, source FROM role_policy ORDER BY role_id").all() as
    { role_id: string; writer_class: string; source: "seed" | "owner" }[];
  const at = Date.now();
  const insert = db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, created_at, created_by)
    VALUES (?, 1, ?, ?, ?, ?, ?)`);
  for (const role of roles) insert.run(role.role_id, role.writer_class, DELEGATING_ROLES.has(role.role_id) ? 1 : 0, OUTPUT_SCHEMA, at, role.source);
  db.exec("ALTER TABLE role_policy DROP COLUMN writer_class");
  const runColumns = (db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((column) => column.name);
  if (!runColumns.includes("role_version")) {
    db.exec("ALTER TABLE runs ADD COLUMN role_version INTEGER CHECK (role_version IS NULL OR (role_version >= 1 AND role_id IS NOT NULL))");
  }
}

export const migration0066RoleDefinitions: HdbMigration = {
  number: 66,
  name: "0066_role_definitions",
  sql: `
    CREATE TABLE role_definitions (
      role_id TEXT NOT NULL REFERENCES role_policy(role_id),
      version INTEGER NOT NULL CHECK (version >= 1),
      writer_class TEXT NOT NULL CHECK (writer_class IN ('writer', 'reader', 'none')),
      may_delegate INTEGER NOT NULL CHECK (may_delegate IN (0, 1)),
      output_schema TEXT NOT NULL CHECK (output_schema IN ('${OUTPUT_SCHEMA}')),
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL CHECK (created_by IN ('seed', 'owner')),
      PRIMARY KEY (role_id, version)
    ) STRICT;
    ${appendOnlySql("role_definitions")}
  `,
  data: carryOver,
};
