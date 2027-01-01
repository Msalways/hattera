// Work that the lead reads instead of a second bot (routing/assurance.ts
// leadReads). runs.lead_read: 'due' from the moment its report is given to the
// lead; 'sent_back' when the lead had it done again because it was not what was
// asked. Null: nobody asked the lead to read it. Work it took stays 'due' and
// is known by its merge (merged_at). lead_read_at: since when. Kept with the run, so that what the lead
// found counts like what a checker found.
import type { HdbMigration } from "../migrate.ts";

export const migration0115LeadRead: HdbMigration = {
  number: 115,
  name: "0115_lead_read",
  additive: true,
  sql: `
    ALTER TABLE runs ADD COLUMN lead_read TEXT CHECK (lead_read IN ('due', 'sent_back'));
    ALTER TABLE runs ADD COLUMN lead_read_at INTEGER;
  `,
};
