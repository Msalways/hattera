// P2-14 acceptance tests: sleep-safe runs and keep-awake, on test clocks and
// fakes (spike SP-7, fixture part; the real sleep is the owner's, D8).
// - A 2-hour gap mid-turn: the turn is not marked stalled; awake time
//   excludes the gap, on a monotonic clock that stops in sleep and on one
//   that keeps counting.
// - A fake engine process gone during the gap: its run follows P2-11's rule
//   once, and no second turn runs beside the first.
// - Keep-awake: held exactly while runs are live with the setting on (a
//   fake helper records start and stop); nothing with it off.
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createKeepAwake, keepAwakeHelperFor, type KeepAwakeHelper } from "../keep-awake.ts";
import { TurnWatchdog, type WatchedTurn } from "../turn-watchdog.ts";
import { createAwakeClock, GAP_MIN_MS, type AwakeSources, type SleepGap } from "./awake-clock.ts";
import type { OutboxRow } from "./outbox.ts";
import { createProcessStore, type ProcessControl } from "./processes.ts";
import { CUT_BY_SLEEP, reconcileAfterWake } from "./reconcile.ts";
import type { Run } from "./runs.ts";
import { startSpineTimers, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const HOUR = 3_600_000;
const STALL = 20 * 60_000;

/** Wall and monotonic clocks the test moves; `sleep` moves the wall clock
 * and, when the monotonic clock counts sleep, that one too. */
function clocks(monotonicCountsSleep: boolean) {
  let wall = 1_700_000_000_000;
  let mono = 1_000;
  const sources: AwakeSources = { wall: () => wall, mono: () => mono };
  return {
    sources,
    awake(ms: number, step = 1_000) {
      for (let left = ms; left > 0; left -= step) {
        wall += Math.min(step, left);
        mono += Math.min(step, left);
      }
    },
    sleep(ms: number) {
      wall += ms;
      if (monotonicCountsSleep) mono += ms;
    },
  };
}

describe("the awake clock (P2-14)", () => {
  for (const monotonicCountsSleep of [false, true]) {
    it(`a 2-hour sleep mid-turn does not stall the turn; awake time leaves the gap out (monotonic ${monotonicCountsSleep ? "counts" : "stops in"} sleep)`, () => {
      const time = clocks(monotonicCountsSleep);
      const awake = createAwakeClock({ sources: time.sources });
      const wakes: SleepGap[] = [];
      awake.onWake((gap) => void wakes.push(gap));
      const stalls: WatchedTurn[] = [];
      const dog = new TurnWatchdog({ stallMs: STALL, checkMs: 60_000, onStall: (turn) => stalls.push(turn), now: () => awake.now() });
      dog.watch("t1", "worker");
      // Five minutes of a working turn, each second ticked.
      for (let second = 0; second < 300; second += 1) {
        time.awake(1_000);
        awake.check();
      }
      dog.touch("t1");
      const before = awake.now();
      time.sleep(2 * HOUR);
      // The first sweep after the wake reads the clock: no stall.
      dog.sweep();
      expect(stalls).toEqual([]);
      expect(awake.now() - before).toBeLessThan(2_000);
      expect(wakes).toEqual([expect.objectContaining({ monotonicStopped: !monotonicCountsSleep })]);
      expect(wakes[0]!.ms).toBeGreaterThanOrEqual(2 * HOUR - 1_000);
      // Real silence still stalls, counted in awake time.
      for (let second = 0; second < STALL / 1_000 + 1; second += 1) {
        time.awake(1_000);
        awake.check();
      }
      dog.sweep();
      expect(stalls.map((turn) => turn.threadId)).toEqual(["t1"]);
      // The gap was told once.
      expect(wakes).toHaveLength(1);
    });
  }

  it("takes scheduling noise for awake time, not a sleep", () => {
    const time = clocks(false);
    const awake = createAwakeClock({ sources: time.sources });
    time.awake(GAP_MIN_MS - 1, GAP_MIN_MS);
    expect(awake.check()).toBeNull();
    expect(awake.now()).toBe(GAP_MIN_MS - 1);
  });
});

const selection = { instanceId: "engine-a", model: "model-1" };
const lead = { botId: "lead", threadId: "lead-thread" };

async function spineWithProcesses() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-awake-")), appVersion: "1.2.3" });
  const wakes: OutboxRow[] = [];
  const handedBack: string[] = [];
  spine.outbox.handle("wake_requester", (row) => void wakes.push(row));
  spine.timers.handle("run_resume", (timer) => void handedBack.push(timer.ref));
  await startSpineTimers();
  const alive = new Set<number>();
  const control: ProcessControl = {
    facts: async (pids) => new Map(pids.filter((pid) => alive.has(pid)).map((pid) => [pid, { startTime: `start-${pid}`, exe: "/engine" }])),
    members: async () => new Map(),
    look: async () => new Map(),
    signal: () => {},
  };
  const processes = createProcessStore(spine.hdb, Date.now, control);
  const deps = { db: spine.hdb.db, runs: spine.runs, timers: spine.timers, outbox: spine.outbox, now: Date.now, bootId: spine.hdb.bootId, processes };
  /** A delegated run running on its worker's thread, with its engine. */
  const running = (thread: string, pid: number): Run => {
    const run = spine.runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "worker", threadId: thread, sessionKey: thread, requester: lead });
    spine.runs.transition(run.id, "running");
    const row = processes.register({ pid, pgid: pid, sessionKey: thread });
    processes.noteFacts(row.id, { startTime: `start-${pid}`, exe: "/engine" });
    alive.add(pid);
    return run;
  };
  return { spine, deps, alive, control, processes, wakes, handedBack, running };
}

