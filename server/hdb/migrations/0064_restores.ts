// P2-15: the restores ledger (invariant 5: ledgers are carried forward on
// every restore, so a restore never rewinds them). One row per restore:
// the backup it came from and its schema, the copy of the database it
// replaced, how many rows of each ledger table were carried forward from
// that database, the references among them that point at rows the backup
// does not hold (history may refer to the future), and how many runs that
// were live in the backup became interrupted with reason `restored`.
//
// Append-only, so it is a ledger itself and the next restore carries it.
// Number 0064: lane R's range (rnd/finish-plan.md section 3.4).
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0064Restores: HdbMigration = {
  number: 64,
  name: "0064_restores",
  sql: `
    CREATE TABLE restores (
      id TEXT PRIMARY KEY,
      restored_at INTEGER NOT NULL,
      backup_file TEXT NOT NULL,
      backup_schema INTEGER NOT NULL,
      pre_restore_file TEXT NOT NULL,
      carried_json TEXT NOT NULL CHECK (json_valid(carried_json)),
      dangling_json TEXT NOT NULL CHECK (json_valid(dangling_json)),
      interrupted_runs INTEGER NOT NULL CHECK (interrupted_runs >= 0)
    ) STRICT;
    ${appendOnlySql("restores")}
  `,
};
