// A check command that takes the changed files is not run when none is left
// for it (server/workspaces/checks.ts). Its evidence row is kept, and says so
// here: a row with no exit code would otherwise read as a command that
// failed to start. Every row from before this is a command that ran.
import type { HdbMigration } from "../migrate.ts";

export const migration0093EvidenceRan: HdbMigration = {
  number: 93,
  name: "0093_evidence_ran",
  sql: `
    ALTER TABLE evidence ADD COLUMN ran INTEGER NOT NULL DEFAULT 1 CHECK (ran IN (0, 1));
  `,
};
