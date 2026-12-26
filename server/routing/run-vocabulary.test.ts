// P2-07 acceptance tests: migration 0058 rebuilds `runs` with the plan's
// whole run vocabulary (spike SP-5's technique), and the run store moves
// through the new statuses. Every database is a fixture in its own
// temporary folder; nothing here reads or writes a live data folder.
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { HdbMigration } from "../hdb/migrate.ts";
import { fillManyRuns, fillRuns, migrationsUpTo, PHASE_1_STATUSES, schemaObjectsOn, snapshotRunsFamily } from "../testing/runs-fixture.ts";
import { createRunStore, type RunStatus } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-run-vocabulary-"));
function open(dataDir: string, upTo?: number): Hdb {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", ...(upTo === undefined ? {} : { migrations: migrationsUpTo(upTo) }) });
  opened.push(hdb);
  return hdb;
}
function close(hdb: Hdb): void {
  hdb.close();
  opened.splice(opened.indexOf(hdb), 1);
}

/** A fixture at 0057 with runs in every phase 1 status and references from
 * every child table. */
function fixtureAt57(count = 50) {
  const dataDir = tempDir();
  const hdb = open(dataDir, 57);
  const ids = fillRuns(hdb, count);
  const before = snapshotRunsFamily(hdb.db);
  const objects = schemaObjectsOn(hdb.db, "runs");
  const statuses = hdb.db.prepare("SELECT status, count(*) AS n FROM runs GROUP BY status ORDER BY status").all();
  close(hdb);
  return { dataDir, ids, before, objects, statuses };
}

