// A conversation's memory follows the project it delegates in
// (rnd/project-scope-plan.md 4.5; server/knowledge/episodes.ts and
// server/knowledge/pinned.ts hold the rules).
//
// runs.requester_turn_id: the engine turn the asking turn was in, written
// when a person's turn delegates (delegate-internal.ts,
// knowledge/turn-match.ts). A run a run asked for, a review or rework step,
// a redo Hattera made on its own, has none: no person's turn asked for it.
// A batch of a conversation's episodes counts as having delegated in a
// project only through runs whose turn is one its episodes came from (the
// episodes' kind data `turnId`, the same engine turn id), and a session's
// project is that of the latest such run.
//
// episode_immutable admits one scope move: an episode still waiting for
// extraction, in the owner's personal scope, moves to a registered project
// when its batch is flushed. The trigger refuses every other move:
// - only a chat message (`kind` message with a `$.source` lane), whose
//   audience is exactly the owner;
// - only from `personal:owner`, only to `project:<id>` of a project the
//   registry holds;
// - only past its lane's extraction watermark, quoted by no fact, and not
//   cleared by a privacy delete; its words and kind data unchanged.
// Everything else stays as 0057 left it. Each move is an `episode.rescope`
// ledger row (store.ts).
//
// knowledge_session.carried_json: when a session starts only because the
// conversation's project changed (not a rebuild), the conversation goes on:
// the new session reads the conversation-only notes of the sessions it
// continues (`run:<id>` of each id listed) and keeps their short ids
// (pinned.ts). Frozen with the rest of the row.
import type { HdbMigration } from "../migrate.ts";

export const migration0087EpisodeFlushScope: HdbMigration = {
  number: 87,
  name: "0087_episode_flush_scope",
  sql: `
    ALTER TABLE runs ADD COLUMN requester_turn_id TEXT
      CHECK (requester_turn_id IS NULL OR (length(requester_turn_id) > 0 AND requester_thread_id IS NOT NULL));
    CREATE INDEX runs_requester_turn ON runs(requester_thread_id, requester_turn_id) WHERE requester_turn_id IS NOT NULL;

    DROP TRIGGER episode_immutable;
    CREATE TRIGGER episode_immutable BEFORE UPDATE ON episode
      WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.source_ref IS NOT OLD.source_ref OR NEW.principal IS NOT OLD.principal
        OR NEW.trust IS NOT OLD.trust OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR (NEW.scope IS NOT OLD.scope AND NOT (
          OLD.kind = 'message' AND json_extract(OLD.kind_data_json, '$.source') IS NOT NULL
          AND OLD.scope = 'personal:owner' AND EXISTS (SELECT 1 FROM projects p WHERE NEW.scope = 'project:' || p.id)
          AND (SELECT count(*) FROM episode_audience a WHERE a.episode_id = OLD.id) = 1
          AND EXISTS (SELECT 1 FROM episode_audience a WHERE a.episode_id = OLD.id AND a.principal = 'owner')
          AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL AND NEW.text IS OLD.text AND NEW.kind_data_json IS OLD.kind_data_json
          AND OLD.id > coalesce((SELECT w.last_episode_id FROM extraction_watermark w WHERE w.source_id = json_extract(OLD.kind_data_json, '$.source')), 0)
          AND NOT EXISTS (SELECT 1 FROM fact_source s WHERE s.episode_id = OLD.id)))
        OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NOT OLD.deleted_at OR NEW.text IS NOT OLD.text OR NEW.kind_data_json IS NOT OLD.kind_data_json))
        OR ((NEW.kind_data_json IS NOT OLD.kind_data_json OR NEW.deleted_at IS NOT OLD.deleted_at)
          AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.text = '' AND NEW.kind_data_json = '{}'))
      BEGIN SELECT RAISE(ABORT, 'episode is immutable; only its text may be cleared, a privacy delete clears its words, and an owner''s chat message waiting for extraction may move from their personal scope to a registered project'); END;

    ALTER TABLE knowledge_session ADD COLUMN carried_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(carried_json) AND json_type(carried_json) = 'array');
    DROP TRIGGER knowledge_session_frozen;
    CREATE TRIGGER knowledge_session_frozen BEFORE UPDATE ON knowledge_session
      WHEN NEW.id IS NOT OLD.id OR NEW.session_key IS NOT OLD.session_key OR NEW.epoch IS NOT OLD.epoch OR NEW.role_id IS NOT OLD.role_id
        OR NEW.audience_json IS NOT OLD.audience_json OR NEW.project IS NOT OLD.project OR NEW.started_at IS NOT OLD.started_at
        OR NEW.budget_tokens IS NOT OLD.budget_tokens OR NEW.core_tokens IS NOT OLD.core_tokens OR NEW.cut_count IS NOT OLD.cut_count
        OR NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.bot_id IS NOT OLD.bot_id OR NEW.carried_json IS NOT OLD.carried_json
        OR (NEW.core_text IS NOT OLD.core_text AND NEW.core_text <> '')
      BEGIN SELECT RAISE(ABORT, 'a session''s pinned core is frozen; only its announcements change, and a privacy delete clears its text'); END;
  `,
};
