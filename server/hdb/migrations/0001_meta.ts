// P1-01: the migration log and the boot log.
import type { HdbMigration } from "../migrate.ts";

export const migration0001Meta: HdbMigration = {
  number: 1,
  name: "0001_meta",
  sql: `
    CREATE TABLE migrations (
      number INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL,
      app_version TEXT NOT NULL
    ) STRICT;
    CREATE TABLE boots (
      id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL,
      app_version TEXT NOT NULL,
      clean_exit INTEGER NOT NULL DEFAULT 0 CHECK (clean_exit IN (0, 1))
    ) STRICT;
  `,
};
