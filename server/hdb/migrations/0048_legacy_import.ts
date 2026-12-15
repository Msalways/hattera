// K-02: what the legacy memory import has taken in. One row per imported
// unit (a MEMORY.md or archive entry, a topic file, a day's log, an About me
// line, a team memory entry), keyed by where it was found and the hash of
// its content, so a re-import adds only units that are new or changed. The
// path is relative to the data folder (S-3: no absolute host paths).
import type { HdbMigration } from "../migrate.ts";

export const migration0048LegacyImport: HdbMigration = {
  number: 48,
  name: "0048_legacy_import",
  sql: `
    CREATE TABLE legacy_import (
      source_path TEXT NOT NULL CHECK (length(source_path) > 0),
      content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
      episode_id INTEGER NOT NULL REFERENCES episode(id),
      imported_at INTEGER NOT NULL,
      PRIMARY KEY (source_path, content_hash)
    ) STRICT;
    CREATE INDEX legacy_import_episode ON legacy_import(episode_id);
  `,
};
