// 0108 builds the timers' table again: what was in it stays, and it does not
// matter which of 0107 and 0108 a database gets first.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { openHdb } from "./open.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const upTo = (number: number) => HDB_MIGRATIONS.filter((one) => one.number <= number);
const without = (number: number) => HDB_MIGRATIONS.filter((one) => one.number !== number);

it.each([["both at once", upTo(106)], ["0107 first", upTo(107)], ["0108 first", without(107)]] as const)("keeps the timers of a database that gets them: %s", (_order, first) => {
  const dataDir = mkdtempSync(join(tmpdir(), "routine-migration-"));
  dirs.push(dataDir);
  const old = openHdb({ dataDir, appVersion: "1.0.0", migrations: first }).db;
  const add = old.prepare("INSERT INTO timers (id, kind, ref, due_at, state, fired_at, attempts, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  add.run("t1", "outbox_retry", "o1", 5, "pending", null, 2, 1, '{"a":1}');
  add.run("t2", "backup", "daily", 6, "fired", 7, 0, 1, null);
  const timers = old.prepare("SELECT * FROM timers ORDER BY id").all();
  old.close();

  const { db } = openHdb({ dataDir, appVersion: "1.0.1" });
  try {
    expect(db.prepare("SELECT * FROM timers ORDER BY id").all()).toEqual(timers);
    expect(db.prepare("SELECT number FROM migrations WHERE number >= 107").all()).toEqual([{ number: 107 }]);
    expect(db.prepare("SELECT number FROM added_migrations WHERE number = 108").all()).toEqual([{ number: 108 }]);
    db.exec("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('t3', 'old_records', 'routine_events', 9, 'pending', 1)");
    // One that waits for the same thing is still refused.
    expect(() => db.exec("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('t4', 'outbox_retry', 'o1', 9, 'pending', 1)")).toThrow(/UNIQUE/);
    expect(() => db.exec("INSERT INTO routine_watches (routine_id, start_key, since, counts_from, state, start, told) VALUES ('r', 'k', 0, 0, 'on', '{}', 'busy')")).toThrow(/CHECK/);
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail).join();
    expect(plan("SELECT MAX(saved_at) FROM routine_events WHERE routine_id = 'r' AND start_key = 'k'")).toContain("routine_events_by_start");
  } finally { db.close(); }
});