const runningSegments = (spine: RoutingSpine, runId: string) => spine.runs.segments.list(runId).filter((segment) => segment.status === "running");

describe("runs after a sleep (P2-14)", () => {
  it("an engine gone during the gap: its quiet run is handed back once, and its next turn never runs beside the cut one", async () => {
    const { spine, deps, alive, handedBack, running } = await spineWithProcesses();
    const quiet = running("t-quiet", 51_001);
    const living = running("t-living", 51_002);
    alive.delete(51_001);

    const first = await reconcileAfterWake(deps);
    expect(first.rerun.map((run) => run.id)).toEqual([quiet.id]);
    expect(first.interrupted).toEqual([]);
    // The cut turn ended before anything else may start; the living one is untouched.
    expect(spine.runs.segments.list(quiet.id).at(-1)).toMatchObject({ status: "interrupted", stopReason: CUT_BY_SLEEP });
    expect(runningSegments(spine, quiet.id)).toEqual([]);
    expect(runningSegments(spine, living.id)).toHaveLength(1);
    // A second wake check decides nothing again.
    expect(await reconcileAfterWake(deps)).toEqual({ rerun: [], interrupted: [] });
    await spine.timers.fireDue();
    expect(handedBack).toEqual([quiet.id]);
    // The handed-back turn opens the run's only running turn.
    spine.delegations.starting("t-quiet");
    expect(runningSegments(spine, quiet.id).map((segment) => segment.reason)).toEqual(["rerun_after_restart"]);
    expect(spine.runs.get(quiet.id)?.status).toBe("running");
  });

  it("an engine gone during the gap after a tool call: the run is interrupted and its lead woken once", async () => {
    const { spine, deps, alive, wakes, running } = await spineWithProcesses();
    const busy = running("t-busy", 52_001);
    spine.runs.segments.noteToolCall(busy.id);
    alive.delete(52_001);
    expect((await reconcileAfterWake(deps)).interrupted.map((run) => run.id)).toEqual([busy.id]);
    expect(spine.runs.get(busy.id)).toMatchObject({ status: "interrupted", interruptReason: "crash" });
    expect(await reconcileAfterWake(deps)).toEqual({ rerun: [], interrupted: [] });
    spine.outbox.deliverAll();
    expect(wakes.map((row) => row.payload)).toEqual([{ kind: "interrupted", runId: busy.id, threadId: "t-busy", reason: "crash" }]);
  });
});

