// Memory fix: what a tailnet peer reads by default, and work preferences for
// coding bots (owner decisions, 2026-12-18).
//
// The role recipes (0053, 0072, 0076, 0077) are only the default of a bot
// the owner has not set (bot_knowledge_access). This changes the seeded
// defaults only: every explicit grant (bot_knowledge_grant) and every recipe
// row the owner wrote (source = 'owner') stays as it is.
//
// - Peers get only what the owner grants explicitly. A peer audience's
//   seeded rows go, in every role, except the peer's own conversation:
//   `run:{run}` (the notes of the run or session the peer is in, whose
//   facts carry the peer in their audience) and `peer:{peer}` (what that
//   peer said about themselves). Nothing of the owner's (work preferences,
//   projects, role notes) reaches a peer without a grant.
// - Coding bots read the owner's work preferences ("use pnpm") with no
//   grant: `work_prefs:owner`, owner audience, not sensitive, back in the
//   dev roles' recipes (0077 removed it) and added to `worker`'s. Pinned, so
//   they sit in the session's small memory index (pinned.ts gives these
//   roles a 150-token index for the owner, none for a peer): a coding bot
//   applies a preference without first having to think of searching for it.
//
// Number 0078: after 0077.
import type { HdbMigration } from "../migrate.ts";

const CODING_ROLES = ["worker", "planner", "builder", "designer", "verifier", "mechanical"] as const;

export const migration0078PeerDefaultsAndWorkPrefs: HdbMigration = {
  number: 78,
  name: "0078_peer_defaults_and_work_prefs",
  sql: `
    DELETE FROM role_knowledge_scopes WHERE audience = 'peer' AND source = 'seed' AND scope_pattern NOT IN ('run:{run}', 'peer:{peer}');
    INSERT OR IGNORE INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source, sensitive) VALUES
      ${CODING_ROLES.map((role) => `('${role}', 'owner', 'work_prefs:owner', 'pinned', 'seed', 0)`).join(",\n      ")};
  `,
};
