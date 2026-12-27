// The store on a server with routing off, end to end: hattera.db is there and
// closed cleanly at exit, nothing of routing answers or is recorded, and a
// file this build cannot open stops nothing and is said once in Needs you.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { scheduledBackups } from "./backup.ts";
import { HDB_MIGRATIONS } from "./migrations/index.ts";
import { openHdb } from "./open.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness | null = null;
afterEach(async () => {
  await h?.stop();
  h = null;
});

const start = (prepare?: (data: string) => void) => startSpineHarness({
  prefix: "omb-store-off-",
  seededInstances: 0,
  instances: () => ({}),
  features: { routingSpine: false },
  ...(prepare ? { prepare } : {}),
});

posixOnly("a server with routing off", () => {
  it("opens the store, records nothing of routing, and closes it cleanly", async () => {
    h = await start();
    const { body: config } = await h.api("GET", "/api/config");
    expect(config.features).toMatchObject({ routingSpine: false });
    expect(config.features).not.toHaveProperty("routingSpineFailed");
    for (const path of ["/api/routing/health", "/api/routing/pool", "/api/projects"]) expect((await h.api("GET", path)).status, path).toBe(409);
    expect(h.query("SELECT clean_exit FROM boots")).toEqual([{ clean_exit: 0 }]);
    for (const table of ["runs", "pool_entries", "model_changes", "route_decisions", "quota_observations", "outbox"]) {
      expect(h.query(`SELECT count(*) AS n FROM ${table}`), table).toEqual([{ n: 0 }]);
    }
    expect(h.query("SELECT DISTINCT kind FROM timers")).toEqual([{ kind: "backup" }]);
    const { body } = await h.api("GET", "/api/needs-you");
    expect(body.items.filter((item: { kind: string }) => item.kind === "health")).toEqual([]);

    const stopping = h;
    h = null;
    await stopping.stop((data) => {
      expect(readdirSync(data).filter((name) => name.startsWith("hattera.db"))).toEqual(["hattera.db"]);
      const db = new DatabaseSync(join(data, "hattera.db"), { readOnly: true });
      try {
        expect(db.prepare("SELECT clean_exit FROM boots").all()).toEqual([{ clean_exit: 1 }]);
      } finally {
        db.close();
      }
    });
  }, 90_000);

  it("takes the copy that came due while it was stopped, and settles the programs a crash left behind", async () => {
    let folder = "";
    h = await start((data) => {
      folder = data;
      const crashed = openHdb({ dataDir: data, appVersion: "0.0.1" });
      crashed.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('due', 'backup', 'daily', 1, 'pending', 1)").run();
      // This test's own process: alive, and not the program of the row.
      crashed.db.prepare("INSERT INTO run_processes (id, pid, pgid, os_start_time, exe, boot_id, state, started_at) VALUES ('left', ?, ?, 'another time', '/bin/engine', ?, 'live', 1)").run(process.pid, process.pid, crashed.bootId);
      crashed.db.close();
    });
    await vi.waitFor(() => {
      expect(scheduledBackups(folder, "daily")).toHaveLength(1);
      expect(h!.query("SELECT state FROM run_processes WHERE id = 'left'")).toEqual([{ state: "gone" }]);
      expect(h!.query("SELECT state FROM timers WHERE id = 'due'")).toEqual([{ state: "fired" }]);
    }, 30_000);
  }, 90_000);

  it("starts with a store it cannot open, and says so in Needs you", async () => {
    h = await start((data) => {
      const db = new DatabaseSync(join(data, "hattera.db"));
      db.exec(`PRAGMA user_version = ${HDB_MIGRATIONS.at(-1)!.number + 1}`);
      db.close();
      expect(existsSync(join(data, "hattera.db"))).toBe(true);
    });
    expect((await h.api("GET", "/api/bots?messages=0")).status).toBe(200);
    expect((await h.api("GET", "/api/config")).body.features).not.toHaveProperty("routingSpineFailed");
    const { body } = await h.api("GET", "/api/needs-you");
    expect(body.items.filter((item: { kind: string }) => item.kind === "health")).toMatchObject([
      { health: { component: "store", status: "not_opened" }, blocking: false, text: expect.stringContaining("schema version") },
    ]);
  }, 90_000);
});
