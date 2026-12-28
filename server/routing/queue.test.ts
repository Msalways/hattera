// P2-12 acceptance tests for the durable capacity queue, on the routing
// spine without the harness: a role run waits on its role and the first
// bound bot to free a slot takes it; first in, first out per target; a
// queued run survives a restart; a run that leaves queued leaves the line.
// The room ask's wait past 30 minutes is in room-handoffs.test.ts; the
// runtime's drain end to end is in delegate.e2e.test.ts and
// room-asks.e2e.test.ts (CI).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { failQueuedRun } from "./delegate-internal.ts";
import type { OutboxRow } from "./outbox.ts";
import type { PlanInput, QueueEntry } from "./queue.ts";
import { endQueuedWithoutHandoff, startSpineTimers, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const selection = { instanceId: "engine-a", model: "model-1" };
const requester = { botId: "lead", threadId: "lead-thread" };
const brief = (title: string) => ({ title, request: { title, brief: { goal: `Build ${title}.` } }, depth: 0, origin: { kind: "outside" } });

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-queue-"));
  const boot = () => startRoutingSpine({ dataDir, appVersion: "1.2.3" });
  return {
    boot,
    restart(): RoutingSpine {
      stopRoutingSpine();
      return boot();
    },
  };
}

/** A delegated run that waits in the line on `target`, as delegate writes it. */
function waitingRun(spine: RoutingSpine, title: string, target: { kind: "role" | "bot"; id: string }) {
  return spine.runs.atomic(() => {
    const run = spine.delegations.openWaiting({ requested: selection, audience: ["owner"], requester, ...(target.kind === "role" ? { roleId: target.id } : { botId: target.id }) });
    spine.queue.enqueue({ kind: "run", ref: run.id, target, payload: brief(title) });
    return run;
  });
}

/** Capacity as the runtime would report it: bound bots per role, free slots per bot. */
function world(bound: Record<string, string[]>, free: Record<string, number>): PlanInput {
  return {
    candidates: (entry: QueueEntry) => ({ bots: entry.target.kind === "role" ? bound[entry.target.id] ?? [] : [entry.target.id] }),
    free: (botId) => free[botId] ?? 0,
    runsToday: () => 0,
  };
}

