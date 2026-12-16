// A hattera.db fixture for the runs rebuild (P2-07, spike SP-5): runs in
// every phase 1 status, a parent tree, a run that redoes a failed one, and a
// row in every table that points at runs. Tests only; temporary folders.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../hdb/migrate.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";

export const PHASE_1_STATUSES = ["queued", "running", "waiting", "succeeded", "failed", "cancelled", "interrupted"] as const;

/** The real migrations up to and including `number`. */
export function migrationsUpTo(number: number): HdbMigration[] {
  return HDB_MIGRATIONS.filter((migration) => migration.number <= number);
}

/** Every table that points at runs, plus runs and the two tables the
 * references go through. */
export const RUNS_FAMILY = ["runs", "run_transitions", "quota_reservations", "model_changes", "room_ask_runs", "room_thread_runs", "run_audience", "route_decisions", "room_asks"] as const;

const PHASE_1_RUN_COLUMNS = "id, parent_run_id, root_run_id, previous_run_id, kind, bot_id, role_id, thread_id, session_key, principal_id, place_id, requested_json, route_decision_id, selection_source, actual_model, actual_source, status, wait_kind, failure_class, result_json, boot_id, created_at, updated_at";

/** `count` runs in plain SQL against the phase 1 columns (so the fixture
 * does not depend on today's run store), cycling through every phase 1
 * status with a transition per move, under one root with every other run
 * its child, plus a run that redoes a failed one and a row in every child
 * table. Moving a run to running and away fires 0005's quota triggers.
 * Returns the run ids. */
export function fillRuns(hdb: { db: DatabaseSync; bootId: string }, count = 50): string[] {
  const { db, bootId } = hdb;
  let clock = 1_700_000_000_000;
  db.exec("BEGIN");
  db.prepare(`INSERT INTO route_decisions (id, decided_at, role_id, requested_by_json, profile_json, constraints_json, policy_json, pool_version,
    candidates_json, excluded_json, chosen_instance_id, chosen_model, chosen_variant, chosen_tier, chosen_by, concerns_json)
    VALUES ('rd1', 1, 'builder', '{}', '{}', '{}', '{}', 1, '[]', '[]', 'engine-a', 'model-1', 'default', 'standard', 'router-top', '[]')`).run();
  const insert = db.prepare(`INSERT INTO runs (id, parent_run_id, root_run_id, previous_run_id, kind, bot_id, role_id, thread_id, session_key, principal_id, place_id,
    requested_json, route_decision_id, selection_source, status, boot_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'builder', ?, ?, 'owner', 'host', ?, 'rd1', ?, 'queued', ?, ?, ?)`);
  const move = db.prepare("UPDATE runs SET status = ?, wait_kind = ?, failure_class = ?, result_json = ?, updated_at = ? WHERE id = ?");
  const transition = db.prepare("INSERT INTO run_transitions (run_id, from_status, to_status, reason, at, boot_id) VALUES (?, ?, ?, ?, ?, ?)");
  const audience = db.prepare("INSERT INTO run_audience (run_id, principal) VALUES (?, 'owner')");
  const ids: string[] = [];
  const add = (id: string, parent: string | null, root: string, previous: string | null, index: number, requested: object) => {
    clock += 7;
    insert.run(id, parent, root, previous, (["delegation", "room_turn", "lead_turn"] as const)[index % 3], `bot-${index % 3}`, `thread-${index}`, `thread-${index}`,
      JSON.stringify({ ...requested, frozen: true }), previous ? "recovery" : "router_top", bootId, clock, clock);
    transition.run(id, null, "queued", null, clock, bootId);
    audience.run(id);
    ids.push(id);
  };
  const to = (id: string, from: string, status: string, extra: { waitKind?: string; failureClass?: string; result?: object } = {}) => {
    clock += 7;
    move.run(status, extra.waitKind ?? null, extra.failureClass ?? null, extra.result ? JSON.stringify(extra.result) : null, clock, id);
    transition.run(id, from, status, null, clock, bootId);
  };
  for (let index = 0; index < count; index += 1) {
    const id = `run-${String(index).padStart(4, "0")}`;
    add(id, index === 0 ? null : index % 2 === 0 ? ids[0] : null, index % 2 === 0 && index > 0 ? ids[0] : id, null, index,
      { instanceId: `engine-${index % 4}`, model: "model-1", variant: "default" });
    const status = PHASE_1_STATUSES[index % PHASE_1_STATUSES.length];
    if (status === "queued") continue;
    if (status === "cancelled" || status === "interrupted") {
      to(id, "queued", status);
      continue;
    }
    to(id, "queued", "running");
    if (status === "waiting") to(id, "running", "waiting", { waitKind: "quota" });
    if (status === "succeeded") to(id, "running", "succeeded", { result: { summary: `done ${index}` } });
    if (status === "failed") to(id, "running", "failed", { failureClass: "engine_error", result: { error: "x" } });
  }
  const failed = ids[PHASE_1_STATUSES.indexOf("failed")];
  const { root } = db.prepare("SELECT root_run_id AS root FROM runs WHERE id = ?").get(failed) as { root: string };
  add("run-redo", null, root, failed, count, { instanceId: "engine-9", model: "model-2" });
  db.prepare("INSERT INTO model_changes (id, at, scope, scope_id, source, actor, run_id) VALUES ('mc1', 1, 'run', ?, 'recovery', 'spine', ?)").run(ids[0], ids[0]);
  db.prepare(`INSERT INTO room_asks (node_id, ask_id, group_id, thread_id, bot_id, asked_by, selection_json, selection_source, route_decision_id, created_at)
    VALUES ('node1', 'ask1', 'g1', 'thread-1', 'bot-1', 'lead', '{"instanceId":"engine-a","model":"model-1"}', 'router_top', 'rd1', 1)`).run();
  db.prepare("INSERT INTO room_ask_runs (node_id, run_id, started_at) VALUES ('node1', ?, 1)").run(ids[1]);
  db.prepare("INSERT INTO room_thread_runs (run_id, thread_id, linked_at) VALUES (?, 'thread-2', 1)").run(ids[2]);
  db.exec("COMMIT");
  return ids;
}

