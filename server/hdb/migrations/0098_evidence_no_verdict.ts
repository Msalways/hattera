// A check command's exit code says nothing about work that changed what the
// command runs or expects (`own_checks`, server/workspaces/check-own.ts), nor
// about a commit when the work copy held more than it (`uncommitted`). Its
// evidence row says so here, for whoever reads the row and not the result it
// belongs to. Nobody looked before this, so an older row says nothing.
//
// Number 0098: after 0097.
import type { HdbMigration } from "../migrate.ts";

export const migration0098EvidenceNoVerdict: HdbMigration = {
  number: 98,
  name: "0098_evidence_no_verdict",
  sql: `
    ALTER TABLE evidence ADD COLUMN no_verdict TEXT CHECK (no_verdict IN ('own_checks', 'uncommitted'));
  `,
};
