// P2-09 acceptance tests: the process table and the orphan sweep. Every
// process signalled here is one this test started; every database is a
// fixture in its own temporary folder.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import { HDB_FILE_NAME, openHdb, type Hdb } from "../hdb/open.ts";
import { closeStore, currentStore, openStore, type Store } from "../hdb/store.ts";
import type { ListedProcess, ProcessTreeSystem } from "../process-tree.ts";
import { recordStartedElsewhere, spawnCli } from "../procs.ts";
import { createProcessRecorder, createProcessStore, parseFacts, parseLook, parseSessions, readProcessesNow, readProcessFacts, readSessions, seenOnWindows, type FactsReader, type ProcessControl, type ProcessFacts, type ProcessRow, type ProcessStore, type SeenProcess } from "./processes.ts";
import { endProgramsAnd, stopRoutingSpine as stopSpine } from "./spine.ts";
import { spineHealth } from "./spine-health.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

const opened: Hdb[] = [];
const started: ChildProcess[] = [];
const pidsToEnd: number[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const pid of pidsToEnd.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  vi.restoreAllMocks();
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
    facts = (await readProcessFacts([child.pid!])).get(child.pid!) ?? null;
    if (!facts) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!facts) throw new Error("could not read the sleeper's facts");
  return { child, facts };
}

/** What the system would say of each process, and the signals sent. A group
 * is its leader alone, unless `members` says who is in it. */