/** Many runs, fast (raw inserts): one root with every other run under it,
 * a transition each. For the kill test, so kills land inside the rebuild. */
export function fillManyRuns(hdb: { db: DatabaseSync; bootId: string }, count: number): void {
  const { db } = hdb;
  db.exec("BEGIN");
  const run = db.prepare(`INSERT INTO runs (id, parent_run_id, root_run_id, kind, principal_id, place_id, requested_json, selection_source, status, wait_kind, boot_id, created_at, updated_at)
    VALUES (?, ?, 'r0000000', 'delegation', 'owner', 'host', '{"instanceId":"engine-a","model":"model-1","frozen":true}', 'router_top', ?, ?, ?, ?, ?)`);
  const transition = db.prepare("INSERT INTO run_transitions (run_id, from_status, to_status, at, boot_id) VALUES (?, NULL, 'queued', ?, ?)");
  for (let index = 0; index < count; index += 1) {
    const id = `r${String(index).padStart(7, "0")}`;
    const status = PHASE_1_STATUSES[index % PHASE_1_STATUSES.length];
    run.run(id, index === 0 ? null : "r0000000", status, status === "waiting" ? "quota" : null, hdb.bootId, index, index);
    transition.run(id, index, hdb.bootId);
  }
  db.exec("COMMIT");
}

/** Every row of every table in RUNS_FAMILY, as JSON text; runs by its
 * phase 1 columns. */
export function snapshotRunsFamily(db: DatabaseSync): Record<string, string> {
  const out: Record<string, string> = {};
  for (const table of RUNS_FAMILY) {
    const columns = table === "runs" ? PHASE_1_RUN_COLUMNS : "*";
    out[table] = JSON.stringify(db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${table === "runs" ? "id" : "rowid"}`).all());
  }
  return out;
}

/** The indexes and triggers on a table, by name, with their SQL with
 * whitespace collapsed. */
export function schemaObjectsOn(db: DatabaseSync, table: string): Record<string, string> {
  const rows = db.prepare("SELECT name, sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").all(table) as { name: string; sql: string }[];
  return Object.fromEntries(rows.map((row) => [row.name, row.sql.replace(/\s+/g, " ").trim()]));
}
