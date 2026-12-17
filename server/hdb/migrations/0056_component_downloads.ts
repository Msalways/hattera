// K-17: the append-only ledger of the vector search add-on's components
// (rnd/finish-plan.md section 1.6): one row per component downloaded, failed
// or deleted, with who, when, which version for which platform, the bytes
// fetched and the licence versions the owner was shown when they accepted.
// Number 0056: K6's reservation; the runner applies it on a database that is
// already past it.
import type { HdbMigration } from "../migrate.ts";

export const migration0056ComponentDownloads: HdbMigration = {
  number: 56,
  name: "0056_component_downloads",
  sql: `
    CREATE TABLE component_download (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('sqlite-vec', 'runtime', 'model')),
      version TEXT NOT NULL,
      platform TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      licences_json TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('installed', 'failed', 'deleted')),
      detail TEXT
    ) STRICT;
    CREATE INDEX component_download_kind ON component_download (kind, id);
    CREATE TRIGGER component_download_no_update BEFORE UPDATE ON component_download
      BEGIN SELECT RAISE(ABORT, 'component_download is append-only'); END;
    CREATE TRIGGER component_download_no_delete BEFORE DELETE ON component_download
      BEGIN SELECT RAISE(ABORT, 'component_download is append-only'); END;
  `,
};
