// P2-06: the owner edits the quota thresholds (migration 0005's one-row
// `quota_policy`) through GET/PATCH /api/routing/quota-policy. The row gains
// a version, raised by every edit, so a stale edit can be refused, and who
// last set it. Every version is also kept in `quota_policy_versions`, which
// is append-only, so the thresholds the router used at any time can be read
// back. Version 1 is the row as found here: the defaults, or what an earlier
// edit through the ledger left, with no known author or time.
// Number 0071: lane A's reservation in rnd/finish-plan.md section 3.1.
import type { HdbMigration } from "../migrate.ts";

export const migration0071QuotaPolicyVersions: HdbMigration = {
  number: 71,
  name: "0071_quota_policy_versions",
  sql: `
    ALTER TABLE quota_policy ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
    ALTER TABLE quota_policy ADD COLUMN updated_by TEXT;

    CREATE TABLE quota_policy_versions (
      version INTEGER PRIMARY KEY CHECK (version >= 1),
      avoid_above_percent REAL NOT NULL CHECK (avoid_above_percent BETWEEN 0 AND 100),
      wait_within_minutes REAL NOT NULL CHECK (wait_within_minutes >= 0),
      lead_reserve_percent REAL NOT NULL CHECK (lead_reserve_percent BETWEEN 0 AND 100),
      set_at INTEGER,
      set_by TEXT
    ) STRICT;
    INSERT INTO quota_policy_versions (version, avoid_above_percent, wait_within_minutes, lead_reserve_percent, set_at, set_by)
      SELECT version, avoid_above_percent, wait_within_minutes, lead_reserve_percent, NULL, NULL FROM quota_policy WHERE id = 1;
    CREATE TRIGGER quota_policy_versions_no_update BEFORE UPDATE ON quota_policy_versions
      BEGIN SELECT RAISE(ABORT, 'quota_policy_versions is append-only'); END;
    CREATE TRIGGER quota_policy_versions_no_delete BEFORE DELETE ON quota_policy_versions
      BEGIN SELECT RAISE(ABORT, 'quota_policy_versions is append-only'); END;
  `,
};
