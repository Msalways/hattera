// P2-07: the plan's whole run vocabulary (architecture-plan section 3, run
// statuses), in one rebuild of `runs`, because SQLite cannot alter a CHECK.
//
// - status adds `suspended`, `paused_by_human` and `completed_with_held`;
// - wait_kind takes `decision`, `quota`, `budget`, `schedule`, `lease`,
//   `child` and `storage`;
// - kind adds `migration`, `onboard`, `knowledge` and `integration`;
// - new nullable columns that phase 2 slices read: `interrupt_reason`
//   (only on an interrupted run), `cancel_requested_at` and `_by` (set
//   together), `workspace_id` (no foreign key until P2-18) and
//   `role_version`; and `on_parent_cancel`, `cancel` unless the delegation
//   said `finish` or `detach` (P2-13).
//
// The technique is spike SP-5's (rnd/spikes/SP-5-runs-rebuild.md). The
// runner holds one transaction with foreign keys on, and they cannot be
// turned off inside it. So, with defer_foreign_keys on: copy the rows to a
// temporary table, drop `runs` (its drop counts one deferred violation per
// row that points at it), create the new `runs` under the same name, and
// insert the rows back (each reinserted row clears the violations it
// counted). Child tables point at `runs` by name, so none of them changes.
// The documented create, copy, drop, rename order fails at commit here.
//
// Two index rules keep it linear: every child column that points at runs
// is indexed before the drop (room_ask_runs.run_id had none), and the new
// table's indexes exist before the rows come back, because runs is its own
// child three times. The four triggers on runs are recreated with their
// original text (0002 and 0005). The data step names any violation instead
// of the bare commit error.
//
// Lane W's 0066 adds runs.role_version when runs lacks it, and slices land
// in any order, so a database may reach this rebuild with role_version
// already filled in. The copy therefore takes every column runs has, and the
// data step moves the rows back with the phase 1 columns plus whichever new
// columns the copy holds, so no value is dropped. role_version carries
// 0066's CHECK, so the table ends the same whichever migration ran first.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

const PHASE_1_COLUMNS: readonly string[] = ("id, parent_run_id, root_run_id, previous_run_id, kind, bot_id, role_id, thread_id, session_key, principal_id, place_id, requested_json, route_decision_id, selection_source, actual_model, actual_source, status, wait_kind, failure_class, result_json, boot_id, created_at, updated_at").split(", ");

/** Columns of the new runs that a later migration of another lane may have
 * added to the old table before this rebuild ran. */
const CARRIED_IF_PRESENT: readonly string[] = ["role_version"];

function moveRowsBack(db: DatabaseSync): void {
  const copied = new Set((db.prepare("SELECT name FROM pragma_table_info('runs_before_0058', 'temp')").all() as { name: string }[]).map((row) => row.name));
  const columns = [...PHASE_1_COLUMNS, ...CARRIED_IF_PRESENT.filter((column) => copied.has(column))].join(", ");
  db.exec(`INSERT INTO runs (${columns}) SELECT ${columns} FROM temp.runs_before_0058 ORDER BY created_at, id`);
  db.exec("DROP TABLE temp.runs_before_0058");
}

function checkReferences(db: DatabaseSync): void {
  const broken = db.prepare("PRAGMA foreign_key_check").all() as { table: string; rowid: number | null; parent: string; fkid: number }[];
  if (!broken.length) return;
  const named = broken.slice(0, 5).map((row) => `${row.table} row ${row.rowid ?? "?"} points at a missing ${row.parent}`).join("; ");
  throw new Error(`rebuilding runs left ${broken.length} broken reference(s): ${named}`);
}

export const migration0058RunVocabulary: HdbMigration = {
  number: 58,
  name: "0058_run_vocabulary",
  sql: `
    PRAGMA defer_foreign_keys = ON;
    CREATE INDEX room_ask_runs_run ON room_ask_runs(run_id);
    CREATE TEMP TABLE runs_before_0058 AS SELECT * FROM runs;
    DROP TABLE runs;
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      parent_run_id TEXT REFERENCES runs(id),
      root_run_id TEXT NOT NULL REFERENCES runs(id),
      previous_run_id TEXT REFERENCES runs(id),
      kind TEXT NOT NULL CHECK (kind IN ('delegation', 'room_turn', 'lead_turn', 'migration', 'onboard', 'knowledge', 'integration')),
      bot_id TEXT,
      role_id TEXT,
      thread_id TEXT,
      session_key TEXT,
      principal_id TEXT NOT NULL,
      place_id TEXT NOT NULL,
      requested_json TEXT NOT NULL CHECK (json_valid(requested_json)),
      route_decision_id TEXT,
      selection_source TEXT NOT NULL CHECK (selection_source IN ('lead', 'router_top', 'owner_override', 'bot_default', 'recovery')),
      actual_model TEXT,
      actual_source TEXT NOT NULL DEFAULT 'unknown' CHECK (actual_source IN ('engine_reported', 'switch_acknowledged', 'unknown')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'suspended', 'paused_by_human', 'succeeded', 'completed_with_held', 'failed', 'cancelled', 'interrupted')),
      wait_kind TEXT CHECK (wait_kind IN ('decision', 'quota', 'budget', 'schedule', 'lease', 'child', 'storage')),
      failure_class TEXT,
      result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
      boot_id TEXT NOT NULL REFERENCES boots(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      interrupt_reason TEXT CHECK (interrupt_reason IN ('crash', 'upgrade', 'restored', 'computer_lost', 'place_changed', 'workspace_missing')),
      on_parent_cancel TEXT NOT NULL DEFAULT 'cancel' CHECK (on_parent_cancel IN ('cancel', 'finish', 'detach')),
      cancel_requested_at INTEGER,
      cancel_requested_by TEXT,
      workspace_id TEXT,
      role_version INTEGER CHECK (role_version IS NULL OR (role_version >= 1 AND role_id IS NOT NULL)),
      CHECK ((actual_source = 'unknown') = (actual_model IS NULL)),
      CHECK ((status = 'waiting') = (wait_kind IS NOT NULL)),
      CHECK (interrupt_reason IS NULL OR status = 'interrupted'),
      CHECK ((cancel_requested_at IS NULL) = (cancel_requested_by IS NULL))
    ) STRICT;
    CREATE INDEX runs_root ON runs(root_run_id);
    CREATE INDEX runs_parent ON runs(parent_run_id);
    CREATE INDEX runs_previous ON runs(previous_run_id);
    CREATE INDEX runs_bot_status ON runs(bot_id, status);
    CREATE INDEX runs_role_status ON runs(role_id, status);
    CREATE INDEX runs_status ON runs(status);
    CREATE INDEX runs_thread ON runs(thread_id);
    CREATE INDEX runs_session_key ON runs(session_key);
    CREATE TRIGGER runs_requested_frozen BEFORE UPDATE OF requested_json ON runs
      WHEN NEW.requested_json IS NOT OLD.requested_json
    BEGIN
      SELECT RAISE(ABORT, 'runs: the requested selection is frozen; a different selection is a new run with previous_run_id');
    END;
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
  `,
  data: (db) => {
    moveRowsBack(db);
    checkReferences(db);
  },
};
