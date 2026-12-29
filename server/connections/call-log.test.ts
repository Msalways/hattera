// The log of calls against a real hattera.db in a temporary folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createConnectionCallLog, type ConnectionCallEntry } from "./call-log.ts";

let dataDir: string;
let hdb: Hdb;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-calls-"));
  hdb = openHdb({ dataDir, appVersion: "9.9.9" });
});
afterEach(() => {
  hdb.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const DAY = 86_400_000;
const rows = () => hdb.db.prepare("SELECT * FROM connection_calls ORDER BY id").all();
const entry = (over: Partial<ConnectionCallEntry> = {}): ConnectionCallEntry => ({
  caller: { botId: "bot-a", threadId: "thread-a" }, connection: "mail", act: { kind: "tool", name: "send_message" }, method: "tools/call", sentBytes: 10, ...over,
});

describe("the log of connection calls", () => {
  it("has the row before the call ends, and completes it", () => {
    let at = 1_000;
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180, now: () => at });
    const finish = log.begin(entry());
    expect(rows()).toMatchObject([{ at: 1_000, bot_id: "bot-a", thread_id: "thread-a", connection: "mail", kind: "tool", name: "send_message", sent_bytes: 10, outcome: null }]);
    at = 1_250;
    finish("ok", 42);
    expect(rows()).toMatchObject([{ outcome: "ok", duration_ms: 250, received_bytes: 42 }]);
  });

  it("logs what does something or reads content, and any method nobody knows", () => {
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 });
    for (const kind of ["listing", "handshake", "notification"] as const) log.begin(entry({ act: { kind } }))("ok", 1);
    log.begin(entry({ act: { kind: "prompt", name: "weekly review" }, method: "prompts/get" }))("rpc");
    log.begin(entry({ act: { kind: "other" }, method: "tasks/result" }))("ok", 1);
    expect(rows().map(({ kind, name, outcome }) => ({ kind, name, outcome }))).toEqual([
      { kind: "prompt", name: "weekly review", outcome: "rpc" }, { kind: "other", name: "tasks/result", outcome: "ok" },
    ]);
  });

  it("keeps only the scheme of a resource's address", () => {
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 });
    for (const name of ["https://user:hunter2@files.example/share/k3y-in-the-path?token=abc#frag", "Postgres://u:p@db/x", "file:///Users/someone/plan.txt", "no scheme, only hunter2"]) {
      log.begin(entry({ act: { kind: "resource", name }, method: "resources/read" }))("ok", 1);
    }
    expect(rows().map((row) => row.name)).toEqual(["https:", "postgres:", "file:", "(no scheme)"]);
  });

  it("cleans a name, which a model wrote", () => {
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 });
    const key = `ghp_${"a1B2".repeat(9)}`;
    log.begin(entry({ act: { kind: "tool", name: `read ${key}\nnext` } }))("rpc");
    log.begin(entry({ act: { kind: "tool", name: "x".repeat(5_000) } }))("rpc");
    const [first, second] = rows();
    expect(first.name).not.toContain(key);
    expect(first.name).not.toContain("\n");
    expect(String(second.name)).toHaveLength(128);
  });

  it("marks a call that a stop or a crash cut off, once the log is opened again", () => {
    createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 }).begin(entry());
    const next = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 });
    const finish = next.begin(entry());
    next.begin(entry());
    expect(rows().map((row) => row.outcome)).toEqual(["outcome-unknown", null, null]);
    finish("ok", 1);
    expect(rows().map((row) => row.outcome)).toEqual(["outcome-unknown", "ok", null]);
  });

  it("completes a row only in the database it was begun in", () => {
    const other = openHdb({ dataDir: join(dataDir, "other"), appVersion: "9.9.9" });
    let db = other.db;
    const log = createConnectionCallLog({ db: () => db, keepDays: () => 180 });
    const [open, closed] = [log.begin(entry()), log.begin(entry())];
    db = hdb.db;
    for (let count = 0; count < 2; count += 1) log.begin(entry({ connection: "notes" }));
    open("ok", 1);
    expect(other.db.prepare("SELECT outcome FROM connection_calls ORDER BY id").all()).toEqual([{ outcome: "ok" }, { outcome: null }]);
    other.close();
    closed("ok", 1);
    expect(rows().map((row) => row.outcome)).toEqual([null, null]);
  });

  it("deletes rows older than the days they are kept", () => {
    let at = 100 * DAY;
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 30, now: () => at });
    log.begin(entry())("ok", 1);
    at += 29 * DAY;
    log.begin(entry())("ok", 1);
    expect(rows()).toHaveLength(2);
    at += 2 * DAY;
    log.begin(entry())("ok", 1);
    expect(rows().map((row) => row.at)).toEqual([129 * DAY, 131 * DAY]);
  });

  it("waits a moment for a locked database, not as long as other writes, and completes the row later", () => {
    const said: string[] = [];
    const log = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180, warn: (line) => said.push(line) });
    const wait = () => (hdb.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
    // not the usual one, so that a value put back from memory shows
    hdb.db.exec("PRAGMA busy_timeout = 4321");
    const finish = log.begin(entry());
    expect(wait()).toBe(4321);
    const timed = (work: () => unknown) => {
      const start = performance.now();
      work();
      return performance.now() - start;
    };
    const other = new DatabaseSync(hdb.file);
    try {
      other.exec("BEGIN IMMEDIATE");
      // the first call of a new log has the upkeep to do as well
      const upkeep = createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180, warn: () => {} });
      const took = [timed(() => finish("ok", 7)), timed(() => log.begin(entry())("ok", 1)), timed(() => upkeep.begin(entry()))];
      for (const ms of took) {
        expect(ms).toBeGreaterThan(80);
        // far from the 4321 of other writes, with room for a busy computer
        expect(ms).toBeLessThan(2_000);
      }
      expect(wait()).toBe(4321);
      expect(said).toHaveLength(1);
      expect(rows()).toMatchObject([{ outcome: null }]);
    } finally {
      other.close();
    }
    log.begin(entry());
    expect(rows()).toMatchObject([{ outcome: "ok", received_bytes: 7 }, { outcome: null }]);
  });

  it("logs nothing, and says nothing, while there is no database", () => {
    let db: DatabaseSync | null = null;
    const said: string[] = [];
    const log = createConnectionCallLog({ db: () => db, keepDays: () => 180, warn: (line) => said.push(line) });
    const early = log.begin(entry());
    db = hdb.db;
    early("ok", 1);
    expect(rows()).toEqual([]);
    log.begin(entry())("ok", 1);
    expect(rows()).toHaveLength(1);
    expect(said).toEqual([]);
  });

  it("never throws, and says once that it cannot write until it could again", () => {
    let broken = true;
    const said: string[] = [];
    const log = createConnectionCallLog({ db: () => { if (broken) throw new Error("it cannot be opened"); return hdb.db; }, keepDays: () => 180, warn: (line) => said.push(line) });
    log.begin(entry())("ok", 1);
    log.begin(entry())("ok", 1);
    expect(said).toHaveLength(1);
    broken = false;
    log.begin(entry())("ok", 1);
    hdb.db.exec("DROP TABLE connection_calls");
    log.begin(entry())("ok", 1);
    log.begin(entry())("ok", 1);
    expect(said).toHaveLength(2);
  });
});
