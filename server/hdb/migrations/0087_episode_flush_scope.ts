// Episodes get their project when their batch is flushed (rnd/
// project-scope-plan.md 4.5; server/knowledge/episodes.ts holds the rules).
//
// An episode is written when its turn finishes, in the owner's personal
// scope when the conversation has no project folder. By the time its batch
// is flushed for extraction, the conversation may have delegated in a
// project, and the batch belongs there. The episode_immutable trigger
// (0047, 0057) refused every scope change; it now admits exactly one:
// - from the owner's personal scope (`personal:owner`) to a project
//   (`project:<id>`), the audience staying {owner};
// - only while the episode still waits for extraction: past its source's
//   watermark, so no job was given it and no fact quotes it;
// - never for an episode a privacy delete cleared.
// Everything else stays as 0057 left it. The intake writes one
// `episode.rescope` ledger row per episode it moves (store.ts).
import type { HdbMigration } from "../migrate.ts";

export const migration0087EpisodeFlushScope: HdbMigration = {
  number: 87,
  name: "0087_episode_flush_scope",
  sql: `
    DROP TRIGGER episode_immutable;
    CREATE TRIGGER episode_immutable BEFORE UPDATE ON episode
      WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.source_ref IS NOT OLD.source_ref OR NEW.principal IS NOT OLD.principal
        OR NEW.trust IS NOT OLD.trust OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR (NEW.scope IS NOT OLD.scope AND NOT (OLD.scope = 'personal:owner' AND NEW.scope GLOB 'project:?*'
          AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL AND NEW.text IS OLD.text AND NEW.kind_data_json IS OLD.kind_data_json
          AND OLD.id > coalesce((SELECT w.last_episode_id FROM extraction_watermark w WHERE w.source_id = json_extract(OLD.kind_data_json, '$.source')), 0)
          AND NOT EXISTS (SELECT 1 FROM fact_source s WHERE s.episode_id = OLD.id)))
        OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NOT OLD.deleted_at OR NEW.text IS NOT OLD.text OR NEW.kind_data_json IS NOT OLD.kind_data_json))
        OR ((NEW.kind_data_json IS NOT OLD.kind_data_json OR NEW.deleted_at IS NOT OLD.deleted_at)
          AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.text = '' AND NEW.kind_data_json = '{}'))
      BEGIN SELECT RAISE(ABORT, 'episode is immutable; only its text may be cleared, a privacy delete clears its words, and an episode waiting for extraction may move from the owner''s personal scope to a project'); END;
  `,
};
