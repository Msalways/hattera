// P2-13 acceptance tests for the cancel cascade, on the routing spine
// without the harness. The runtime's part (the worker's engine turn and its
// unstarted handoff) is the `stopLive` hook, recorded here; processes are
// the process table with a fake control that records signals. The thread
// stop, room stop and route wiring end to end are CI only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cancelRequestedFrom, cancelRun, cancelUnstartedOf, PARENT_CANCELLED, type CancelDeps } from "./cancel.ts";
import type { OutboxRow } from "./outbox.ts";
import { createProcessStore, type ProcessControl } from "./processes.ts";
import type { NewRun, Run } from "./runs.ts";
import { startSpineTimers, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const selection = { instanceId: "engine-a", model: "model-1" };
const lead = { botId: "lead", threadId: "lead-thread" };

interface World {
  spine: RoutingSpine;
  deps: CancelDeps;
  signals: { pid: number; signal: string }[];
  stoppedLive: string[];
  wakes: OutboxRow[];
}

async function world(): Promise<World> {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-cancel-")), appVersion: "1.2.3" });
  const wakes: OutboxRow[] = [];
  spine.outbox.handle("wake_requester", (row) => void wakes.push(row));
  spine.timers.handle("run_resume", () => {});
  await startSpineTimers();
  const signals: { pid: number; signal: string }[] = [];
  const control: ProcessControl = { facts: () => new Map(), members: async () => new Map(), look: async () => new Map(), signal: (row, signal) => void signals.push({ pid: row.pid, signal }) };
  const processes = createProcessStore(spine.hdb, Date.now, control);
  const stoppedLive: string[] = [];
  const deps: CancelDeps = { runs: spine.runs, outbox: spine.outbox, timers: spine.timers, processes, stopLive: (run) => void stoppedLive.push(run.id), graceMs: 0 };
  return { spine, deps, signals, stoppedLive, wakes };
}

const delegated = (spine: RoutingSpine, thread: string, extra: Partial<NewRun> = {}): Run =>
  spine.runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", botId: `worker-${thread}`, threadId: thread, sessionKey: thread, requester: lead, ...extra });

describe("the cancel cascade (P2-13)", () => {
  it("stopping the lead's conversation cancels its running, waiting and queued children: no process, timer or queue entry of theirs is left", async () => {
    const { spine, deps, signals, stoppedLive, wakes } = await world();
    // One running, with an engine process of this boot, its group as spawnCli
    // registers it (Windows has none).
    const running = delegated(spine, "t-run");
    spine.runs.transition(running.id, "running");
    const engine = deps.processes as ReturnType<typeof createProcessStore>;
    const child = engine.register({ pid: 424_242, pgid: process.platform === "win32" ? null : 424_242, sessionKey: "t-run" });
    expect(child.runId).toBe(running.id);
    // One waiting on quota, with its resume timer.
    const waiting = delegated(spine, "t-wait");
    spine.runs.transition(waiting.id, "running");
    spine.runs.atomic(() => {
      spine.runs.transition(waiting.id, "waiting", { waitKind: "quota" });
      spine.timers.schedule("run_resume", waiting.id, Date.now() + 3_600_000);
    });
    // One queued in the capacity queue, on a role, with no thread yet.
    const queued = spine.runs.atomic(() => {
      const run = spine.delegations.openWaiting({ requested: selection, roleId: "builder", audience: ["owner"], requester: lead });
      spine.queue.enqueue({ kind: "run", ref: run.id, target: { kind: "role", id: "builder" }, payload: {} });
      return run;
    });
    // Another conversation's run is not touched.
    const elsewhere = delegated(spine, "t-other", { requester: { botId: "lead", threadId: "other-thread" } });

    const report = cancelRequestedFrom(deps, lead, "owner", "the owner stopped the conversation");
    expect(report.cancelled.map((run) => run.id).sort()).toEqual([running.id, waiting.id, queued.id].sort());
    for (const id of [running.id, waiting.id, queued.id]) {
      expect(spine.runs.get(id)).toMatchObject({ status: "cancelled", cancelRequestedBy: "owner" });
      expect(spine.runs.transitions(id).at(-1)?.reason).toBe(PARENT_CANCELLED);
    }
    expect(spine.runs.get(elsewhere.id)?.status).toBe("queued");
    // Processes: SIGTERM now, SIGKILL after the grace while still live.
    expect(signals).toEqual([{ pid: 424_242, signal: "SIGTERM" }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals).toEqual([{ pid: 424_242, signal: "SIGTERM" }, { pid: 424_242, signal: "SIGKILL" }]);
    // Timers and queue entries are gone; the running turn's segment ended.
    expect(spine.timers.pending({ ref: waiting.id })).toEqual([]);
    expect(spine.queue.entries()).toEqual([]);
    expect(spine.runs.segments.open(running.id)).toBeNull();
    // The runtime stopped each one's live session; the lead is told once,
    // without being woken (its own conversation was stopped).
    expect(stoppedLive.sort()).toEqual([running.id, waiting.id, queued.id].sort());
    spine.outbox.deliverAll();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ target: "lead", payload: { kind: "cancelled", runId: null, threadId: "lead-thread", wake: false } });
    expect((wakes[0]!.payload as { stopped: string[] }).stopped.sort()).toEqual([running.id, waiting.id, queued.id].sort());
  });

  it("a child delegated with detach keeps running and becomes the root of its own tree", async () => {
    const { spine, deps } = await world();
    const kept = delegated(spine, "t-kept", { onParentCancel: "detach" });
    spine.runs.transition(kept.id, "running");
    const under = delegated(spine, "t-under", { parentRunId: kept.id });
    const stopped = delegated(spine, "t-stopped");
    const report = cancelRequestedFrom(deps, lead, "owner", "stopped");
    expect(report.cancelled.map((run) => run.id)).toEqual([stopped.id]);
    expect(report.detached.map((run) => run.id)).toEqual([kept.id]);
    expect(spine.runs.get(kept.id)).toMatchObject({ status: "running", cancelRequestedAt: null, rootRunId: kept.id });
    expect(spine.runs.get(under.id)).toMatchObject({ status: "queued", rootRunId: kept.id });
  });

  it("an archived bot's work that never ran is dropped, detached or not; what started goes on with its reviews", async () => {
    const { spine, deps, stoppedLive, wakes } = await world();
    const running = delegated(spine, "t-run");
    spine.runs.transition(running.id, "running");
    const resting = delegated(spine, "t-rest");
    spine.runs.transition(resting.id, "running");
    spine.runs.transition(resting.id, "waiting", { waitKind: "quota" });
    const review = delegated(spine, "t-review", { parentRunId: running.id });
    const queued = delegated(spine, "t-queued");
    const detached = delegated(spine, "t-detached", { onParentCancel: "detach", requester: { botId: "lead", threadId: "second-thread" } });
    // Asked for while it worked on somebody else's request.
    const others = delegated(spine, "t-lead", { botId: "lead", requester: { botId: "boss", threadId: "boss-thread" } });
    spine.runs.transition(others.id, "running");
    const under = delegated(spine, "t-under", { parentRunId: others.id });
    const foreign = delegated(spine, "t-foreign", { requester: { botId: "boss", threadId: "lead-thread" } });

    const reports = cancelUnstartedOf(deps, "lead", "owner", "archived");
    const ids = (runs: Run[]) => runs.map((run) => run.id).sort();
    expect(ids(reports.flatMap((report) => report.cancelled))).toEqual(ids([queued, detached, under]));
    expect(ids(reports.flatMap((report) => report.finishing))).toEqual(ids([running, resting, review]));
    expect(stoppedLive.sort()).toEqual(ids([queued, detached, under]));
    expect([running, resting, review, others, foreign].map((run) => spine.runs.get(run.id)?.status)).toEqual(["running", "waiting", "queued", "running", "queued"]);
    // Each conversation hears what was dropped there, and wakes nobody.
    spine.outbox.deliverAll();
    expect(wakes.map((row) => row.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: "lead-thread", wake: false }), expect.objectContaining({ threadId: "second-thread", wake: false, stopped: [detached.id] })]));
    expect(wakes).toHaveLength(2);
  });

  it("cancelling a cancelled run is a no-op", async () => {
    const { spine, deps, wakes } = await world();
    const run = delegated(spine, "t-once");
    expect(cancelRun(deps, run.id, "owner", "the owner cancelled it").cancelled.map((each) => each.id)).toEqual([run.id]);
    const transitions = spine.runs.transitions(run.id).length;
    const again = cancelRun(deps, run.id, "someone else", "again");
    expect(again).toEqual({ cancelled: [], detached: [], finishing: [], noticeId: null });
    expect(spine.runs.transitions(run.id)).toHaveLength(transitions);
    expect(spine.runs.get(run.id)?.cancelRequestedBy).toBe("owner");
    spine.outbox.deliverAll();
    // Told once, and woken: only the run was cancelled, not its lead's conversation.
    expect(wakes.map((row) => (row.payload as { wake: boolean; runId: string }))).toEqual([expect.objectContaining({ wake: true, runId: run.id })]);
    expect(cancelRequestedFrom(deps, lead, "owner", "nothing left").cancelled).toEqual([]);
  });

  it("a grandchild is reached through its parent, even when the parent already ended", async () => {
    const { spine, deps } = await world();
    const root = delegated(spine, "t-root");
    spine.runs.transition(root.id, "running");
    const parent = delegated(spine, "t-parent", { parentRunId: root.id });
    spine.runs.transition(parent.id, "running");
    const grandchild = delegated(spine, "t-grand", { parentRunId: parent.id });
    const report = cancelRun(deps, root.id, "owner", "the owner cancelled it");
    expect(report.cancelled.map((run) => run.id)).toEqual([root.id, parent.id, grandchild.id]);
    expect(spine.runs.get(grandchild.id)?.rootRunId).toBe(root.id);

    // A finished parent's live child is still reached.
    const other = delegated(spine, "t-other-root");
    const done = delegated(spine, "t-done", { parentRunId: other.id });
    spine.runs.transition(done.id, "running");
    spine.runs.transition(done.id, "succeeded", { result: {} });
    const live = delegated(spine, "t-live", { parentRunId: done.id });
    expect(cancelRun(deps, other.id, "owner", "x").cancelled.map((run) => run.id)).toEqual([other.id, live.id]);
  });

  it("a finish child keeps the turn it is in and ends with it, without recovery; one in no turn stops now", async () => {
    const { spine, deps } = await world();
    const finishing = delegated(spine, "t-finish", { onParentCancel: "finish" });
    spine.runs.transition(finishing.id, "running");
    const idle = delegated(spine, "t-idle", { onParentCancel: "finish" });
    const report = cancelRequestedFrom(deps, lead, "owner", "stopped");
    expect(report.finishing.map((run) => run.id)).toEqual([finishing.id]);
    expect(report.cancelled.map((run) => run.id)).toEqual([idle.id]);
    expect(spine.runs.get(finishing.id)).toMatchObject({ status: "running", cancelRequestedBy: "owner" });
    // Its turn fails on quota: the failure table would park it; it ends instead.
    const settled = spine.delegations.settle("t-finish", { ok: false, reply: "", failure: "usage limit reached" });
    expect(settled?.recovery).toBeUndefined();
    expect(spine.runs.get(finishing.id)?.status).toBe("cancelled");
  });
});
