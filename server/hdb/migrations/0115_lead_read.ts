// Work that the lead reads instead of a second bot (routing/assurance.ts
// leadReads). runs.lead_read: 'due' from the moment its report is given to the
// lead; 'sent_back' when the lead had it done again because it was not what was
// asked; 'approved' when it had to say that the work is right, because the work
// changed tests that judge it. Null: nobody asked the lead to read it. Work it took stays 'due' and
// is known by its merge (merged_at). Kept with the run, so that what the lead
// found counts like what a checker found.
import type { HdbMigration } from "../migrate.ts";

export const migration0115LeadRead: HdbMigration = {
  number: 115,
  name: "0115_lead_read",
  additive: true,
  sql: `
    ALTER TABLE runs ADD COLUMN lead_read TEXT CHECK (lead_read IN ('due', 'sent_back', 'approved'));
  `,
};
