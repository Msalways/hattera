// P2-08 acceptance tests: one segment per engine turn inside a run, written
// before the turn is dispatched. Every test uses its own temporary data
// folder; nothing here reads or writes a live data folder.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { appendUsage, flushUsageLedger, readUsage } from "../usage-ledger.ts";
import { createRunStore } from "./runs.ts";
import { writtenFilesOf } from "./segments.ts";
import { createOutbox } from "./outbox.ts";
import { reconcile } from "./reconcile.ts";
import { createTimerService } from "./timers.ts";
import { noteDelegatedRunStarting, noteRunToolCall, noteSessionStarted, settleDelegatedRun, spineUsageFields } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
});

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const selection = { instanceId: "engine-a", model: "model-1" };

function store(dataDir = tempDir("omb-segments-")) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, runs: createRunStore(hdb) };
}

/** A delegated run opened through the spine, in its own thread. */
function delegated(threadId = "thread-1") {
  const dataDir = tempDir("omb-segments-spine-");
  const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
  const run = spine.delegations.open({ botId: "worker", threadId, requested: selection, audience: ["owner"] });
  return { dataDir, spine, run };
}

describe("run segments (P2-08)", () => {
  it("gives a delegated run with two turns two segments, the second a continuation, and each usage row its segment", async () => {
    const { dataDir, spine, run } = delegated();
    expect(spine.runs.segments.list(run.id)).toEqual([]);

    noteDelegatedRunStarting("thread-1");
    const [first] = spine.runs.segments.list(run.id);
    expect(first).toMatchObject({ runId: run.id, seq: 1, reason: "initial", status: "running", instanceId: "engine-a", accountRef: "engine-a", modelRequested: "model-1", toolCalls: 0, endedAt: null });
    const firstFields = spineUsageFields("thread-1", "worker");
    expect(firstFields).toMatchObject({ runId: run.id, segmentId: first.id });
    await appendUsage(dataDir, { botId: "worker", botName: "Worker", threadId: "thread-1", instanceId: "engine-a", driverKind: "fake", model: "model-1", input: 10, output: 5, costUsd: null, trigger: { kind: "owner" }, ...firstFields });

    // The worker takes a second turn in the same run (a continuation),
    // written before that turn is dispatched.
    noteDelegatedRunStarting("thread-1");
    const segments = spine.runs.segments.list(run.id);
    expect(segments.map((segment) => [segment.seq, segment.reason, segment.status, segment.stopReason])).toEqual([
      [1, "initial", "ended", "continued"],
      [2, "continuation", "running", null],
    ]);
    const secondFields = spineUsageFields("thread-1", "worker");
    expect(secondFields).toMatchObject({ runId: run.id, segmentId: segments[1].id });
    await appendUsage(dataDir, { botId: "worker", botName: "Worker", threadId: "thread-1", instanceId: "engine-a", driverKind: "fake", model: "model-1", input: 7, output: 3, costUsd: null, trigger: { kind: "owner" }, ...secondFields });
    await flushUsageLedger(dataDir);
    const rows = readUsage(dataDir, { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });
    expect(rows.map((row) => [row.runId, row.segmentId])).toEqual([[run.id, first.id], [run.id, segments[1].id]]);

    settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" });
    expect(spine.runs.segments.list(run.id).map((segment) => [segment.status, segment.stopReason])).toEqual([["ended", "continued"], ["ended", "succeeded"]]);
    expect(spine.runs.segments.open(run.id)).toBeNull();
  });

  it("opens a resume segment when a waiting run runs again, never changing the model", () => {
    const { runs } = store();
    const run = runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: "t", sessionKey: "t" });
    runs.transition(run.id, "running");
    runs.transition(run.id, "waiting", { waitKind: "quota" });
    expect(runs.segments.open(run.id)).toBeNull();
    runs.transition(run.id, "running");
    runs.transition(run.id, "interrupted", { reason: "restart" });
    expect(runs.segments.list(run.id).map((segment) => [segment.seq, segment.reason, segment.status, segment.stopReason, segment.modelRequested])).toEqual([
      [1, "initial", "ended", "waiting", "model-1"],
      [2, "resume", "interrupted", "interrupted", "model-1"],
    ]);
  });

  it("runs at most one segment of a run at a time", () => {
    const { runs, hdb } = store();
    const run = runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: "t", sessionKey: "t" });
    runs.transition(run.id, "running");
    expect(() => runs.segments.begin(run, "recovery")).toThrow(/already has running segment 1/);
    // The database refuses it as well, whoever writes.
    expect(() => hdb.db.prepare(`INSERT INTO run_segments (id, run_id, seq, reason, instance_id, model_requested, status, started_at, boot_id)
      VALUES ('x', ?, 2, 'recovery', 'engine-a', 'model-1', 'running', 1, ?)`).run(run.id, hdb.bootId)).toThrow(/UNIQUE/);
  });

  it("leaves a running segment the boot pass can see when the process dies after the insert and before the driver call", async () => {
    const dataDir = tempDir("omb-segments-crash-");
    const runId = await crashChild(dataDir);

    const { hdb, runs } = store(dataDir);
    const cut = runs.segments.cut();
    expect(cut.map((segment) => [segment.runId, segment.seq, segment.status, segment.toolCalls])).toEqual([[runId, 1, "running", 0]]);
    expect(runs.get(runId)?.status).toBe("running");

    // The boot reconciler ends the cut turn with its run (no requester to
    // hand a rerun back to).
    const timers = createTimerService(hdb);
    reconcile({ db: hdb.db, runs, timers, outbox: createOutbox(hdb, timers), now: Date.now });
    expect(runs.get(runId)).toMatchObject({ status: "interrupted", interruptReason: "crash" });
    expect(runs.segments.list(runId).map((segment) => [segment.status, segment.stopReason])).toEqual([["interrupted", "interrupted"]]);
    expect(runs.segments.cut()).toEqual([]);
  }, 30_000);

  it("counts a turn's tool calls, zero when it made none, and each written file once", () => {
    const { run: quiet, spine } = delegated("quiet");
    noteDelegatedRunStarting("quiet");
    settleDelegatedRun("quiet", { ok: true, reply: "nothing to do", failure: "" });
    expect(spine.runs.segments.list(quiet.id)).toMatchObject([{ toolCalls: 0, filesTouched: 0, status: "ended" }]);

    const busy = spine.delegations.open({ botId: "worker", threadId: "busy", requested: selection, audience: ["owner"] });
    noteDelegatedRunStarting("busy");
    noteRunToolCall("busy", "worker", { type: "read", paths: ["a.ts"] });
    noteRunToolCall("busy", "worker", { type: "edit", path: "a.ts", added: 1, removed: 0, hunks: [] });
    noteRunToolCall("busy", "worker", { type: "edit", path: "a.ts", added: 2, removed: 1, hunks: [], otherPaths: ["b.ts"] });
    noteRunToolCall("busy", "worker", { type: "file_saved", path: "c.ts", lines: 3 });
    noteRunToolCall("busy", "worker");
    // A bot with no live run in the thread counts nowhere.
    noteRunToolCall("busy", "someone-else", { type: "file_saved", path: "d.ts", lines: 1 });
    expect(spine.runs.segments.open(busy.id)).toMatchObject({ toolCalls: 5, filesTouched: 3 });
  });

  it("records what the engine said it runs on the open segment, and its session handle without exposing it", () => {
    const { spine, run } = delegated("t-actual");
    noteDelegatedRunStarting("t-actual");
    noteSessionStarted({ threadId: "t-actual", botId: "worker", model: "model-1-2026", modelSource: "engine", engineRef: "engine-session-42" });
    const segment = spine.runs.segments.open(run.id)!;
    expect(segment).toMatchObject({ modelActual: "model-1-2026", actualSource: "engine_reported" });
    expect(Object.keys(segment)).not.toContain("engineRef");
    const stored = spine.hdb.db.prepare("SELECT engine_ref FROM run_segments WHERE id = ?").get(segment.id) as { engine_ref: string };
    expect(stored.engine_ref).toBe("engine-session-42");
  });

  it("reads the files a call writes only from mapped write facts", () => {
    expect(writtenFilesOf(undefined)).toEqual([]);
    expect(writtenFilesOf({ type: "command", command: "echo hi > x" })).toEqual([]);
    expect(writtenFilesOf({ type: "edit", path: "a", added: 0, removed: 0, hunks: [], otherPaths: ["b"] })).toEqual(["a", "b"]);
    expect(writtenFilesOf({ type: "file_saved", path: "c", lines: 1 })).toEqual(["c"]);
  });

  it("never reads engine_ref outside server/drivers/", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const self = relative(root, fileURLToPath(import.meta.url));
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      const path = relative(root, file);
      if (path === self || path.startsWith(`server${sep}drivers${sep}`)) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (/SELECT[^;]*\*[^;]*FROM\s+run_segments|run_segments\.\*/i.test(line)) offenders.push(`${path}:${index + 1} selects every column of run_segments`);
        if (!/engine_ref/.test(line)) return;
        const allowed = (path === join("server", "hdb", "migrations", "0059_run_segments.ts"))
          || (path === join("server", "routing", "segments.ts") && /UPDATE run_segments SET engine_ref = \?|^\s*(\/\/|\/\*\*|\*)/.test(line));
        if (!allowed) offenders.push(`${path}:${index + 1} ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

/** Every .ts, .tsx, .mjs and .cjs file under server, shared, src and scripts. */
function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|cjs)$/.test(name)) out.push(path);
    }
  };
  for (const top of ["server", "shared", "src", "scripts"]) walk(join(root, top));
  return out;
}

/** Runs the crash child; resolves with the run id it printed before dying. */
function crashChild(dataDir: string): Promise<string> {
  const child = fileURLToPath(new URL("../testing/segment-crash-child.ts", import.meta.url));
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", child, dataDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      // Windows has no signals: a process that kills itself ends with 1, and
      // unlike one that failed it says nothing.
      const killed = process.platform === "win32" ? code === 1 && !stderr : signal === "SIGKILL";
      if (killed && stdout.trim()) resolve(stdout.trim());
      else reject(new Error(`crash child ended with ${signal ?? code}: ${stderr}`));
    });
  });
}