describe("asking what still runs after a sleep", () => {
  it("lets every run go on when the system does not answer", async () => {
    const { spine, deps, alive, control, running } = await spineWithProcesses();
    const run = running("t-unknown", 53_001);
    alive.clear();
    control.facts = () => Promise.reject(new Error("no answer in time"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await reconcileAfterWake(deps)).toEqual({ rerun: [], interrupted: [] });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("no answer in time"));
    logged.mockRestore();
    expect(runningSegments(spine, run.id)).toHaveLength(1);
  });

  it("asks once for all runs, and leaves alone what changed while it waited", async () => {
    const { spine, deps, alive, control, processes, running } = await spineWithProcesses();
    const cut = running("t-cut", 54_001), ended = running("t-ended", 54_002), again = running("t-again", 54_003);
    alive.clear();
    const looks: number[][] = [];
    let answer = () => {};
    control.facts = (pids) => { looks.push([...pids]); return new Promise((resolve) => { answer = () => resolve(new Map()); }); };
    const deciding = reconcileAfterWake(deps);
    // Its turn ended by itself, and another one already works in a new engine.
    spine.runs.transition(ended.id, "interrupted", { reason: "stopped", interruptReason: "crash" });
    processes.register({ pid: 54_004, pgid: 54_004, sessionKey: "t-again" });
    answer();
    expect((await deciding).rerun.map((run) => run.id)).toEqual([cut.id]);
    expect(looks).toEqual([[54_001, 54_002, 54_003]]);
    expect(runningSegments(spine, again.id)).toHaveLength(1);
  });
});

describe("keep-awake while runs are active (P2-14)", () => {
  function fakeHelper() {
    const events: string[] = [];
    const helper: KeepAwakeHelper = { name: "fake", hold: () => (events.push("start"), { release: () => void events.push("stop") }) };
    return { helper, events };
  }

  it("setting on: held exactly while runs are live", () => {
    const { helper, events } = fakeHelper();
    let active = false;
    const keep = createKeepAwake({ enabled: () => true, active: () => active, helper, report: () => {} });
    keep.sync();
    expect(events).toEqual([]);
    active = true;
    keep.sync();
    keep.sync();
    expect(events).toEqual(["start"]);
    expect(keep.holding()).toBe(true);
    active = false;
    keep.sync();
    expect(events).toEqual(["start", "stop"]);
    active = true;
    keep.sync();
    keep.stop();
    expect(events).toEqual(["start", "stop", "start", "stop"]);
  });

  it("setting off: nothing is held, and turning it off releases a hold", () => {
    const { helper, events } = fakeHelper();
    let enabled = false;
    const keep = createKeepAwake({ enabled: () => enabled, active: () => true, helper, report: () => {} });
    keep.sync();
    expect(events).toEqual([]);
    enabled = true;
    keep.sync();
    enabled = false;
    keep.sync();
    expect(events).toEqual(["start", "stop"]);
    expect(createKeepAwake({ enabled: () => true, active: () => true, helper: null, report: () => {} }).helperName()).toBeNull();
  });

  it("uses the platform's built-in helper, tied to the server's pid, and none where there is none", () => {
    const spawned: { command: string; args: readonly string[] }[] = [];
    const spawn = (command: string, args: readonly string[]) => {
      spawned.push({ command, args });
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: () => true, unref: () => {} });
      return child as never;
    };
    keepAwakeHelperFor({ platform: "darwin", desktop: false, pid: 4242, spawn, exists: (file) => file === "/usr/bin/caffeinate" })!.hold();
    keepAwakeHelperFor({ platform: "linux", desktop: false, pid: 4242, spawn, exists: (file) => file === "/usr/bin/systemd-inhibit" })!.hold();
    keepAwakeHelperFor({ platform: "win32", desktop: false, pid: 4242, spawn, exists: () => false })!.hold();
    expect(spawned.map(({ command }) => command)).toEqual(["/usr/bin/caffeinate", "/usr/bin/systemd-inhibit", "powershell.exe"]);
    expect(spawned[0]!.args).toEqual(["-i", "-w", "4242"]);
    expect(spawned[1]!.args.join(" ")).toContain("kill -0 4242");
    expect(spawned[2]!.args.join(" ")).toContain("Wait-Process -Id 4242");
    expect(keepAwakeHelperFor({ platform: "linux", desktop: false, pid: 4242, spawn, exists: () => false })).toBeNull();
    expect(keepAwakeHelperFor({ platform: "darwin", desktop: false, pid: 4242, spawn, exists: () => false })).toBeNull();
  });
});
