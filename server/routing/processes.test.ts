// P2-09 acceptance tests: the process table and the orphan sweep. Every
// process signalled here is one this test started; every database is a
// fixture in its own temporary folder.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { recordStartedElsewhere, spawnCli } from "../procs.ts";
import { createProcessStore, parseFacts, readProcessFacts, readProcessFactsSync, type ProcessControl, type ProcessFacts, type ProcessRow } from "./processes.ts";
import { endProgramsAnd, startRoutingSpine, stopRoutingSpine } from "./spine.ts";

const opened: Hdb[] = [];
const started: ChildProcess[] = [];
const pidsToEnd: number[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const pid of pidsToEnd.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-processes-"));
const ENGINE = fileURLToPath(new URL("../testing/orphan-engine.mjs", import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A database whose boots row is an earlier boot's, and a store on a later one. */
function twoBoots() {
  const dataDir = tempDir();
  const earlier = openHdb({ dataDir, appVersion: "9.9.9" });
  const earlierBoot = earlier.bootId;
  earlier.close();
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  /** A live row as the earlier boot left it. */
  const leftLive = (pid: number, facts: Partial<ProcessFacts> | null, pgid: number | null = process.platform === "win32" ? null : pid) => {
    const id = `p-${pid}-${Math.random().toString(36).slice(2)}`;
    hdb.db.prepare(`INSERT INTO run_processes (id, pid, pgid, os_start_time, exe, boot_id, state, started_at) VALUES (?, ?, ?, ?, ?, ?, 'live', 1)`)
      .run(id, pid, pgid, facts?.startTime ?? null, facts?.exe ?? null, earlierBoot);
    return id;
  };
  return { hdb, leftLive };
}

/** A process this test owns that sleeps until killed (not via spawnCli). */
async function sleeper(): Promise<{ child: ChildProcess; facts: ProcessFacts }> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  started.push(child);
  let facts: ProcessFacts | null = null;
  await until(() => Boolean(child.pid));
  for (let attempt = 0; attempt < 50 && !facts; attempt += 1) {
    facts = await readProcessFacts(child.pid!);
    if (!facts) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!facts) throw new Error("could not read the sleeper's facts");
  return { child, facts };
}

describe("process table and orphan sweep (P2-09)", () => {
  it("leaves nothing of a fake engine's process group after a server was killed hard, and ends its row", async () => {
    const dataDir = tempDir();
    const server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(new URL("../testing/orphan-server-child.ts", import.meta.url)), dataDir],
      { stdio: ["ignore", "pipe", "pipe"] });
    started.push(server);
    let out = "";
    let err = "";
    server.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    server.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString()));
    await until(() => out.includes("\n") || server.exitCode !== null, 20_000).catch(() => undefined);
    if (!out.includes("\n")) throw new Error(`the server child did not start its engine: ${err}`);
    const { engine, helper } = JSON.parse(out.trim()) as { engine: number; helper: number };
    pidsToEnd.push(engine, helper);

    server.kill("SIGKILL");
    await until(() => server.signalCode !== null || server.exitCode !== null);
    // The engine and its helper outlive the killed server, except on Windows:
    // there Node puts a child in a job that the system ends with its parent.
    const outlives = process.platform !== "win32";
    if (!outlives) await until(() => !alive(engine) && !alive(helper));
    expect([alive(engine), alive(helper)]).toEqual([outlives, outlives]);

    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9", orphanGraceMs: 500 });
    const ended = (rows: readonly ProcessRow[]) => rows.map((row) => [row.pid, row.state, row.sessionKey]);
    expect(ended(spine.boot.sweep.reaped)).toEqual(outlives ? [[engine, "reaped", "thread-orphan"]] : []);
    expect(ended(spine.boot.sweep.gone)).toEqual(outlives ? [] : [[engine, "gone", "thread-orphan"]]);
    await spine.boot.sweep.done;
    await until(() => !alive(engine) && !alive(helper));
    const row = spine.hdb.db.prepare("SELECT state, ended_at FROM run_processes WHERE pid = ?").get(engine) as { state: string; ended_at: number | null };
    expect(row.state).toBe(outlives ? "reaped" : "gone");
    expect(row.ended_at).not.toBeNull();
  }, 60_000);

  it("stops an app's program that outlived both Hattera and its helper, and leaves one that ended", async () => {
    const dataDir = tempDir();
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    const [left, ended] = [0, 1].map(() => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }));
    started.push(left!, ended!);
    recordStartedElsewhere(left!.pid!, "/somewhere");
    recordStartedElsewhere(ended!.pid!, "/somewhere")(true);
    // What tells it from a later process of the same id is read beside it.
    await until(() => spine.hdb.db.prepare("SELECT count(*) AS n FROM run_processes WHERE exe IS NOT NULL").get()!.n === 2);
    expect(spine.processes.liveUnder("/somewhere")).toMatchObject([{ pid: left!.pid, pgid: process.platform === "win32" ? null : left!.pid, runId: null, sessionKey: null }]);
    stopRoutingSpine();
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9", orphanGraceMs: 500 });
    expect(next.boot.sweep.reaped.map((row) => row.pid)).toEqual([left!.pid]);
    await next.boot.sweep.done;
    await until(() => left!.exitCode !== null || left!.signalCode !== null);
    expect(alive(ended!.pid!)).toBe(true);
  }, 60_000);

  it("stops an engine that did outlive its server, with the helper it started, on every system", async () => {
    const orphan = spawn(process.execPath, [ENGINE], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    started.push(orphan);
    let out = "";
    orphan.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await until(() => out.includes("\n"));
    const { engine, helper } = JSON.parse(out.trim()) as { engine: number; helper: number };
    pidsToEnd.push(engine, helper);
    const facts = await readProcessFacts(engine);
    expect(facts).not.toBeNull();
    const { hdb, leftLive } = twoBoots();
    const id = leftLive(engine, facts);
    const report = createProcessStore(hdb).sweep({ graceMs: 500 });
    expect(report.reaped.map((row) => [row.id, row.state])).toEqual([[id, "reaped"]]);
    await report.done;
    await until(() => !alive(engine) && !alive(helper));
  }, 60_000);

  it("never signals a recycled pid: a different start time or executable leaves the process alone and the row gone", async () => {
    const { child, facts } = await sleeper();
    const pid = child.pid!;
    const { hdb, leftLive } = twoBoots();
    const otherStart = leftLive(pid, { startTime: `${facts.startTime}-earlier`, exe: facts.exe });
    const otherExe = leftLive(pid, { startTime: facts.startTime, exe: `${facts.exe}-other` });
    const neverRead = leftLive(pid, null);
    const store = createProcessStore(hdb);
    const report = store.sweep({ graceMs: 50 });
    await report.done;
    expect(report.reaped).toEqual([]);
    expect(report.gone.map((row) => row.id).sort()).toEqual([otherStart, otherExe, neverRead].sort());
    expect(report.gone.every((row) => row.state === "gone" && row.endedAt !== null)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive(pid)).toBe(true);
    expect(child.exitCode).toBeNull();
  }, 30_000);

  it("marks a row of a pid that no longer exists gone", async () => {
    const { child, facts } = await sleeper();
    const pid = child.pid!;
    child.kill("SIGKILL");
    await until(() => !alive(pid));
    const { hdb, leftLive } = twoBoots();
    const id = leftLive(pid, facts);
    const report = createProcessStore(hdb).sweep({ graceMs: 10 });
    expect(report.gone.map((row) => row.id)).toEqual([id]);
  });

  it("does not say that what a process started is gone where nobody can see it, and a folder it ran in counts as in use until the next start", async () => {
    const dataDir = tempDir();
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    recordStartedElsewhere(990_001, "/somewhere/inner")(false);
    recordStartedElsewhere(990_002, "/somewhere")(true);
    expect(spine.processes.treeUnknownUnder("/somewhere")).toMatchObject([{ pid: 990_001, state: "exited", treeUnknown: true }]);
    expect(spine.processes.treeUnknownUnder("/elsewhere")).toEqual([]);
    const endProgramsIn = endProgramsAnd({ endProgramsIn: async () => ({ ended: 1, left: 0 }) }, spine.processes);
    expect([await endProgramsIn("/somewhere"), await endProgramsIn("/elsewhere")]).toEqual([{ ended: 1, left: 1 }, { ended: 1, left: 0 }]);
    // Hattera was gone before them: only a group can still be asked about.
    const [grouped, alone] = [spine.processes.register({ pid: 990_003, pgid: 990_003, cwd: "/somewhere" }), spine.processes.register({ pid: 990_004, pgid: null, cwd: "/somewhere" })];
    stopRoutingSpine();
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    expect([grouped, alone].map(({ id }) => next.processes.get(id))).toMatchObject([{ state: "gone", treeUnknown: false }, { state: "gone", treeUnknown: true }]);
    expect(next.processes.treeUnknownUnder("/somewhere")).toEqual([]);
  });

  it("sets exited with its time and code when a spawned child exits cleanly, and attributes it to the live run on its thread", async () => {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    const run = spine.delegations.open({ botId: "worker", threadId: "thread-x", requested: { instanceId: "engine-a", model: "model-1" }, audience: ["owner"] });
    spine.delegations.starting("thread-x");
    const child = spawnCli(process.execPath, [ENGINE, "exit"], { env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"] }, { threadId: "thread-x" });
    started.push(child);
    // Registered before spawnCli returned.
    const registered = spine.hdb.db.prepare("SELECT * FROM run_processes WHERE pid = ?").get(child.pid!) as { id: string; state: string; run_id: string; segment_id: string; session_key: string };
    expect(registered).toMatchObject({ state: "live", run_id: run.id, segment_id: spine.runs.segments.open(run.id)!.id, session_key: "thread-x" });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await until(() => spine.processes.get(registered.id)?.state === "exited");
    expect(spine.processes.get(registered.id)).toMatchObject({ state: "exited", exitCode: 0 });
    expect(spine.processes.get(registered.id)?.endedAt).not.toBeNull();
    expect(spine.processes.liveForRun(run.id)).toEqual([]);
  });

  it("registers a spawn no run owns with no run, and sweeps it the same way", () => {
    const { hdb } = twoBoots();
    const store = createProcessStore(hdb);
    expect(store.register({ pid: 4242, pgid: 4242 })).toMatchObject({ runId: null, segmentId: null, sessionKey: null, state: "live" });
    expect(store.register({ pid: 4243, pgid: 4243, sessionKey: "a-chat-thread" })).toMatchObject({ runId: null, segmentId: null, sessionKey: "a-chat-thread" });
  });

  it("sends SIGTERM to a matching orphan's group at once and SIGKILL after the grace only while it still matches", async () => {
    const { hdb, leftLive } = twoBoots();
    const facts = new Map<number, ProcessFacts>([[9001, { startTime: "t1", exe: "/bin/engine" }], [9002, { startTime: "t2", exe: "/bin/engine" }]]);
    const signals: string[] = [];
    const control: ProcessControl = {
      facts: (pids) => new Map(pids.flatMap((pid) => (facts.has(pid) ? [[pid, facts.get(pid)!] as const] : []))),
      signal: (row, signal) => signals.push(`${signal} ${row.pid}`),
    };
    const stubborn = leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const polite = leftLive(9002, { startTime: "t2", exe: "/bin/engine" });
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 30 });
    expect(report.reaped.map((row) => row.id).sort()).toEqual([stubborn, polite].sort());
    expect(signals.sort()).toEqual(["SIGTERM 9001", "SIGTERM 9002"]);
    // 9002 went away during the grace; its pid may be someone else's by now.
    facts.delete(9002);
    await report.done;
    expect(signals.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 9001"]);
  });

  it("never signals a row that is not its own group's leader (or, on Windows, has a group at all), pid 1, or this process", () => {
    const { hdb, leftLive } = twoBoots();
    const signals: string[] = [];
    const facts = (pid: number): ProcessFacts => ({ startTime: `t${pid}`, exe: "/bin/x" });
    const control: ProcessControl = { facts: (pids) => new Map(pids.map((pid) => [pid, facts(pid)])), signal: (row, signal) => signals.push(`${signal} ${row.pid}`) };
    leftLive(7001, facts(7001), 7000);
    leftLive(1, facts(1));
    leftLive(process.pid, facts(process.pid));
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 10 });
    expect(report.reaped).toEqual([]);
    expect(report.gone).toHaveLength(3);
    expect(signals).toEqual([]);
  });

  it("sweeps before it looks at cut turns and before unfinished runs are marked, so nothing resumes beside an orphan", () => {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    expect(spine.boot.order).toEqual(["orphan-sweep", "cut-turns", "waiting-runs", "reconcile"]);
  });

  it("reads this process's own start time and executable, the same way twice", () => {
    const first = readProcessFactsSync([process.pid]).get(process.pid);
    const second = readProcessFactsSync([process.pid]).get(process.pid);
    expect(first).toBeDefined();
    expect(first).toEqual(second);
    expect(first!.exe.length).toBeGreaterThan(0);
    expect(readProcessFactsSync([2 ** 22 + 12_345]).size).toBe(0);
  });

  it("parses ps and PowerShell output", () => {
    expect(parseFacts("  123 Wed Dec 16 21:43:01 2026 /usr/local/bin/node\n 45 Thu Jan  1 00:00:05 2026 /Applications/My App/engine\n", "darwin")).toEqual(new Map([
      [123, { startTime: "ps:Wed Dec 16 21:43:01 2026", exe: "/usr/local/bin/node" }],
      [45, { startTime: "ps:Thu Jan 1 00:00:05 2026", exe: "/Applications/My App/engine" }],
    ]));
    expect(parseFacts("8124|2026-12-16T20:43:01.1234560Z|C:\\Program Files\\nodejs\\node.exe\r\n", "win32")).toEqual(new Map([
      [8124, { startTime: "win32:2026-12-16T20:43:01.1234560Z", exe: "C:\\Program Files\\nodejs\\node.exe" }],
    ]));
    expect(parseFacts("garbage\n", "darwin").size).toBe(0);
  });
});
