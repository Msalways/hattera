// P1-12: the quota ledger. What the vendors report about each account's
// windows and what limit errors said (append-only), the latest state per
// account and window, one reservation per run while it runs, and the owner's
// thresholds.
//
// An account is an engine instance id (plan-usage's PlanAccount.id). The
// window `limit` holds what a limit error said; which vendor window ran out
// is not known in general.
//
// Reservations follow the runs table by trigger, so a run that stops running
// by any path (settle, cancel, the boot pass) releases its reservation, and
// a run that started on an account after a limit error with no reported
// reset, and then succeeded, lifts that limit: the account evidently has
// room again.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0005Quota: HdbMigration = {
  number: 5,
  name: "0005_quota",
  sql: `
    CREATE TABLE quota_observations (
      id INTEGER PRIMARY KEY,
      account TEXT NOT NULL,
      window TEXT NOT NULL,
      used_percent REAL,
      resets_at INTEGER,
      source TEXT NOT NULL CHECK (source IN ('vendor_read', 'limit_error')),
      detail TEXT,
      observed_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX quota_observations_account ON quota_observations(account, id);
    ${appendOnlySql("quota_observations")}
    CREATE TABLE quota_state (
      account TEXT NOT NULL,
      window TEXT NOT NULL,
      used_percent REAL,
      resets_at INTEGER,
      source TEXT NOT NULL CHECK (source IN ('vendor_read', 'limit_error')),
      observed_at INTEGER NOT NULL,
      limited INTEGER NOT NULL CHECK (limited IN (0, 1)),
      limited_until INTEGER,
      PRIMARY KEY (account, window),
      CHECK (limited = 1 OR limited_until IS NULL)
    ) STRICT;
    CREATE TABLE quota_reservations (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      account TEXT NOT NULL,
      reserved_at INTEGER NOT NULL,
      released_at INTEGER,
      end_status TEXT,
      CHECK ((released_at IS NULL) = (end_status IS NULL))
    ) STRICT;
    CREATE INDEX quota_reservations_live ON quota_reservations(account) WHERE released_at IS NULL;
    CREATE TRIGGER quota_reserve AFTER UPDATE OF status ON runs
      WHEN NEW.status = 'running' AND OLD.status != 'running'
    BEGIN
      INSERT INTO quota_reservations (run_id, account, reserved_at)
        VALUES (NEW.id, json_extract(NEW.requested_json, '$.instanceId'), NEW.updated_at)
        ON CONFLICT (run_id) DO UPDATE SET reserved_at = excluded.reserved_at, released_at = NULL, end_status = NULL;
    END;
    CREATE TRIGGER quota_release AFTER UPDATE OF status ON runs
      WHEN NEW.status != 'running' AND OLD.status = 'running'
    BEGIN
      UPDATE quota_reservations SET released_at = NEW.updated_at, end_status = NEW.status
        WHERE run_id = NEW.id AND released_at IS NULL;
    END;
    CREATE TRIGGER quota_lift_on_success AFTER UPDATE OF status ON runs
      WHEN NEW.status = 'succeeded'
    BEGIN
      UPDATE quota_state SET limited = 0
        WHERE account = json_extract(NEW.requested_json, '$.instanceId') AND window = 'limit'
          AND limited = 1 AND limited_until IS NULL
          AND observed_at <= (SELECT reserved_at FROM quota_reservations WHERE run_id = NEW.id);
    END;
    CREATE TABLE quota_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      avoid_above_percent REAL NOT NULL CHECK (avoid_above_percent BETWEEN 0 AND 100),
      wait_within_minutes REAL NOT NULL CHECK (wait_within_minutes >= 0),
      lead_reserve_percent REAL NOT NULL CHECK (lead_reserve_percent BETWEEN 0 AND 100),
      updated_at INTEGER
    ) STRICT;
    INSERT INTO quota_policy (id, avoid_above_percent, wait_within_minutes, lead_reserve_percent, updated_at) VALUES (1, 80, 15, 20, NULL);
  `,
};