describe("the durable capacity queue (P2-12)", () => {
  it("a role run waits on the role with no bot or thread, and the first bound bot to free a slot takes it", () => {
    const spine = fixture().boot();
    const run = waitingRun(spine, "one", { kind: "role", id: "builder" });
    expect(spine.runs.get(run.id)).toMatchObject({ status: "queued", botId: null, threadId: null, sessionKey: null, roleId: "builder" });
    const bound = { builder: ["builder-a", "builder-b"] };

    // Both bound bots at capacity: nothing starts.
    expect(spine.queue.plan(world(bound, { "builder-a": 0, "builder-b": 0 })).start).toEqual([]);
    // builder-b frees a slot first: it takes the run, not the bot that had
    // the shorter line when the run was queued.
    const plan = spine.queue.plan(world(bound, { "builder-a": 0, "builder-b": 1 }));
    expect(plan.start.map(({ entry, botId }) => [entry.ref, botId])).toEqual([[run.id, "builder-b"]]);

    // Starting it gives the run its bot and thread; it leaves the line.
    spine.runs.atomic(() => {
      spine.delegations.assign(run.id, "builder-b", "thread-b1");
      spine.queue.remove("run", run.id);
    });
    expect(spine.runs.get(run.id)).toMatchObject({ status: "queued", botId: "builder-b", threadId: "thread-b1", sessionKey: "thread-b1" });
    expect(spine.queue.entries()).toEqual([]);
    expect(spine.delegations.starting("thread-b1")?.status).toBe("running");
  });

  it("drains first in, first out per target, and the most free bot takes each in turn", () => {
    const spine = fixture().boot();
    const first = waitingRun(spine, "first", { kind: "role", id: "builder" });
    const second = waitingRun(spine, "second", { kind: "role", id: "builder" });
    const third = waitingRun(spine, "third", { kind: "role", id: "builder" });
    const named = waitingRun(spine, "named", { kind: "bot", id: "critic" });
    const bound = { builder: ["builder-a", "builder-b"] };
    expect(spine.queue.position("run", third.id)).toBe(3);
    expect(spine.queue.position("run", named.id)).toBe(1);

    // One slot for the role: the oldest run takes it, the others keep their
    // places; another target's entry still starts.
    let plan = spine.queue.plan(world(bound, { "builder-a": 1, critic: 1 }));
    expect(plan.start.map(({ entry, botId }) => [entry.ref, botId])).toEqual([[first.id, "builder-a"], [named.id, "critic"]]);
    // Three slots across two bots: each run in order, never two on one
    // slot; the third waits for the next one.
    plan = spine.queue.plan(world(bound, { "builder-a": 1, "builder-b": 2 }));
    expect(plan.start.map(({ entry, botId }) => [entry.ref, botId])).toEqual([[first.id, "builder-b"], [second.id, "builder-a"], [third.id, "builder-b"]]);
    // A run whose target can never serve it is reported, not started.
    plan = spine.queue.plan(world({}, { critic: 1 }));
    expect(plan.unservable.map(({ entry }) => entry.ref)).toEqual([first.id, second.id, third.id]);
  });

  it("a queued run survives a restart and starts when a slot frees", async () => {
    const queue = fixture();
    let spine = queue.boot();
    const run = waitingRun(spine, "durable", { kind: "role", id: "builder" });

    spine = queue.restart();
    // The reconciler keeps it, and the runtime's end of queued runs without
    // a handoff leaves it alone: it waits in the capacity queue.
    expect(spine.boot.reconciled.kept.map((kept) => kept.id)).toEqual([run.id]);
    expect(endQueuedWithoutHandoff(() => false)).toEqual([]);
    await startSpineTimers();
    expect(spine.runs.get(run.id)?.status).toBe("queued");
    const [entry] = spine.queue.entries();
    expect(entry).toMatchObject({ kind: "run", ref: run.id, target: { kind: "role", id: "builder" }, payload: brief("durable") });
    expect(spine.queue.plan(world({ builder: ["builder-a"] }, { "builder-a": 1 })).start.map(({ entry: started }) => started.ref)).toEqual([run.id]);
  });

  it("a run that leaves queued leaves the line; one that can never start fails and wakes its lead once", async () => {
    const spine = fixture().boot();
    const wakes: OutboxRow[] = [];
    spine.outbox.handle("wake_requester", (row) => void wakes.push(row));
    await startSpineTimers();
    const cancelled = waitingRun(spine, "cancelled", { kind: "role", id: "builder" });
    const orphan = waitingRun(spine, "orphan", { kind: "role", id: "designer" });
    spine.runs.transition(cancelled.id, "cancelled", { reason: "the owner stopped it" });
    expect(spine.queue.entries().map((entry) => entry.ref)).toEqual([orphan.id]);

    expect(failQueuedRun(spine, orphan, "there is no role designer any more")?.status).toBe("failed");
    expect(failQueuedRun(spine, orphan, "again")).toBeNull();
    expect(spine.queue.entries()).toEqual([]);
    expect(spine.runs.get(orphan.id)).toMatchObject({ status: "failed", failureClass: "not_started" });
    spine.outbox.deliverAll();
    expect(wakes.map((row) => [row.target, row.payload])).toEqual([["lead", { kind: "not_started", runId: orphan.id, why: "there is no role designer any more" }]]);
  });

  it("assigns a queued run its bot and thread only once, and never moves it to another bot", () => {
    const spine = fixture().boot();
    const named = waitingRun(spine, "named", { kind: "bot", id: "critic" });
    expect(() => spine.runs.assign(named.id, { botId: "builder-a", threadId: "t1", sessionKey: "t1" })).toThrow(/waits on critic/);
    spine.runs.assign(named.id, { botId: "critic", threadId: "t1", sessionKey: "t1" });
    expect(() => spine.runs.assign(named.id, { botId: "critic", threadId: "t2", sessionKey: "t2" })).toThrow(/already has thread t1/);
    spine.runs.transition(named.id, "cancelled");
    expect(() => spine.runs.assign(named.id, { botId: "critic", threadId: "t3", sessionKey: "t3" })).toThrow(/only a queued run/);
  });

  it("keeps a room ask in line behind earlier entries for its bot, once", () => {
    const spine = fixture().boot();
    const run = waitingRun(spine, "named", { kind: "bot", id: "builder-a" });
    const ask = spine.queue.enqueue({ kind: "room_ask", ref: "node-1", target: { kind: "bot", id: "builder-a" } });
    expect(spine.queue.enqueue({ kind: "room_ask", ref: "node-1", target: { kind: "bot", id: "builder-a" } }).seq).toBe(ask.seq);
    expect(() => spine.queue.enqueue({ kind: "room_ask", ref: "node-2", target: { kind: "role", id: "builder" } })).toThrow(/waits on its bot/);
    expect(spine.queue.position("room_ask", "node-1")).toBe(2);
    expect(spine.queue.plan(world({}, { "builder-a": 1 })).start.map(({ entry }) => entry.ref)).toEqual([run.id]);
  });
});
