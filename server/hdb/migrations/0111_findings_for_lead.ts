// review_findings.for_lead: what a check found that no rework can put right, so
// the lead decides it (server/routing/decisions.ts FOR_LEAD). `unclear`: the
// brief can be read two ways and the work does one of them. `outside`: a recheck
// noticed it, and it is not what the recheck was for. Null for what the worker
// has to fix, and on rows from before this.
import type { HdbMigration } from "../migrate.ts";

export const migration0111FindingsForLead: HdbMigration = {
  number: 111,
  name: "0111_findings_for_lead",
  additive: true,
  sql: `
    ALTER TABLE review_findings ADD COLUMN for_lead TEXT CHECK (for_lead IS NULL OR for_lead IN ('unclear', 'outside'));
  `,
};