function watched(look: (pid: number) => SeenProcess | undefined, members = (pid: number) => { const seen = look(pid); return seen ? [`${pid} ${seen.startTime}`] : []; }): { control: ProcessControl; signals: string[] } {
  const signals: string[] = [];
  return { signals, control: {
    facts: async () => new Map(),
    members: async (pids) => new Map(pids.map((pid) => [pid, members(pid)])),
    look: async (pids) => new Map(pids.flatMap((pid) => { const seen = look(pid); return seen ? [[pid, seen] as const] : []; })),
    signal: (row, signal) => signals.push(`${signal} ${row.pid}`),
  } };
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
    await spine.boot.sweep.looked;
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
    await until(() => spine.hdb.db.prepare("SELECT exe FROM run_processes WHERE pid = ?").get(left!.pid!)!.exe !== null);
    expect(spine.processes.liveUnder("/somewhere")).toMatchObject([{ pid: left!.pid, pgid: process.platform === "win32" ? null : left!.pid, runId: null, sessionKey: null }]);
    stopRoutingSpine();
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9", orphanGraceMs: 500 });
    await next.boot.sweep.looked;
    expect(next.boot.sweep.reaped.map((row) => row.pid)).toEqual([left!.pid]);
    await next.boot.sweep.done;
    await until(() => left!.exitCode !== null || left!.signalCode !== null);
    expect(alive(ended!.pid!)).toBe(true);
  }, 60_000);

  it.each(["", "stubborn"])("stops an engine that did outlive its server, with the %s helper it started, on every system", async (helperKind) => {
    const orphan = spawn(process.execPath, [ENGINE, helperKind], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    started.push(orphan);
    let out = "";
    orphan.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await until(() => out.includes("\n"));
    const { engine, helper } = JSON.parse(out.trim()) as { engine: number; helper: number };
    pidsToEnd.push(engine, helper);
    const facts = (await readProcessFacts([engine])).get(engine);
    expect(facts).toBeDefined();
    const { hdb, leftLive } = twoBoots();
    const id = leftLive(engine, facts!);
    const report = createProcessStore(hdb).sweep({ graceMs: 500 });
    await report.looked;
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
    // A number used again is somebody else's; the other two cannot be told.
    expect(report.left.map((entry) => entry.row.id).sort()).toEqual([otherExe, neverRead].sort());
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
    await report.done;
    expect(report.gone.map((row) => row.id)).toEqual([id]);
    expect(report.left).toEqual([]);
  });

  it("does not say that what a process started is gone where nobody can see it, and a folder it ran in counts as in use, also after the next start", async () => {
    const dataDir = tempDir();
    const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    recordStartedElsewhere(990_001, "/somewhere/inner")(false);
    recordStartedElsewhere(990_002, "/somewhere")(true);
    expect(spine.processes.treeUnknownUnder("/somewhere")).toMatchObject([{ pid: 990_001, state: "exited", treeUnknown: true }]);
    expect(spine.processes.treeUnknownUnder("/elsewhere")).toEqual([]);
    // However long Hattera runs.
    spine.processes.prune(Date.now() + 60_000);
    expect(spine.processes.treeUnknownUnder("/somewhere")).toHaveLength(1);
    // On Windows the system is asked, and can say it.
    const endProgramsIn = endProgramsAnd({ endProgramsIn: async () => ({ ended: 1, left: 0 }) }, spine.processes, () => false);
    if (process.platform !== "win32") expect([await endProgramsIn("/somewhere"), await endProgramsIn("/elsewhere")]).toEqual([{ ended: 1, left: 1 }, { ended: 1, left: 0 }]);
    // Hattera was gone before them: only a group can still be asked about.
    const [grouped, alone] = [spine.processes.register({ pid: 990_003, pgid: 990_003, cwd: "/somewhere" }), spine.processes.register({ pid: 990_004, pgid: null, cwd: "/somewhere" })];
    stopRoutingSpine();
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    await next.boot.sweep.looked;
    expect([grouped, alone].map(({ id }) => next.processes.get(id))).toMatchObject([{ state: "gone", treeUnknown: false }, { state: "gone" }]);
    if (process.platform !== "win32") expect(next.processes.treeUnknownUnder("/somewhere").map((row) => row.pid)).toEqual([990_001, 990_004]);
  });

  it("asks again whether what a process started has ended, when its folder is to go and at the next start, and settles it by a list that says so", async () => {
    const SYSTEM = { pid: 1, parent: 0, started: "2020-01-01T00:00:00.0000000Z" };
    let list: ListedProcess[] | undefined;
    let asked = 0;
    const killed: number[] = [];
    const { control } = watched(() => undefined);
    const trees: ProcessTreeSystem = { list: async () => { asked += 1; return list; }, kill: (pid) => { killed.push(pid); list = list?.filter((one) => one.pid !== pid); } };
    const { hdb } = twoBoots();
    const store = createProcessStore(hdb, Date.now, { ...control, trees });
    const end = endProgramsAnd({ endProgramsIn: async () => ({ ended: 1, left: 0 }) }, store, () => false);
    const started = new Date().toISOString().replace("Z", "0000Z");
    const row = store.register({ pid: 990_001, pgid: null, cwd: "/somewhere/inner" });
    store.exited(row.id, 0, false, { own: [[990_001, started], [990_005, started]], maybe: [], seen: true, ended: started });
    // No list, no answer, and none that is given: the folder stays.
    expect([await end("/somewhere"), asked]).toEqual([{ ended: 1, left: 1 }, 1]);
    expect([await end("/elsewhere"), asked]).toEqual([{ ended: 1, left: 0 }, 1]);
    // What was its own is ended then, and the folder can go.
    list = [SYSTEM, { pid: 990_005, parent: 990_001, started }];
    expect([await end("/somewhere"), killed]).toEqual([{ ended: 1, left: 0 }, [990_005]]);
    expect(store.get(row.id)!.treeUnknown).toBe(false);

    // Another start knows only when it ran.
    const other = store.register({ pid: 990_002, pgid: null, cwd: "/somewhere" });
    store.exited(other.id, 0, false);
    list = [SYSTEM, { pid: 990_006, parent: 990_002, started: new Date().toISOString().replace("Z", "0000Z") }];
    const next = createProcessStore(hdb, Date.now, { ...control, trees });
    await next.settleTrees();
    next.prune(Date.now() + 60_000);
    expect(next.treeUnknownUnder("/somewhere")).toMatchObject([{ pid: 990_002 }]);
    list = [SYSTEM];
    await next.settleTrees();
    expect([next.treeUnknownUnder("/somewhere"), killed]).toEqual([[], [990_005]]);
    // Ended rows go as before once they are settled.
    next.prune(Date.now() + 60_000);
    expect(next.get(other.id)).toBeNull();
  });

  it("asks nobody about a process from before the computer was started", async () => {
    const { hdb } = twoBoots();
    let at = Date.now() - uptime() * 1_000 - 3_600_000;
    const { control } = watched(() => undefined);
    const store = createProcessStore(hdb, () => at, control);
    const row = store.register({ pid: 990_001, pgid: null, cwd: "/somewhere" });
    at = Date.now();
    store.exited(row.id, 0, false);
    await store.settleTrees("/somewhere");
    expect(store.get(row.id)!.treeUnknown).toBe(false);
  });

  it("settles at the start what an earlier one could not", async () => {
    const dataDir = tempDir();
    const { control } = watched(() => undefined);
    let list: ListedProcess[] | undefined;
    const processControl = { ...control, trees: { list: async () => list, kill: () => {} } };
    openStore({ dataDir, appVersion: "9.9.9", processControl });
    recordStartedElsewhere(990_001, "/somewhere")(false);
    closeStore();
    list = [{ pid: 1, parent: 0, started: "2020-01-01T00:00:00.0000000Z" }];
    const next = openStore({ dataDir, appVersion: "9.9.9", processControl });
    await next.swept;
    expect(next.processes.treeUnknownUnder("/somewhere")).toEqual([]);
    closeStore();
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
    const facts = new Map<number, SeenProcess>([[9001, { startTime: "t1", exe: "/bin/engine", orphan: true }], [9002, { startTime: "t2", exe: "/bin/engine", orphan: true }]]);
    const { control, signals } = watched((pid) => facts.get(pid));
    const stubborn = leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const polite = leftLive(9002, { startTime: "t2", exe: "/bin/engine" });
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 30 });
    await report.looked;
    expect(report.reaped.map((row) => row.id).sort()).toEqual([stubborn, polite].sort());
    expect(signals.sort()).toEqual(["SIGTERM 9001", "SIGTERM 9002"]);
    // 9002 went away during the grace; its pid may be someone else's by now.
    facts.delete(9002);
    await report.done;
    expect(signals.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 9001"]);
  });

  it("ends a helper that stays after its engine ended, and leaves a group that cannot be told from another alone", async () => {
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const { hdb, leftLive } = twoBoots();
    const groups = new Map([[9001, ["9001 t1", "9011 t1"]], [9002, ["9002 t1", "9012 t1"]], [9003, ["9003 t1"]]]);
    const { control, signals } = watched(() => ({ startTime: "t1", exe: "/bin/engine", orphan: true }), (pid) => groups.get(pid)!);
    for (const pid of groups.keys()) leftLive(pid, { startTime: "t1", exe: "/bin/engine" });
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 30 });
    await report.looked;
    expect(report.reaped).toHaveLength(3);
    groups.set(9001, ["9011 t1", "9021 t2"]);
    // Nobody of the group that was ours: its number may have been given anew,
    // even to a helper with a number seen before.
    groups.set(9002, ["9012 t2", "9022 t2"]);
    groups.set(9003, []);
    await report.done;
    expect(signals.filter((line) => line.startsWith("SIGKILL"))).toEqual(["SIGKILL 9001"]);
    expect(said.mock.calls.flat().filter((line) => /left alone/.test(String(line)))).toEqual([expect.stringContaining("process 9002")]);
  });

  it("ends the engines that rest in a folder that is to go, insists where one does not go, and leaves those at work", async () => {
    const { hdb } = twoBoots();
    const { control, signals } = watched(() => undefined);
    const store = createProcessStore(hdb, Date.now, { ...control, signal: (row, signal) => {
      control.signal(row, signal);
      if (row.pid === 9_001 || signal === "SIGKILL" && row.pid === 9_002) store.exited(ids.get(row.pid)!, 0);
    } });
    const engine = (pid: number, sessionKey: string | null, cwd: string) => store.register({ pid, pgid: process.platform === "win32" ? null : pid, sessionKey, cwd });
    const ids = new Map([engine(9_001, "resting", "/copies/one"), engine(9_002, "deaf", "/copies/one/inner"), engine(9_003, "elsewhere", "/copies/one-more")].map(({ pid, id }) => [pid, id]));
    const working = (key: string) => key === "at work";
    expect(await store.endResting("/copies/one", working, { graceMs: 100 })).toEqual({ ended: 2, left: 0 });
    // Which of the two is asked first is nobody's business: rows of one
    // millisecond have no order.
    expect([signals.slice(0, 2).sort(), signals.slice(2)]).toEqual([["SIGTERM 9001", "SIGTERM 9002"], ["SIGKILL 9002"]]);
    // One at work, and one that nothing ends, keep the folder.
    engine(9_004, "at work", "/copies/one");
    engine(9_005, "stays", "/copies/one");
    expect(await store.endResting("/copies/one", working, { graceMs: 100 })).toEqual({ ended: 0, left: 2 });
    expect(signals.slice(3)).toEqual(["SIGTERM 9005", "SIGKILL 9005"]);
    expect(await endProgramsAnd({ endProgramsIn: async () => ({ ended: 1, left: 0 }) }, store, () => true)("/copies/one")).toEqual({ ended: 1, left: 2 });
    // The turn of its chat may only be starting: nothing is ended for it.
    const asked: string[] = [];
    const starting = endProgramsAnd({ endProgramsIn: async (folder) => { asked.push(folder); return { ended: 1, left: 0 }; } }, store, working, (folder) => folder === "/copies/one");
    expect([await starting("/copies/one"), asked, signals.length]).toEqual([{ ended: 0, left: 1 }, [], 5]);
  });

  /** A run that runs, for stopRun. */
  function running() {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    const run = spine.delegations.open({ botId: "worker", threadId: "thread-stop", requested: { instanceId: "engine-a", model: "model-1" }, audience: ["owner"] });
    spine.runs.transition(run.id, "running");
    const engine = (processes: ProcessStore, pid: number) => processes.register({ pid, pgid: process.platform === "win32" ? null : pid, sessionKey: "thread-stop" });
    return { spine, run, engine };
  }

  it("a cancelled run: ends a helper that does not end at a SIGTERM and stays after its engine ended", async () => {
    const { spine, run, engine: register } = running();
    const child = spawn(process.execPath, [ENGINE, "stubborn"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    started.push(child);
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await until(() => out.includes("\n"));
    const { engine, helper } = JSON.parse(out.trim()) as { engine: number; helper: number };
    pidsToEnd.push(engine, helper);
    const row = register(spine.processes, engine);
    child.once("exit", (code) => spine.processes.exited(row.id, code));
    const { stopped, done } = spine.processes.stopRun(run.id, { graceMs: 1_000 });
    expect(stopped.map(({ pid }) => pid)).toEqual([engine]);
    await until(() => spine.processes.get(row.id)!.state === "exited");
    // Windows ends both at once, in an order of its own.
    if (process.platform !== "win32") expect(alive(helper)).toBe(true);
    await done;
    await until(() => !alive(helper));
  }, 60_000);

  it.skipIf(process.platform === "win32")("a cancelled run: leaves a group alone that is another program's by then", async () => {
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const { spine, run, engine } = running();
    const groups = new Map([[9001, ["9001 t1", "9011 t1"]], [9002, ["9002 t1", "9012 t1"]], [9003, ["9003 t1"]]]);
    const { control, signals } = watched(() => undefined, (pid) => groups.get(pid)!);
    const store = createProcessStore(spine.hdb, Date.now, control);
    for (const pid of groups.keys()) engine(store, pid);
    const { done } = store.stopRun(run.id, { graceMs: 100 });
    await until(() => signals.length === 3);
    groups.set(9001, ["9011 t1"]);
    groups.set(9002, ["9002 t2", "9012 t2"]);
    groups.set(9003, []);
    await done;
    expect(signals.sort()).toEqual(["SIGKILL 9001", "SIGTERM 9001", "SIGTERM 9002", "SIGTERM 9003"]);
    expect(said.mock.calls.flat().filter((line) => /left alone/.test(String(line)))).toEqual([expect.stringContaining("process 9002")]);
  });

  it.skipIf(process.platform === "win32").each(["ever", "in time", "after the SIGTERM"])("a cancelled run: is stopped by its engines alone when the system does not answer %s", async (when) => {
    const { spine, run, engine } = running();
    const { control, signals } = watched(() => undefined, (pid) => [`${pid} t1`]);
    if (when === "ever") control.members = () => Promise.reject(new Error("no answer"));
    if (when === "in time") control.members = () => new Promise(() => {});
    const store = createProcessStore(spine.hdb, Date.now, control);
    const [stays, ends] = [engine(store, 9001), engine(store, 9002)];
    const at = Date.now();
    const { done } = store.stopRun(run.id, { graceMs: 100 });
    await until(() => signals.length === 2);
    expect(Date.now() - at).toBeLessThan(3_000);
    control.members = () => Promise.reject(new Error("no answer"));
    store.exited(ends.id, 0);
    await done;
    expect(signals.sort()).toEqual(["SIGKILL 9001", "SIGTERM 9001", "SIGTERM 9002"]);
    expect(store.get(stays.id)!.state).toBe("live");
  });

  it("sends no SIGKILL when the system does not say who is left", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { hdb, leftLive } = twoBoots();
    leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const { control, signals } = watched(() => ({ startTime: "t1", exe: "/bin/engine", orphan: true }));
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 30 });
    await report.looked;
    control.members = () => Promise.reject(new Error("no answer in time"));
    await report.done;
    expect(signals).toEqual(["SIGTERM 9001"]);
    expect(said.mock.calls.flat().join()).toContain("no answer in time");
  });

  it("never signals a row that is not its own group's leader (or, on Windows, has a group at all), pid 1, or this process", async () => {
    const { hdb, leftLive } = twoBoots();
    const facts = (pid: number): SeenProcess => ({ startTime: `t${pid}`, exe: "/bin/x", orphan: true });
    const { control, signals } = watched(facts);
    leftLive(7001, facts(7001), 7000);
    leftLive(1, facts(1));
    leftLive(process.pid, facts(process.pid));
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 10 });
    await report.done;
    expect(report.reaped).toEqual([]);
    expect(report.gone).toHaveLength(3);
    expect(signals).toEqual([]);
  });

  it("leaves a process whose own Hattera still runs, and looks at it again at the next start", async () => {
    // As in a copy of a data folder: every mark matches, and the first
    // Hattera is at work with it.
    const { hdb, leftLive } = twoBoots();
    let orphan = false;
    const { control, signals } = watched(() => ({ startTime: "t1", exe: "/bin/engine", orphan }));
    const id = leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const store = createProcessStore(hdb, Date.now, control);
    const report = store.sweep({ graceMs: 10 });
    await report.done;
    expect([report.reaped, report.gone, signals]).toEqual([[], [], []]);
    expect(report.left).toMatchObject([{ row: { id, state: "live" }, why: expect.stringContaining("still runs") }]);
    orphan = true;
    const next = store.sweep({ graceMs: 10 });
    await next.done;
    expect(next.reaped.map((row) => row.id)).toEqual([id]);
    expect(signals).toEqual(["SIGTERM 9001", "SIGKILL 9001"]);
  });

  it("ends nothing and forgets nothing when the system does not answer", async () => {
    const { hdb, leftLive } = twoBoots();
    const id = leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const signals: string[] = [];
    const store = createProcessStore(hdb, Date.now, { facts: async () => new Map(), members: async () => new Map(), look: () => Promise.reject(new Error("no answer in time")), signal: (row) => signals.push(String(row.pid)) });
    const report = store.sweep({ graceMs: 10 });
    await report.done;
    expect(report.left).toMatchObject([{ row: { id }, why: expect.stringContaining("no answer in time") }]);
    expect(store.get(id)?.state).toBe("live");
    expect(signals).toEqual([]);
  });

  it("ends nothing once the store was closed while it looked", async () => {
    const { hdb, leftLive } = twoBoots();
    leftLive(9001, { startTime: "t1", exe: "/bin/engine" });
    const { control, signals } = watched(() => ({ startTime: "t1", exe: "/bin/engine", orphan: true }));
    const report = createProcessStore(hdb, Date.now, control).sweep({ graceMs: 10 });
    hdb.close();
    await report.done;
    expect(signals).toEqual([]);
  });

  it("does not look at all when no earlier start left a process", () => {
    const { hdb } = twoBoots();
    const report = createProcessStore(hdb, Date.now, { facts: async () => new Map(), members: async () => new Map(), look: () => { throw new Error("looked"); }, signal: () => undefined }).sweep();
    expect(report.looked).toBeNull();
  });

  it.skipIf(process.platform === "win32")("sees that a process of another running program is no orphan, and one whose parent died is", async () => {
    // A parent that is not this process, with a child that outlives it.
    const parent = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore"] });
    started.push(parent);
    let out = "";
    parent.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await until(() => out.includes("\n"));
    const pid = Number(out.trim());
    pidsToEnd.push(pid);
    const facts = (await readProcessFacts([pid])).get(pid);
    expect((await readProcessesNow([pid])).get(pid)).toEqual({ ...facts, orphan: false });
    parent.kill("SIGKILL");
    await until(() => parent.signalCode !== null);
    await vi.waitFor(async () => expect((await readProcessesNow([pid])).get(pid)).toEqual({ ...facts, orphan: true }), 10_000);
    // One that is gone, beside a number no process here can have.
    process.kill(pid, "SIGKILL");
    await vi.waitFor(async () => expect((await readProcessesNow([pid, 2 ** 22 + 12_345])).size).toBe(0), 10_000);
  }, 30_000);

  it("reads the parent beside the facts, of ps and on Windows", () => {
    const mac = "  123     1 Wed Dec 16 21:43:01 2026 /usr/local/bin/node\n";
    expect(parseLook(`${mac} 124 77 Wed Dec 16 21:43:02 2026 /My App/engine\n 125 ${process.pid} Wed Dec 16 21:43:03 2026 /bin/x\n`)).toEqual(new Map([
      [123, { startTime: "ps:Wed Dec 16 21:43:01 2026", exe: "/usr/local/bin/node", orphan: true }],
      [124, { startTime: "ps:Wed Dec 16 21:43:02 2026", exe: "/My App/engine", orphan: false }],
      // Its parent is this very process, so no other Hattera has it.
      [125, { startTime: "ps:Wed Dec 16 21:43:03 2026", exe: "/bin/x", orphan: true }],
    ]));
    const one = (pid: number, parent: number, second: number, exe = "C:\\node.exe") => ({ pid, parent, started: `2026-12-16T20:43:0${second}.0000000Z`, exe, cpuMs: 0 });
    const all = [one(44, 4, 1), one(8124, 8000, 1), one(8125, 44, 2), one(8126, 8125, 1), one(8127, process.pid, 3), one(process.pid, 44, 2), one(9, 4, 1, "")];
    const seen = seenOnWindows(all, [8124, 8125, 8126, 8127, 9, 77]);
    expect(seen.get(8125)).toEqual({ startTime: "win32:2026-12-16T20:43:02.0000000Z", exe: "C:\\node.exe", orphan: false });
    // Of 8124 the parent is gone, 8126 names one that is younger than itself,
    // and this very process started 8127. Of 9 the system says too little.
    expect([...seen].map(([pid, { orphan }]) => [pid, orphan])).toEqual([[8124, true], [8125, false], [8126, true], [8127, true]]);
  });

  it("sweeps before it looks at cut turns and before unfinished runs are marked, so nothing resumes beside an orphan", () => {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    expect(spine.boot.order).toEqual(["orphan-sweep", "cut-turns", "waiting-runs", "reconcile"]);
  });

  it("reads this process's own start time and executable, the same way twice", async () => {
    const first = (await readProcessFacts([process.pid])).get(process.pid);
    const second = (await readProcessFacts([process.pid])).get(process.pid);
    expect(first).toBeDefined();
    expect(first).toEqual(second);
    expect(first!.exe.length).toBeGreaterThan(0);
  });

  it("knows a real process that runs from one that ended or whose number another one has", async () => {
    const { hdb } = twoBoots();
    const processes = createProcessStore(hdb);
    const { child, facts } = await sleeper();
    const row = (startTime: string) => {
      const { id } = processes.register({ pid: child.pid!, pgid: child.pid! });
      processes.noteFacts(id, { ...facts, startTime });
      return processes.get(id)!;
    };
    const own = row(facts.startTime), other = row("another start time");
    expect([...await processes.goneOf([own, other])]).toEqual([other.id]);
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
    expect((await readProcessFacts([child.pid!])).size).toBe(0);
    expect((await processes.goneOf([own, other])).size).toBe(2);
  }, 30_000);

  it("parses ps and PowerShell output", () => {
    expect(parseFacts("  123 Wed Dec 16 21:43:01 2026 /usr/local/bin/node\n 45 Thu Jan  1 00:00:05 2026 /Applications/My App/engine\n")).toEqual(new Map([
      [123, { startTime: "ps:Wed Dec 16 21:43:01 2026", exe: "/usr/local/bin/node" }],
      [45, { startTime: "ps:Thu Jan 1 00:00:05 2026", exe: "/Applications/My App/engine" }],
    ]));
    expect(parseFacts("garbage\n").size).toBe(0);
  });

  it("parses ps's groups and terminals, and reads this process with its group and session", async () => {
    expect(parseSessions("  501   502 ttys003  Tue Dec 29 11:02:24 2026    \n    1     1 ??       Mon Nov 30 11:09:09 2026\ngarbage\n")).toEqual([
      { pid: 502, group: 501, session: "ttys003", startTime: "Tue Dec 29 11:02:24 2026" },
      { pid: 1, group: 1, session: null, startTime: "Mon Nov 30 11:09:09 2026" },
    ]);
    if (process.platform === "win32") return;
    expect((await readSessions()).find((one) => one.pid === process.pid)).toMatchObject({ group: expect.any(Number), startTime: expect.stringMatching(/\S/) });
  });
});

