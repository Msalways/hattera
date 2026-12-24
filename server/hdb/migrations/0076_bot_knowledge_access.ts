// Memory eval fix M8: memory access per bot, chosen by the owner.
//
// Which knowledge scopes a bot reads is no longer fixed by its role. The
// owner may give any bot any scopes (personal, a project, work preferences,
// a peer's, and so on); the role recipe (0053) stays only as the default of
// a bot the owner has not set.
//
// - bot_knowledge_access: one row per bot whose memory access the owner
//   set. With a row, the bot reads exactly its grants (none at all when it
//   has none); without one, its run's role recipe.
// - bot_knowledge_grant: the bot's scopes, in the recipe's form (an exact
//   scope, `<kind>:*`, or a pattern with {project}, {run}, {role} or {peer}),
//   per audience kind: `owner` when the audience is exactly the owner,
//   `peer` otherwise. A grant for the owner does not reach a peer's
//   conversation: a peer audience reads only what is granted for `peer`,
//   and never a personal or legacy scope whatever a row says (audience.ts).
//   `sensitive` lets the bot read health and other sensitive facts in that
//   scope; without it they stay hidden from the bot.
// - bot_knowledge_access_log: every change, append-only: who, when, and
//   the grants before and after (scope patterns only, never fact text).
// - role_knowledge_scopes.sensitive: the same choice for the role recipes.
//   The lead and the personal role keep reading sensitive facts in the
//   owner's own conversation, as before, and a peer's own scope stays whole
//   in that peer's conversation (what they said about themselves, to them);
//   dev roles, and anything else a peer audience reads, need an explicit
//   grant.
// - knowledge_session.bot_id: the bot a session belongs to, so a session's
//   later reads (knowledge_get pinned, the memory_changed line) use that
//   bot's grants. Frozen with the rest of the session's row.
//
// Number 0076: after 0075 (M7); 0073 and 0074 stay the U1 and U2 spares.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

const JSON_ARRAY = (column: string) => `CHECK (json_valid(${column}) AND json_type(${column}) = 'array')`;

export const migration0076BotKnowledgeAccess: HdbMigration = {
  number: 76,
  name: "0076_bot_knowledge_access",
  sql: `
    CREATE TABLE bot_knowledge_access (
      bot_id TEXT PRIMARY KEY CHECK (length(bot_id) > 0),
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE bot_knowledge_grant (
      bot_id TEXT NOT NULL REFERENCES bot_knowledge_access(bot_id),
      audience TEXT NOT NULL CHECK (audience IN ('owner', 'peer')),
      scope_pattern TEXT NOT NULL CHECK (scope_pattern GLOB '[a-z]*:?*'),
      mode TEXT NOT NULL CHECK (mode IN ('pinned', 'searchable')),
      sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
      PRIMARY KEY (bot_id, audience, scope_pattern)
    ) STRICT;
    CREATE TABLE bot_knowledge_access_log (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      bot_id TEXT NOT NULL CHECK (length(bot_id) > 0),
      actor TEXT NOT NULL CHECK (length(actor) > 0),
      action TEXT NOT NULL CHECK (action IN ('set', 'reset')),
      before_json TEXT NOT NULL ${JSON_ARRAY("before_json")},
      after_json TEXT NOT NULL ${JSON_ARRAY("after_json")}
    ) STRICT;
    ${appendOnlySql("bot_knowledge_access_log")}

    ALTER TABLE role_knowledge_scopes ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1));
    UPDATE role_knowledge_scopes SET sensitive = 1 WHERE (audience = 'owner' AND role_id IN ('lead', 'general')) OR scope_pattern = 'peer:{peer}';

    ALTER TABLE knowledge_session ADD COLUMN bot_id TEXT CHECK (bot_id IS NULL OR length(bot_id) > 0);
    DROP TRIGGER knowledge_session_frozen;
    CREATE TRIGGER knowledge_session_frozen BEFORE UPDATE ON knowledge_session
      WHEN NEW.id IS NOT OLD.id OR NEW.session_key IS NOT OLD.session_key OR NEW.epoch IS NOT OLD.epoch OR NEW.role_id IS NOT OLD.role_id
        OR NEW.audience_json IS NOT OLD.audience_json OR NEW.project IS NOT OLD.project OR NEW.started_at IS NOT OLD.started_at
        OR NEW.budget_tokens IS NOT OLD.budget_tokens OR NEW.core_tokens IS NOT OLD.core_tokens OR NEW.cut_count IS NOT OLD.cut_count
        OR NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.bot_id IS NOT OLD.bot_id OR (NEW.core_text IS NOT OLD.core_text AND NEW.core_text <> '')
      BEGIN SELECT RAISE(ABORT, 'a session''s pinned core is frozen; only its announcements change, and a privacy delete clears its text'); END;
  `,
};
