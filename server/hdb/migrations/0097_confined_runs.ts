// Hattera's own runs of a project's commands in a sandbox (server/workspaces/
// sandbox.ts). The setting is the component's, beside its commands: off for
// every component there is, and then what its setup may reach. An evidence
// row says whether its command ran confined; no row from before this did.
//
// Number 0097: after 0096.
import type { HdbMigration } from "../migrate.ts";

export const migration0097ConfinedRuns: HdbMigration = {
  number: 97,
  name: "0097_confined_runs",
  sql: `
    ALTER TABLE project_components ADD COLUMN sandbox_on INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_on IN (0, 1));
    ALTER TABLE project_components ADD COLUMN setup_network TEXT NOT NULL DEFAULT 'none' CHECK (setup_network IN ('none', 'open'));
    ALTER TABLE evidence ADD COLUMN confined INTEGER NOT NULL DEFAULT 0 CHECK (confined IN (0, 1));
  `,
};
