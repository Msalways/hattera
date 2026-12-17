// P2-21: who made a workspace. `hattera` for the worktrees Hattera creates;
// `adopted` for a worktree that existed on disk before the store knew it and
// that the owner told the janitor to adopt (code-workspace section 5). An
// adopted workspace is handled like any other; the column says where it
// came from.
//
// Number 0069: lane W's range (rnd/finish-plan.md section 3.5). P2-22 moves
// to 0070.
import type { HdbMigration } from "../migrate.ts";

export const migration0069WorkspaceAuthority: HdbMigration = {
  number: 69,
  name: "0069_workspace_authority",
  sql: `
    ALTER TABLE workspaces ADD COLUMN authority TEXT NOT NULL DEFAULT 'hattera' CHECK (authority IN ('hattera', 'adopted'));
  `,
};