describe("the start times of programs just started", () => {
  /** A recorder, the looks it made, and what answers each. */
  function recorder(more: Partial<FactsReader> = {}) {
    const { hdb } = twoBoots();
    const processes = createProcessStore(hdb);
    const looks: { pids: number[]; answer: (facts?: Map<number, ProcessFacts>) => void; fail: (error: Error) => void }[] = [];
    const settled: string[] = [];
    const recorded = createProcessRecorder(processes, () => hdb.db.isOpen, { settled: (_operation, why) => { if (why) settled.push(why); }, exited: () => undefined }, {
      waitMs: 0,
      limitMs: 60_000,
      read: (pids) => new Promise((resolve, reject) => {
        looks.push({ pids: [...pids], answer: (facts = new Map(pids.map((pid) => [pid, factsOf(pid)]))) => resolve(facts), fail: reject });
      }),
      ...more,
    });
    const start = (pid: number) => {
      const child = new EventEmitter();
      recorded.spawned(child as ChildProcess, { pid, pgid: pid, owner: {}, cwd: null });
      return { end: () => child.emit("exit", 0) };
    };
    const rows = () => (hdb.db.prepare("SELECT pid, os_start_time FROM run_processes ORDER BY rowid").all() as { pid: number; os_start_time: string | null }[]).map((row) => [row.pid, row.os_start_time]);
    return { hdb, looks, start, rows, settled };
  }
  const factsOf = (pid: number, startTime = `t${pid}`): ProcessFacts => ({ startTime, exe: "/bin/engine" });
  const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("are read in two looks however many start at once, never two at a time", async () => {
    const { looks, start, rows } = recorder();
    const pids = Array.from({ length: 20 }, (_, index) => 5001 + index);
    for (const pid of pids) start(pid);
    await turn();
    expect(looks.map((look) => look.pids)).toEqual([[5001]]);
    looks[0]!.answer();
    await vi.waitFor(() => expect(looks).toHaveLength(2));
    expect(looks[1]!.pids).toEqual(pids.slice(1));
    looks[1]!.answer();
    await vi.waitFor(() => expect(rows()).toEqual(pids.map((pid) => [pid, `t${pid}`])));
    await turn();
    expect(looks).toHaveLength(2);
  });

  it("are not asked for once a program has ended, nor for one that ended while the look waited", async () => {
    const { looks, start, rows } = recorder({ waitMs: 30 });
    start(5001).end();
    const short = start(5002);
    await turn();
    short.end();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(looks).toEqual([]);
    start(5003);
    await vi.waitFor(() => expect(looks.map((look) => look.pids)).toEqual([[5003]]));
    looks[0]!.answer();
    await vi.waitFor(() => expect(rows()).toEqual([[5001, null], [5002, null], [5003, "t5003"]]));
  });

  it("are given up when the system does not answer, which is said once, and the next look still comes", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { looks, start, rows, settled } = recorder({ limitMs: 20 });
    for (const pid of [5001, 5002]) start(pid);
    await vi.waitFor(() => expect(looks).toHaveLength(2));
    looks[1]!.fail(new Error("no PowerShell"));
    await turn();
    // An answer that comes too late changes nothing.
    looks[0]!.answer();
    await turn();
    expect(said).toHaveBeenCalledTimes(1);
    start(5003);
    await vi.waitFor(() => expect(looks).toHaveLength(3));
    looks[2]!.answer();
    await vi.waitFor(() => expect(rows()).toEqual([[5001, null], [5002, null], [5003, "t5003"]]));
    // The store itself did not fail.
    expect(settled).toEqual([]);
    start(5004);
    await vi.waitFor(() => expect(said).toHaveBeenCalledTimes(2));
  });

  it("reach the row of the program that has the number now, not of the one that had it", async () => {
    const { looks, start, rows } = recorder();
    const first = start(5001);
    await turn();
    first.end();
    start(5001);
    looks[0]!.answer(new Map([[5001, factsOf(5001, "of the first")]]));
    await vi.waitFor(() => expect(looks).toHaveLength(2));
    expect(rows()).toEqual([[5001, null], [5001, null]]);
    looks[1]!.answer(new Map([[5001, factsOf(5001, "of the second")]]));
    await vi.waitFor(() => expect(rows()).toEqual([[5001, null], [5001, "of the second"]]));
  });

  it("are not asked for once the store is closed", async () => {
    const { hdb, looks, start } = recorder({ waitMs: 10 });
    start(5001);
    hdb.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(looks).toEqual([]);
  });
});

