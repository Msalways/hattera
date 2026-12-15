// K-11: the pinned core of a session and what a session has been served
// (rnd/knowledge-and-store.md 3.1, R4 and R5, KS8; knowledge-slices K-11).
//
// knowledge_session: one row per session of a bot in a thread on one
// engine. `session_key` names the conversation and `epoch` counts its
// sessions: a new epoch starts when the conversation's context is rebuilt
// (a rewind or a compaction), so the pinned core is frozen for exactly one
// session. The row holds the core as it was frozen (`core_text`), so every
// turn of the session sends the same bytes whatever is written meanwhile;
// `snapshot_json` lists every fact the core considered (served or cut), and
// `announced_json` the facts a `memory_changed` line has already reported,
// so each change is reported once. core_text is the only copy of fact text
// outside `fact`: the owner's privacy delete (K-15) clears it for every
// session whose served set names the deleted fact.
//
// session_served: the facts a session has had in full (R4), each with its
// session-local short id (R5), `[f3]` in a line, which the citation check
// (A5) reads. A fact is served to a session once; later mentions are by id.
// Append-only: ids and times only, never text.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

const JSON_ARRAY = (column: string) => `CHECK (json_valid(${column}) AND json_type(${column}) = 'array')`;

export const migration0054SessionServed: HdbMigration = {
  number: 54,
  name: "0054_session_served",
  sql: `
    CREATE TABLE knowledge_session (
      id TEXT PRIMARY KEY CHECK (length(id) > 0),
      session_key TEXT NOT NULL CHECK (length(session_key) > 0),
      epoch INTEGER NOT NULL CHECK (epoch >= 1),
      role_id TEXT NOT NULL CHECK (length(role_id) > 0),
      audience_json TEXT NOT NULL ${JSON_ARRAY("audience_json")},
      project TEXT,
      started_at INTEGER NOT NULL,
      budget_tokens INTEGER NOT NULL CHECK (budget_tokens >= 0),
      core_text TEXT NOT NULL,
      core_tokens INTEGER NOT NULL CHECK (core_tokens >= 0),
      cut_count INTEGER NOT NULL CHECK (cut_count >= 0),
      snapshot_json TEXT NOT NULL ${JSON_ARRAY("snapshot_json")},
      announced_json TEXT NOT NULL DEFAULT '[]' ${JSON_ARRAY("announced_json")},
      UNIQUE (session_key, epoch)
    ) STRICT;
    CREATE TRIGGER knowledge_session_frozen BEFORE UPDATE ON knowledge_session
      WHEN NEW.id IS NOT OLD.id OR NEW.session_key IS NOT OLD.session_key OR NEW.epoch IS NOT OLD.epoch OR NEW.role_id IS NOT OLD.role_id
        OR NEW.audience_json IS NOT OLD.audience_json OR NEW.project IS NOT OLD.project OR NEW.started_at IS NOT OLD.started_at
        OR NEW.budget_tokens IS NOT OLD.budget_tokens OR NEW.core_tokens IS NOT OLD.core_tokens OR NEW.cut_count IS NOT OLD.cut_count
        OR NEW.snapshot_json IS NOT OLD.snapshot_json OR (NEW.core_text IS NOT OLD.core_text AND NEW.core_text <> '')
      BEGIN SELECT RAISE(ABORT, 'a session''s pinned core is frozen; only its announcements change, and a privacy delete clears its text'); END;

    CREATE TABLE session_served (
      session_id TEXT NOT NULL CHECK (length(session_id) > 0),
      fact_id INTEGER NOT NULL REFERENCES fact(id),
      moment TEXT NOT NULL CHECK (moment IN ('pin', 'envelope', 'tool', 'delta')),
      short_id INTEGER NOT NULL CHECK (short_id >= 1),
      served_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, fact_id),
      UNIQUE (session_id, short_id)
    ) STRICT;
    CREATE INDEX session_served_fact ON session_served(fact_id);
    ${appendOnlySql("session_served")}
  `,
};
