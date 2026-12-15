// S1 routing: how many candidates the lead reads in route_preview (top N by
// rank). The owner sets it; 12 until then. 0032 is the next free number
// after 0031.
import type { HdbMigration } from "../migrate.ts";

export const migration0032LeadListCap: HdbMigration = {
  number: 32,
  name: "0032_lead_list_cap",
  sql: `
    ALTER TABLE pool_meta ADD COLUMN lead_list_cap INTEGER NOT NULL DEFAULT 12 CHECK (lead_list_cap BETWEEN 1 AND 50);
  `,
};