describe("programs of an install without model routing", () => {
  const engine = (args: string[] = [], cwd?: string) => {
    const child = spawnCli(process.execPath, args.length ? args : ["-e", "setInterval(() => {}, 1000)"], { env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"], ...(cwd ? { cwd } : {}) }, { threadId: "thread-1" });
    started.push(child);
    return child;
  };
  const rowsOf = (store: Store) => store.hdb.db.prepare("SELECT pid, session_key, os_start_time, cwd, state, exit_code FROM run_processes ORDER BY started_at, id").all() as { pid: number; session_key: string; os_start_time: string | null; cwd: string | null; state: string; exit_code: number | null }[];

  it("are recorded with their start time and folder, and end with their exit", async () => {
    const store = openStore({ dataDir: tempDir(), appVersion: "9.9.9" });
    const cwd = tempDir();
    const child = engine([], cwd);
    expect(rowsOf(store)).toMatchObject([{ pid: child.pid, session_key: "thread-1", cwd, state: "live" }]);
    await until(() => rowsOf(store)[0]!.os_start_time !== null);
    child.kill("SIGKILL");
    await until(() => rowsOf(store)[0]!.state === "exited");
    // The one that ends once the store closed writes to nothing.
    const late = engine();
    closeStore();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    late.kill("SIGKILL");
    await until(() => late.signalCode !== null);
    // And one started then is not recorded, and runs.
    const after = engine(["-e", "process.exit(7)"]);
    await until(() => after.exitCode !== null);
    expect(after.exitCode).toBe(7);
    expect(error).not.toHaveBeenCalled();
  }, 30_000);

  it("are stopped at the next start when they outlived a crash, and only what was left alone is said beside it", async () => {
    const dataDir = tempDir();
    const crashed = openHdb({ dataDir, appVersion: "9.9.9" });
    for (const [id, pid] of [["p-1", 9001], ["p-2", 9002], ["p-3", 9003]] as const) {
      crashed.db.prepare("INSERT INTO run_processes (id, pid, pgid, os_start_time, exe, boot_id, state, started_at) VALUES (?, ?, ?, ?, '/bin/engine', ?, 'live', 1)").run(id, pid, process.platform === "win32" ? null : pid, `t${pid}`, crashed.bootId);
    }
    crashed.close();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { control, signals } = watched((pid) => (pid === 9002 ? undefined : { startTime: `t${pid}`, exe: "/bin/engine", orphan: pid === 9001 }));
    const store = openStore({ dataDir, appVersion: "9.9.9", processControl: control, orphanGraceMs: 10 });
    await store.sweep.done;
    expect(signals).toEqual(["SIGTERM 9001", "SIGKILL 9001"]);
    expect(rowsOf(store).map((row) => [row.pid, row.state])).toEqual([[9001, "reaped"], [9002, "gone"], [9003, "live"]]);
    const said = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[processes]"));
    expect(said).toEqual(["[processes] 1 engine process(es) left running by an earlier start stopped; 1 already gone", expect.stringMatching(/process 9003 of an earlier start left alone: .*second Hattera/)]);
  });

  it("do not hold up a start that the system does not answer", async () => {
    const dataDir = tempDir();
    const crashed = openHdb({ dataDir, appVersion: "9.9.9" });
    crashed.db.prepare("INSERT INTO run_processes (id, pid, pgid, os_start_time, exe, boot_id, state, started_at) VALUES ('p-1', 9001, 9001, 't', '/bin/engine', ?, 'live', 1)").run(crashed.bootId);
    crashed.close();
    const store = openStore({ dataDir, appVersion: "9.9.9", processControl: { facts: async () => new Map(), members: async () => new Map(), look: () => new Promise(() => {}), signal: () => undefined } });
    await store.start();
    expect(currentStore()).toBe(store);
  });

  it("start as before when the store did not open: nothing is recorded, nothing is ended", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, HDB_FILE_NAME), "no database");
    const signal = vi.fn();
    expect(() => openStore({ dataDir, appVersion: "9.9.9", processControl: { facts: async () => new Map(), members: async () => new Map(), look: async () => new Map(), signal } })).toThrow(/damaged/);
    const child = engine(["-e", "process.exit(7)"]);
    await until(() => child.exitCode !== null);
    expect(child.exitCode).toBe(7);
    expect(signal).not.toHaveBeenCalled();
  });

  it("run on when they cannot be recorded, which is said once until it works again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = openStore({ dataDir: tempDir(), appVersion: "9.9.9" });
    const said = () => error.mock.calls.filter(([line]) => /could not record process/.test(String(line))).length;
    const hide = () => store.hdb.db.exec("ALTER TABLE run_processes RENAME TO hidden");
    const show = () => store.hdb.db.exec("ALTER TABLE hidden RENAME TO run_processes");
    hide();
    const children = [engine(), engine()];
    expect(children.every((child) => alive(child.pid!))).toBe(true);
    expect(said()).toBe(1);
    show();
    engine();
    hide();
    engine();
    show();
    expect(said()).toBe(2);
    expect(rowsOf(store)).toHaveLength(1);
  });

  it("leave no row of an ended one for longer than 90 days, unless a run owns it", () => {
    const { hdb } = twoBoots();
    const processes = createProcessStore(hdb);
    hdb.db.exec("PRAGMA foreign_keys = OFF");
    const add = hdb.db.prepare("INSERT INTO run_processes (id, pid, boot_id, state, started_at, ended_at, run_id) VALUES (?, 1, ?, ?, 1, ?, ?)");
    add.run("old", hdb.bootId, "exited", 99, null);
    add.run("young", hdb.bootId, "exited", 100, null);
    add.run("live", hdb.bootId, "live", null, null);
    add.run("of-a-run", hdb.bootId, "exited", 99, "run-1");
    processes.prune(100);
    expect((hdb.db.prepare("SELECT id FROM run_processes ORDER BY id").all() as { id: string }[]).map((row) => row.id)).toEqual(["live", "of-a-run", "young"]);
  });

  it("show in the health of routing while it runs, and no longer", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    spine.hdb.db.exec("ALTER TABLE run_processes RENAME TO hidden");
    engine();
    expect(spineHealth()).toMatchObject({ status: "failing", lastOperation: "process-register", lastKind: "may" });
    spine.hdb.db.exec("ALTER TABLE hidden RENAME TO run_processes");
    engine();
    expect(spineHealth()).toMatchObject({ status: "recovered", failingOperations: [] });
    stopSpine();
    spine.hdb.db.exec("ALTER TABLE run_processes RENAME TO hidden");
    engine();
    expect(spineHealth()).toMatchObject({ status: "recovered", failures: 1 });
  });
});
