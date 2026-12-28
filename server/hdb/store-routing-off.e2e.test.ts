// The store on a server with routing off, end to end: hattera.db is there and
// closed cleanly at exit, nothing of routing answers or is recorded, and a
// file this build cannot open stops nothing and is said once in Needs you.
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STATIC_CLAUDE_MODELS } from "../drivers/claude.ts";
import { readProcessFactsSync } from "../routing/processes.ts";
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

const alive = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};

/** An engine whose own Hattera is gone: what started it ended at once. */
async function leftEngine(): Promise<{ engine: number; helper: number }> {
  const parent = spawn(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath, [process.argv[1]], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.once("data", (line) => process.stdout.write(line, () => process.exit(0)));
  `, fileURLToPath(new URL("../testing/orphan-engine.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  parent.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  await new Promise((resolve) => parent.once("close", resolve));
  return JSON.parse(out) as { engine: number; helper: number };
}

const health = async () => (await h!.api("GET", "/api/needs-you")).body.items.filter((item: { kind: string }) => item.kind === "health");

const start = (prepare?: (data: string) => void, more: Partial<Parameters<typeof startSpineHarness>[0]> = {}) => startSpineHarness({
  prefix: "omb-store-off-",
  seededInstances: 0,
  instances: () => ({}),
  features: { routingSpine: false },
  ...(prepare ? { prepare } : {}),
  ...more,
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
    expect(h.query("SELECT DISTINCT kind FROM timers ORDER BY kind")).toEqual([{ kind: "backup" }, { kind: "old_records" }]);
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

  it("ends the engine a crash left running, with its helper", async () => {
    const left = await leftEngine();
    try {
      const facts = readProcessFactsSync([left.engine]).get(left.engine)!;
      h = await start((data) => {
        const crashed = openHdb({ dataDir: data, appVersion: "0.0.1" });
        crashed.db.prepare("INSERT INTO run_processes (id, pid, pgid, os_start_time, exe, boot_id, state, started_at) VALUES ('left', ?, ?, ?, ?, ?, 'live', 1)").run(left.engine, left.engine, facts.startTime, facts.exe, crashed.bootId);
        crashed.db.close();
      });
      await vi.waitFor(() => {
        expect(h!.query("SELECT state FROM run_processes WHERE id = 'left'")).toEqual([{ state: "reaped" }]);
        expect([alive(left.engine), alive(left.helper)]).toEqual([false, false]);
      }, 30_000);
    } finally {
      try { process.kill(-left.engine, "SIGKILL"); } catch { /* It ended. */ }
    }
  }, 90_000);

  it("starts words that waited in a queue only once what a crash left running was looked at", async () => {
    const kept = mkdtempSync(join(tmpdir(), "omb-store-kept-"));
    try {
      let folder = "";
      const oneTurn = { threads: { maxConcurrentPerBot: 1 } };
      h = await start((data) => { folder = data; }, oneTurn);
      const bot = await h.createBot("Ada", "gated", STATIC_CLAUDE_MODELS.default);
      await h.holdLead(bot, "first words");
      const { body: made } = await h.api("POST", `/api/bots/${bot.id}/tasks`, { title: "Waits" });
      const waiting: string = made.task?.threadId ?? made.threadId;
      expect((await h.api("POST", `/api/bots/${bot.id}/messages`, { text: "queued words", threadId: waiting })).body).toMatchObject({ queued: true });
      process.kill(h.pid, "SIGKILL");
      await vi.waitFor(() => expect(alive(h!.pid)).toBe(false), 10_000);
      const home = join(kept, "data");
      cpSync(folder, home, { recursive: true });
      for (const name of readdirSync(home)) if (name.includes(".lease") || name === "hattera-runtime.json") rmSync(join(home, name), { recursive: true, force: true });
      await h.stop().catch(() => undefined);
      h = null;

      // The look at what still runs waits for a file.
      const looked = join(kept, "looked");
      const slow = join(kept, "slow-look.mjs");
      writeFileSync(slow, `
        import { registerHooks } from "node:module";
        registerHooks({ load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith("/server/routing/processes.ts")) return loaded;
          const look = "look: (pids) => readProcessesNow(pids, platform)";
          const source = String(loaded.source);
          if (!source.includes(look)) throw new Error("the look is not where this test expects it");
          return { ...loaded, source: source.replace(look, \`look: async (pids) => {
            const { existsSync } = await import("node:fs");
            while (!existsSync(${JSON.stringify(looked)})) await new Promise((done) => setTimeout(done, 50));
            return readProcessesNow(pids, platform);
          }\`) };
        } });`);
      h = await start((data) => cpSync(home, data, { recursive: true }), { ...oneTurn, env: { NODE_OPTIONS: `--import=${slow}` } });
      // Long enough for a queue that does not wait.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      expect(h.dumpOf(waiting)).toBeFalsy();
      writeFileSync(looked, "");
      await vi.waitFor(() => expect(h!.dumpOf(waiting)).toBeTruthy(), 30_000);
      h.release(waiting);
    } finally {
      rmSync(kept, { recursive: true, force: true });
    }
  }, 120_000);

  it("takes a copy that came due in a sleep once the machine is awake", async () => {
    let folder = "";
    h = await start((data) => { folder = data; });
    expect(scheduledBackups(folder, "daily")).toEqual([]);
    // Due, while the alarm still counts to tomorrow: what a sleep leaves.
    const db = new DatabaseSync(join(folder, "hattera.db"));
    db.exec("UPDATE timers SET due_at = 1 WHERE ref = 'daily'");
    db.close();
    process.kill(h.pid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 18_000));
    process.kill(h.pid, "SIGCONT");
    await vi.waitFor(() => expect(scheduledBackups(folder, "daily")).toHaveLength(1), 20_000);
  }, 90_000);

  it("says that the store fails while it runs, goes on chatting, and takes it back when it works", async () => {
    let folder = "";
    h = await start((data) => { folder = data; });
    const change = (sql: string) => {
      const db = new DatabaseSync(join(folder, "hattera.db"));
      db.exec(`PRAGMA legacy_alter_table = ON; ${sql}`);
      db.close();
    };
    const bot = await h.createBot("Ada", "gated", STATIC_CLAUDE_MODELS.default);
    const turn = async (text: string) => {
      await h!.holdLead(bot, text);
      h!.release(bot.threadId);
      await vi.waitFor(async () => expect((await h!.botState(bot.id)).busy).toBeFalsy(), 20_000);
      return h!.messages(bot.threadId);
    };
    change("ALTER TABLE run_processes RENAME TO away");
    expect((await turn("first")).map((message) => message.role)).toContain("bot");
    expect(await health()).toMatchObject([{ health: { component: "store", status: "failing" }, blocking: false }]);
    change("ALTER TABLE away RENAME TO run_processes");
    // Another engine, so that it is started anew.
    const next = await h.createBot("Bob", "gated", STATIC_CLAUDE_MODELS.default);
    await h.holdLead(next, "second");
    h.release(next.threadId);
    await vi.waitFor(async () => expect(await health()).toEqual([]), 20_000);
    expect(h.query("SELECT count(*) AS n FROM run_processes")[0].n).toBeGreaterThan(0);
  }, 90_000);

  it("is not restored under by the command while it does not answer", async () => {
    let folder = "";
    h = await start((data) => { folder = data; });
    const copy = join(h.home, "copy.db");
    const db = new DatabaseSync(join(folder, "hattera.db"));
    db.exec(`VACUUM INTO '${copy}'`);
    db.close();
    const file = statSync(join(folder, "hattera.db")).ino;
    process.kill(h.pid, "SIGSTOP");
    const restored = await new Promise<{ failed: boolean; said: string }>((resolve) => {
      execFile(process.execPath, [fileURLToPath(new URL("../hattera.ts", import.meta.url)), "db", "restore", copy, "--data-dir", folder],
        { env: { PATH: process.env.PATH, HOME: h!.home, OMB_TEST_HARNESS: "1" }, timeout: 60_000 }, (error, stdout, stderr) => resolve({ failed: error !== null, said: stdout + stderr }));
    });
    process.kill(h.pid, "SIGCONT");
    expect(restored).toEqual({ failed: true, said: expect.stringContaining(`already using this data directory (process ${h.pid})`) });
    expect(statSync(join(folder, "hattera.db")).ino).toBe(file);
  }, 90_000);

  it("makes a full backup without a damaged store, and says what is missing", async () => {
    h = await start((data) => writeFileSync(join(data, "hattera.db"), "not a database, and long enough to be read as one".repeat(100)));
    expect(await health()).toMatchObject([{ health: { component: "store", status: "not_opened" } }]);
    const { status, body } = await h.api("POST", "/api/workspace-backup/export", { password: "a long enough password" });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.missing).toContain("hattera.db");
    expect(body.summary.warnings).toContain(body.missing);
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
