// Memory fix P8: least-privilege defaults for what a bot's memory reads.
//
// The role recipes (0053, 0072, 0076) are only the default of a bot the
// owner has not set (bot_knowledge_access); this changes the defaults and
// leaves every explicit grant as the owner set it.
//
// - Dev roles (planner, builder, designer, verifier, mechanical) read their
//   project, their role and their run only: work preferences go, as personal
//   memory never came. The owner grants more per bot.
// - A new `worker` recipe with the same three scopes: a coding bot's own
//   conversation (one working in a project's folder, pinned.ts
//   conversationRole) and a delegated run with no role.
// - Sensitive facts only where the owner grants them: the personal role
//   (`general`) no longer reads them by default (0076 set it). The lead
//   keeps reading them in the owner's own conversation, since making a bot
//   the lead is the owner's choice, and so does a peer's own scope in that
//   peer's conversation (what they said about themselves, to them).
//
// Number 0077: after 0076; 0073 and 0074 stay the U1 and U2 spares.
import type { HdbMigration } from "../migrate.ts";

const DEV_ROLES = "('planner', 'builder', 'designer', 'verifier', 'mechanical')";

export const migration0077LeastPrivilegeRecipes: HdbMigration = {
  number: 77,
  name: "0077_least_privilege_recipes",
  sql: `
    DELETE FROM role_knowledge_scopes WHERE role_id IN ${DEV_ROLES} AND scope_pattern = 'work_prefs:owner' AND source = 'seed';
    INSERT OR IGNORE INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source, sensitive) VALUES
      ('worker', 'owner', 'project:{project}', 'searchable', 'seed', 0),
      ('worker', 'owner', 'role:{role}', 'searchable', 'seed', 0),
      ('worker', 'owner', 'run:{run}', 'searchable', 'seed', 0),
      ('worker', 'peer', 'project:{project}', 'searchable', 'seed', 0),
      ('worker', 'peer', 'role:{role}', 'searchable', 'seed', 0),
      ('worker', 'peer', 'run:{run}', 'searchable', 'seed', 0);
    UPDATE role_knowledge_scopes SET sensitive = 0 WHERE role_id = 'general' AND source = 'seed';
  `,
};