describe("run vocabulary (P2-07, migration 0058)", () => {
  it("keeps every row and reference of a 0057 database with runs in every status", () => {
    const { dataDir, ids, before, objects, statuses } = fixtureAt57();
    expect((statuses as { status: string }[]).map((row) => row.status).sort()).toEqual([...PHASE_1_STATUSES].sort());

    const hdb = open(dataDir, 58);
    expect(hdb.schemaVersion).toBe(58);
    expect(snapshotRunsFamily(hdb.db)).toEqual(before);
    expect(hdb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(hdb.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    // The same indexes and triggers on runs, and nothing left of the copy.
    expect(schemaObjectsOn(hdb.db, "runs")).toEqual(objects);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM temp.sqlite_schema").get()).toEqual({ n: 0 });
    expect(hdb.db.prepare("PRAGMA defer_foreign_keys").get()).toEqual({ defer_foreign_keys: 0 });
    // The new columns: on_parent_cancel defaults to cancel, the rest are empty.
    expect(hdb.db.prepare(`SELECT DISTINCT on_parent_cancel, interrupt_reason, cancel_requested_at, cancel_requested_by, workspace_id, role_version FROM runs`).all())
      .toEqual([{ on_parent_cancel: "cancel", interrupt_reason: null, cancel_requested_at: null, cancel_requested_by: null, workspace_id: null, role_version: null }]);
    // The run store reads them.
    expect(createRunStore(hdb).get(ids[0])).toMatchObject({ onParentCancel: "cancel", interruptReason: null, workspaceId: null, roleVersion: null });
  });

  it("still refuses an update of the requested selection, and its quota triggers still fire", () => {
    const { dataDir, ids } = fixtureAt57(10);
    const hdb = open(dataDir, 58);
    expect(() => hdb.db.prepare("UPDATE runs SET requested_json = '{}' WHERE id = ?").run(ids[0])).toThrow(/requested selection is frozen/);
    const queued = ids[PHASE_1_STATUSES.indexOf("queued")];
    hdb.db.prepare("UPDATE runs SET status = 'running', updated_at = 99 WHERE id = ?").run(queued);
    expect(hdb.db.prepare("SELECT reserved_at, released_at FROM quota_reservations WHERE run_id = ?").get(queued)).toEqual({ reserved_at: 99, released_at: null });
  });

  it("accepts every new status, wait kind, kind and interrupt reason, and refuses unknown ones", () => {
    const { dataDir, ids } = fixtureAt57(10);
    const { db } = open(dataDir, 58);
    const id = ids[PHASE_1_STATUSES.indexOf("running")];
    const set = (sql: string, ...values: (string | number | null)[]) => db.prepare(`UPDATE runs SET ${sql} WHERE id = ?`).run(...values, id);
    for (const status of ["suspended", "paused_by_human", "completed_with_held"]) set("status = ?", status);
    for (const wait of ["decision", "quota", "budget", "schedule", "lease", "child", "storage"]) set("status = 'waiting', wait_kind = ?", wait);
    for (const kind of ["migration", "onboard", "knowledge", "integration"]) set("kind = ?", kind);
    set("status = 'interrupted', wait_kind = NULL");
    for (const reason of ["crash", "upgrade", "restored", "computer_lost", "place_changed", "workspace_missing"]) set("interrupt_reason = ?", reason);
    for (const policy of ["cancel", "finish", "detach"]) set("on_parent_cancel = ?", policy);
    set("cancel_requested_at = 5, cancel_requested_by = 'owner', workspace_id = 'ws-1', role_version = 3");

    expect(() => set("status = 'paused'")).toThrow(/CHECK constraint failed/);
    expect(() => set("status = 'waiting', wait_kind = 'person'")).toThrow(/CHECK constraint failed/);
    expect(() => set("kind = 'chat'")).toThrow(/CHECK constraint failed/);
    expect(() => set("interrupt_reason = 'restart'")).toThrow(/CHECK constraint failed/);
    expect(() => set("on_parent_cancel = 'orphan'")).toThrow(/CHECK constraint failed/);
    expect(() => set("on_parent_cancel = NULL")).toThrow(/NOT NULL constraint failed/);
    // An interrupt reason belongs to an interrupted run; a cancel request
    // has both its time and who asked.
    expect(() => set("status = 'failed'")).toThrow(/CHECK constraint failed/);
    expect(() => set("cancel_requested_by = NULL")).toThrow(/CHECK constraint failed/);
    // A waiting run still needs a wait kind, and only a waiting run has one.
    expect(() => set("interrupt_reason = NULL, status = 'waiting', wait_kind = NULL")).toThrow(/CHECK constraint failed/);
  });

  it("indexes every column that points at runs and gives none an ON DELETE action, so a later rebuild stays safe and linear", () => {
    const { db } = open(tempDir());
    const references = db.prepare(`SELECT m.name AS tbl, f."from" AS col, f.on_delete AS onDelete FROM sqlite_schema m, pragma_foreign_key_list(m.name) f
      WHERE m.type = 'table' AND f."table" = 'runs' ORDER BY m.name, f."from"`).all() as { tbl: string; col: string; onDelete: string }[];
    expect(references.length).toBeGreaterThanOrEqual(10);
    for (const { tbl, col, onDelete } of references) {
      expect(onDelete, `${tbl}.${col}`).toBe("NO ACTION");
      const leading = db.prepare(`SELECT 1 FROM pragma_index_list(?) l, pragma_index_info(l.name) i WHERE i.seqno = 0 AND i.name = ?`).all(tbl, col);
      expect(leading.length, `${tbl}.${col} has an index that starts with it`).toBeGreaterThan(0);
    }
  });

  it("rebuilds runs after 0059 when a database recorded the segments first, keeping the segments", () => {
    // A database that ran a build with 0059 but not yet 0058 (the runner
    // applies a lower reserved number that lands later).
    const dataDir = tempDir();
    // Only up to 0059: a later migration may build on what 0058 adds, and no
    // build ever had one of those without 0058.
    const without0058 = migrationsUpTo(59).filter((migration) => migration.number !== 58);
    const first = openHdb({ dataDir, appVersion: "9.9.9", migrations: without0058 });
    const ids = fillRuns(first, 14);
    const running = ids[PHASE_1_STATUSES.indexOf("running")];
    first.db.prepare(`INSERT INTO run_segments (id, run_id, seq, reason, instance_id, model_requested, status, started_at, boot_id)
      VALUES ('seg-1', ?, 1, 'initial', 'engine-a', 'model-1', 'running', 1, ?)`).run(running, first.bootId);
    const before = snapshotRunsFamily(first.db);
    first.close();

    const hdb = open(dataDir, 59);
    expect(snapshotRunsFamily(hdb.db)).toEqual(before);
    expect(hdb.db.prepare("SELECT id, run_id FROM run_segments").all()).toEqual([{ id: "seg-1", run_id: running }]);
    expect(hdb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps role_version when lane W's 0066 added it before this rebuild ran", () => {
    // 0066 adds runs.role_version only when runs lacks it; a database that
    // ran it first reaches 0058 with the column already filled in.
    const like0066: HdbMigration = {
      number: 66,
      name: "0066_role_definitions",
      sql: "ALTER TABLE runs ADD COLUMN role_version INTEGER CHECK (role_version IS NULL OR (role_version >= 1 AND role_id IS NOT NULL));",
    };
    const dataDir = tempDir();
    const first = openHdb({ dataDir, appVersion: "9.9.9", migrations: [...migrationsUpTo(57), like0066] });
    const ids = fillRuns(first, 7);
    first.db.prepare("UPDATE runs SET role_id = 'builder', role_version = 3 WHERE id = ?").run(ids[2]);
    const before = snapshotRunsFamily(first.db);
    first.close();

    const hdb = openHdb({ dataDir, appVersion: "9.9.9", migrations: [...migrationsUpTo(60), like0066] });
    opened.push(hdb);
    expect(snapshotRunsFamily(hdb.db)).toEqual(before);
    expect(hdb.db.prepare("SELECT id, role_version FROM runs WHERE role_version IS NOT NULL").all()).toEqual([{ id: ids[2], role_version: 3 }]);
    // The CHECK 0066 gave the column survives the rebuild.
    expect(() => hdb.db.prepare("UPDATE runs SET role_version = 0 WHERE id = ?").run(ids[2])).toThrow(/CHECK constraint failed/);
    expect(hdb.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("refuses to migrate a database whose references are already broken, naming them, and leaves it at 0057", () => {
    const dataDir = tempDir();
    const hdb = open(dataDir, 57);
    fillRuns(hdb, 7);
    close(hdb);
    const raw = new DatabaseSync(join(dataDir, "hattera.db"));
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.prepare("INSERT INTO room_thread_runs (run_id, thread_id, linked_at) VALUES ('no-such-run', 't', 1)").run();
    raw.close();

    expect(() => openHdb({ dataDir, appVersion: "9.9.9", migrations: migrationsUpTo(58) }))
      .toThrow(/0058_run_vocabulary\.ts failed, so the database stays at schema version 57: rebuilding runs left 1 broken reference\(s\): room_thread_runs row \d+ points at a missing runs/);
    const check = new DatabaseSync(join(dataDir, "hattera.db"), { readOnly: true });
    try {
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 57 });
    } finally {
      check.close();
    }
  });

  it("ends at 0057 or 0058, never between, with integrity ok, when killed at random points during the rebuild", async () => {
    // Enough runs that the rebuild takes a while, so the kills land inside it.
    const seedDir = tempDir();
    const seed = open(seedDir, 57);
    fillManyRuns(seed, 30_000);
    close(seed);
    const seedFile = join(seedDir, "hattera.db");
    const timing = tempDir();
    copyFileSync(seedFile, join(timing, "hattera.db"));
    const migrationMs = await runChild(timing);
    expect(versionOf(join(timing, "hattera.db"))).toBe(58);

    const seen = new Set<number>();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const dataDir = tempDir();
      copyFileSync(seedFile, join(dataDir, "hattera.db"));
      await runChild(dataDir, Math.floor(Math.random() * migrationMs * 1.3));
      const db = new DatabaseSync(join(dataDir, "hattera.db"));
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
        expect([57, 58]).toContain(version);
        seen.add(version);
        expect(Number((db.prepare("SELECT max(number) AS n FROM migrations").get() as { n: number }).n)).toBe(version);
        expect(db.prepare("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 30_000 });
        expect(db.prepare("SELECT count(*) AS n FROM pragma_table_info('runs') WHERE name = 'on_parent_cancel'").get()).toEqual({ n: version === 58 ? 1 : 0 });
        expect(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE '%0058%' OR name = 'room_ask_runs_run'").get()).toEqual({ n: version === 58 ? 1 : 0 });
      } finally {
        db.close();
      }
    }
    // A later normal open finishes what a kill left.
    const last = tempDir();
    copyFileSync(seedFile, join(last, "hattera.db"));
    await runChild(last, 0);
    await runChild(last);
    expect(versionOf(join(last, "hattera.db"))).toBe(58);
    expect(seen.size).toBeGreaterThan(0);
  }, 180_000);
});

describe("run store moves (P2-07)", () => {
  function runStore() {
    const hdb = open(tempDir());
    return createRunStore(hdb);
  }
  const newRun = (runs: ReturnType<typeof runStore>, sessionKey = "s") =>
    runs.create({ kind: "delegation", requested: { instanceId: "engine-a", model: "model-1" }, selectionSource: "lead", botId: "bot", threadId: sessionKey, sessionKey });

  it("moves through suspended and paused, and treats completed with held output as final", () => {
    const runs = runStore();
    const run = newRun(runs);
    const path: RunStatus[] = ["paused_by_human", "queued", "running", "suspended", "waiting", "suspended", "running", "paused_by_human", "running", "completed_with_held"];
    for (const status of path) runs.transition(run.id, status, status === "waiting" ? { waitKind: "lease" } : {});
    expect(runs.transitions(run.id).map((transition) => transition.toStatus)).toEqual(["queued", ...path]);
    expect(() => runs.transition(run.id, "running")).toThrow(/cannot move from completed_with_held to running/);
  });

  it("keeps a session for a suspended or paused run, and redoes only a run that ended", () => {
    const runs = runStore();
    const run = newRun(runs, "session-1");
    runs.transition(run.id, "running");
    runs.transition(run.id, "suspended");
    expect(runs.liveOnSession("session-1")?.id).toBe(run.id);
    expect(() => newRun(runs, "session-1")).toThrow(/already has live run/);
    expect(() => runs.retryWith(run.id, { requested: { instanceId: "engine-b", model: "model-2" }, selectionSource: "recovery" })).toThrow(/still suspended/);
  });

  it("leaves suspended and paused runs to the reconciler at boot", () => {
    const dataDir = tempDir();
    const first = open(dataDir);
    const runs = createRunStore(first);
    const paused = newRun(runs, "a");
    runs.transition(paused.id, "paused_by_human");
    const suspended = newRun(runs, "b");
    runs.transition(suspended.id, "running");
    runs.transition(suspended.id, "suspended");
    const running = newRun(runs, "c");
    runs.transition(running.id, "running");
    close(first);

    const later = createRunStore(open(dataDir));
    expect(later.leftByEarlierBoots().map((run) => run.id)).toEqual([running.id]);
    expect(later.get(paused.id)?.status).toBe("paused_by_human");
    expect(later.get(suspended.id)?.status).toBe("suspended");
  });
});

function versionOf(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

/** Runs the kill child. With killAfterMs it is SIGKILLed that long after it
 * reports the migration started; without it, it runs to the end. Resolves
 * with the milliseconds from that report to the exit. */
function runChild(dataDir: string, killAfterMs?: number): Promise<number> {
  const script = fileURLToPath(new URL("../testing/run-vocabulary-kill-child.ts", import.meta.url));
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, dataDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let startedAt = Date.now();
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    proc.stdout.on("data", (chunk: Buffer) => {
      if (!chunk.toString().includes("migrating")) return;
      startedAt = Date.now();
      if (killAfterMs !== undefined) setTimeout(() => proc.kill("SIGKILL"), killAfterMs);
    });
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      if (signal === "SIGKILL" || code === 0) resolve(Date.now() - startedAt);
      else reject(new Error(`child exited ${code ?? signal}: ${stderr}`));
    });
  });
}
