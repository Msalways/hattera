// K-03: the knowledge job queue and the extraction watermark
// (rnd/knowledge-slices.md K-03). Knowledge work runs as background jobs,
// independent of any bot's engine (K-5), and survives a restart.
//
// knowledge_job: one row per batch of episodes to learn from.
// - kind is `extract` (K-05 does the work).
// - source_id names where the episodes came from (one conversation lane of
//   one bot); episode_ids_json lists them, oldest first.
// - idempotency_key is unique: the same batch queued twice keeps one job.
// - status: queued, running, done, skipped (the salience gate said there is
//   nothing to learn; skip_reason says why), failed (after three attempts;
//   failure says why). A server that stops mid-job finds it `running` at the
//   next start and queues it again.
// - not_before holds a job back: the daily cap is spent, or a retry waits.
// - input_tokens and output_tokens add up what the job's model calls used;
//   paid says whether any of them was on a model that is not free, and
//   spend_day (local YYYY-MM-DD) which day that spend counts against for
//   the daily cap. route_decision_id is the router's pick (K-04).
//
// extraction_watermark: per source, the last episode already given to a
// job, with the extractor version that job used; episodes past it are the
// next batch. The index on an episode's source (kind data) finds them.
import type { HdbMigration } from "../migrate.ts";

export const migration0049KnowledgeJobs: HdbMigration = {
  number: 49,
  name: "0049_knowledge_jobs",
  sql: `
    CREATE TABLE knowledge_job (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('extract')),
      source_id TEXT NOT NULL CHECK (length(source_id) > 0),
      episode_ids_json TEXT NOT NULL CHECK (json_valid(episode_ids_json) AND json_type(episode_ids_json) = 'array'),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'skipped', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      idempotency_key TEXT NOT NULL UNIQUE,
      skip_reason TEXT,
      failure TEXT,
      not_before INTEGER,
      input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
      output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      paid INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
      spend_day TEXT,
      route_decision_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      CHECK ((status = 'skipped') = (skip_reason IS NOT NULL))
    ) STRICT;
    CREATE INDEX knowledge_job_next ON knowledge_job(status, not_before, id);
    CREATE INDEX knowledge_job_spend ON knowledge_job(spend_day, paid);

    CREATE TABLE extraction_watermark (
      source_id TEXT PRIMARY KEY,
      last_episode_id INTEGER NOT NULL,
      extractor_version TEXT NOT NULL CHECK (length(extractor_version) > 0),
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX episode_kind_source ON episode(json_extract(kind_data_json, '$.source'), id);
  `,
};
