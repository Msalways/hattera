// A3: a workspace records the root it was made under. The default root moved
// out of Hattera's data folder (server/workspaces/root.ts), and a workspace
// keeps its folder: one made before this has no root stored (NULL) and
// lives under the root of that time (legacyWorkspaceRoot), one made after
// stores the root in force when it was made. Nothing is moved.
//
// Number 0089: 0087 and 0088 are taken on other branches.
import type { HdbMigration } from "../migrate.ts";

export const migration0089WorkspaceRoot: HdbMigration = {
  number: 89,
  name: "0089_workspace_root",
  sql: `
    ALTER TABLE workspaces ADD COLUMN root TEXT CHECK (root IS NULL OR length(root) > 0);
  `,
};
