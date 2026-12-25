// A check command that exits clean says nothing about work that changed what
// the command runs or expects (server/workspaces/check-own.ts). Its evidence
// row says so here, for whoever reads the row and not the result it belongs
// to. Nobody looked before this, so an older row says 0.
//
// Number 0098: after 0097.
import type { HdbMigration } from "../migrate.ts";

export const migration0098EvidenceOwnChecks: HdbMigration = {
  number: 98,
  name: "0098_evidence_own_checks",
  sql: `
    ALTER TABLE evidence ADD COLUMN own_checks INTEGER NOT NULL DEFAULT 0 CHECK (own_checks IN (0, 1));
  `,
};
