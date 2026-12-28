// UI-07 over phase 2: runs' results (P2-11) and failed runs (P2-07) and the
// routing spine's health (P2-01) as Needs you items. Each yields an item
// with a deep link the router opens; an item answered elsewhere (a failed
// run redone, a result seen on another device, the spine started or
// working again) leaves the list and a frame says so; a teammate never gets
// a health item, nor a run's owner-only text.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { needsYouForPeer, needsYouItemSchema, type NeedsYouItem } from "../../shared/api/needs-you.ts";
import { botPath, roomPath, settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { CaughtError } from "../../shared/last-resort.mjs";
import type { SpineHealthResponse } from "../../shared/routing.ts";
import type { V2Frame } from "../../shared/wire.ts";
import { frameForMember, VisibleSet, type FrameContext, type Viewer } from "../bot-visibility.ts";
import { HdbOpenError, openHdb, type Hdb } from "../hdb/open.ts";
import { clientPayload } from "../live/audience.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import { candidateId, modelMentions } from "../routing/lead-routing.ts";
import { createRunStore, type NewRun, type RunStore } from "../routing/runs.ts";
import { NEEDS_YOU_INTERVAL_MS } from "./index.ts";
import { RUNS_WINDOW_MS } from "./runs.ts";
import { createServerNeedsYou } from "./server.ts";
import type { StoreFailure } from "../hdb/store.ts";
import { DAMAGED } from "../hdb/damage.ts";
import { storeFailureItems, type SpineHealthFacts } from "./health.ts";

// Pepper everyone sees; Scout only Ada. The cart room holds Scout.
const bots = [
  { id: "pepper", threadId: "t-pepper", tasks: [{ threadId: "t-pepper" }, { threadId: "t-pepper-2" }] },
  { id: "scout", threadId: "t-scout", visibility: { people: ["ada@example.test"] }, tasks: [{ threadId: "t-scout" }] },
];
const groups = [{ id: "room-cart", threadId: "t-cart", memberIds: ["pepper", "scout"], tasks: [{ threadId: "t-cart-task" }] }];
const BOB: Viewer = { kind: "member", email: "bob@example.test" };
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const PEER = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

const NOW = 1_800_000_000_000;
const opened: Hdb[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  for (const hdb of opened.splice(0)) hdb.close();
});

const healthy: SpineHealthResponse = {
  status: "ok", start: { state: "started", at: NOW - 1_000 }, failures: 0, firstFailureAt: null, lastFailureAt: null,
  lastOperation: null, lastKind: null, lastMessage: null, failingOperations: [], recoveredAt: null,
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-needs-you-runs-"));
  const hdb = openHdb({ dataDir: dir, appVersion: "9.9.9" });
  opened.push(hdb);
  let clock = NOW - 60_000;
  const runs: RunStore = createRunStore(hdb, () => (clock += 10));
  let spine: SpineHealthFacts | null = { health: healthy, failingSince: null };
  let runsOn = true;
  const hidden = new Set<string>();
  let restarted: CaughtError | null = null;
  let storeFailed: StoreFailure | null = null;
  const frames: V2Frame[] = [];
  const needsYou = createServerNeedsYou({
    store: {
      bot: (id) => { const bot = bots.find((found) => found.id === id); return bot && { ...bot, hidden: hidden.has(id) }; },
      group: (id) => groups.find((group) => group.id === id),
      botByThread: (threadId) => bots.find((bot) => bot.tasks.some((task) => task.threadId === threadId)),
      groupByThread: (threadId) => groups.find((group) => group.threadId === threadId || group.tasks.some((task) => task.threadId === threadId)),
      onChange: () => undefined,
    },
    file: join(dir, "needs-you.json"),
    openCardsAtStart: () => [],
    routineRuns: () => [],
    routineReportsTo: () => undefined,
    waitingOwner: () => [],
    setupFacts: () => null,
    onSetupFactsChanged: () => undefined,
    runs: () => (runsOn ? runs : null),
    runMentions: (text, run) => modelMentions(text, [run], () => []),
    runEndReason: (run) => runs.transitions(run.id).at(-1)?.reason ?? null,
    spineHealth: () => spine,
    storeFailure: () => storeFailed,
    errorRestart: { last: () => restarted, seen: () => { restarted = null; } },
    broadcast: (frame) => frames.push(frame),
  });
  const settle = () => vi.advanceTimersByTime(NEEDS_YOU_INTERVAL_MS);
  const frameOf = (itemId: string) => frames.flatMap((frame) => (frame.kind === "needs_you.changed" && frame.itemId === itemId ? [frame.open] : []));
  return {
    runs, needsYou, frames, settle, frameOf, hidden,
    setClock: (at: number) => { clock = at; },
    setRunsOn: (on: boolean) => { runsOn = on; },
    setSpine: (next: SpineHealthFacts | null) => { spine = next; needsYou.healthChanged(); },
    setStoreFailure: (next: StoreFailure | null) => { storeFailed = next; needsYou.healthChanged(); },
    restarted: () => restarted,
    setRestarted: (next: CaughtError) => { restarted = next; needsYou.healthChanged(); },
  };
}

// Neutral placeholders: no real engine, vendor or model.
const delegation = (botId: string, threadId: string | undefined, more: Partial<NewRun> = {}): NewRun => ({
  kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead",
  botId, ...(threadId ? { threadId, sessionKey: `${botId}:${threadId}:${Math.random()}` } : {}), ...more,
});

describe("results and failed runs", () => {
  it("each yield an item with a deep link: the run's conversation, else the one that asked, else the run in Settings", () => {
    const f = fixture();
    const done = f.runs.create(delegation("pepper", "t-pepper-2", { requester: { botId: "pepper", threadId: "t-pepper" } }));
    f.runs.transition(done.id, "running");
    f.runs.recordResult(done.id, { status: "done", summary: "Fixed the cart total in total.ts", artifacts: [] });
    f.runs.transition(done.id, "succeeded");
    const failed = f.runs.create(delegation("scout", "t-cart-task"));
    f.runs.transition(failed.id, "running");
    f.runs.transition(failed.id, "failed", { failureClass: "quota", reason: "the account ran out" });
    const cut = f.runs.create(delegation("scout", undefined, { requester: { botId: "pepper", threadId: "t-pepper" } }));
    f.runs.transition(cut.id, "running");
    f.runs.transition(cut.id, "interrupted", { interruptReason: "crash" });
    const nowhere = f.runs.create(delegation("pepper", undefined));
    f.runs.transition(nowhere.id, "failed", { failureClass: "engine_error" });
    f.needsYou.runChanged();

    const items = f.needsYou.list().filter((item) => item.kind === "result" || item.kind === "run_failed");
    const shape = (item: NeedsYouItem) => [item.id, item.kind, item.botId, item.link, item.blocking, item.durable, item.run];
    expect(items.map(shape)).toEqual([
      [`run:${nowhere.id}`, "run_failed", "pepper", settingsPath("routing", settingsSpot.run(nowhere.id)), false, true, { runId: nowhere.id }],
      [`run:${cut.id}`, "run_failed", "scout", botPath("pepper", "t-pepper"), false, true, { runId: cut.id }],
      [`run:${failed.id}`, "run_failed", "scout", roomPath("room-cart", "t-cart-task"), false, true, { runId: failed.id }],
      [`run:${done.id}`, "result", "pepper", botPath("pepper", "t-pepper-2"), false, true, { runId: done.id }],
    ]);
    const text = Object.fromEntries(items.map((item) => [item.kind === "result" ? "result" : item.run!.runId, item.text]));
    expect(text).toEqual({ result: "Fixed the cart total in total.ts", [failed.id]: "quota: the account ran out", [cut.id]: "crash", [nowhere.id]: "engine_error" });
    expect(items.find((item) => item.id === `run:${failed.id}`)?.where).toEqual({ threadId: "t-cart-task", roomId: "room-cart" });
    expect(items.find((item) => item.id === `run:${nowhere.id}`)?.where).toBeNull();
  });

  it("a failed run whose reason carries model ids says beside it, to the owner alone, which model each is", () => {
    const f = fixture();
    const failed = f.runs.create(delegation("pepper", "t-pepper"));
    const id = candidateId({ instanceId: failed.requested.instanceId, model: failed.requested.model, variant: "" });
    f.runs.transition(failed.id, "failed", { failureClass: "no-candidate", reason: `No model can do it now: id ${id} (quota-limited)` });
    f.needsYou.runChanged();
    const item = f.needsYou.list().find((found) => found.id === `run:${failed.id}`)!;
    expect(item).toMatchObject({ text: `no-candidate: No model can do it now: id ${id} (quota-limited)`, models: [{ id, instanceId: failed.requested.instanceId, model: failed.requested.model }] });
    expect(needsYouItemSchema.parse(item)).toMatchObject({ models: [{ id }] });
    if (item.kind !== "run_failed") throw new Error("not a failed run");
    expect(needsYouForPeer(item)).not.toHaveProperty("models");
  });

  it("leave out chat and room turns, helper runs, runs with no result or still going, cancelled runs and runs ended long ago", () => {
    const f = fixture();
    const room = f.runs.create({ kind: "room_turn", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "router_top", botId: "pepper", threadId: "t-cart-task", ownSession: true });
    f.runs.transition(room.id, "failed", { failureClass: "engine_error" });
    const parent = f.runs.create(delegation("pepper", "t-pepper"));
    const child = f.runs.create(delegation("scout", "t-scout", { parentRunId: parent.id }));
    f.runs.transition(child.id, "failed", { failureClass: "quota" });
    const bare = f.runs.create(delegation("pepper", "t-pepper-2"));
    f.runs.transition(bare.id, "running");
    f.runs.transition(bare.id, "succeeded");
    const live = f.runs.create(delegation("scout", "t-cart-task"));
    f.runs.transition(live.id, "running");
    f.runs.recordResult(live.id, { status: "done", summary: "half way", artifacts: [] });
    const stopped = f.runs.create(delegation("scout", "t-scout"));
    f.runs.transition(stopped.id, "cancelled");
    f.setClock(NOW - RUNS_WINDOW_MS - 60_000);
    const old = f.runs.create(delegation("pepper", "t-pepper"));
    f.runs.transition(old.id, "failed", { failureClass: "quota" });
    f.needsYou.runChanged();
    expect(f.needsYou.list()).toEqual([]);
  });

  it("a failed run redone elsewhere leaves the list, and a frame says so", () => {
    const f = fixture();
    const failed = f.runs.create(delegation("pepper", "t-pepper"));
    f.runs.transition(failed.id, "running");
    f.runs.transition(failed.id, "failed", { failureClass: "quota" });
    f.needsYou.runChanged();
    f.settle();
    expect(f.frameOf(`run:${failed.id}`)).toEqual([true]);
    // the lead (or the owner, or recovery) runs it again
    const again = f.runs.retryWith(failed.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" });
    f.needsYou.runChanged();
    f.settle();
    expect(f.frameOf(`run:${failed.id}`)).toEqual([true, false]);
    expect(f.needsYou.list()).toEqual([]);
    // the redo failing too is a new item of its own
    f.runs.transition(again.id, "failed", { failureClass: "engine_error" });
    f.needsYou.runChanged();
    expect(f.needsYou.list().map((item) => item.id)).toEqual([`run:${again.id}`]);
  });

  it("a result seen anywhere leaves every device's list; put aside for later it stays", () => {
    const f = fixture();
    const done = f.runs.create(delegation("pepper", "t-pepper"));
    f.runs.transition(done.id, "running");
    f.runs.recordResult(done.id, { status: "done", summary: "ok", artifacts: [] });
    f.runs.transition(done.id, "succeeded");
    f.needsYou.runChanged();
    const id = `run:${done.id}`;
    f.needsYou.setRead([id], "later");
    expect(f.needsYou.list().map((item) => [item.id, item.read])).toEqual([[id, "later"]]);
    f.needsYou.setRead([id], "seen");
    expect(f.needsYou.list()).toEqual([]);
    expect(f.frameOf(id).at(-1)).toBe(false);
  });

  it("a seen result, and a failure put aside, stay so when their bot is hidden and shown again", () => {
    const f = fixture();
    const done = f.runs.create(delegation("pepper", "t-pepper"));
    f.runs.transition(done.id, "running");
    f.runs.recordResult(done.id, { status: "done", summary: "ok", artifacts: [] });
    f.runs.transition(done.id, "succeeded");
    const failed = f.runs.create(delegation("pepper", "t-pepper-2"));
    f.runs.transition(failed.id, "failed", { failureClass: "quota" });
    f.needsYou.runChanged();
    f.needsYou.setRead([`run:${done.id}`], "seen");
    f.needsYou.setRead([`run:${failed.id}`], "later");
    f.hidden.add("pepper");
    f.needsYou.runChanged();
    expect(f.needsYou.list()).toEqual([]);
    f.hidden.clear();
    f.needsYou.runChanged();
    expect(f.needsYou.list().map((item) => [item.id, item.read])).toEqual([[`run:${failed.id}`, "later"]]);
  });

  it("are left out while the spine is off, keeping what the owner saw, and listed again once it is on", () => {
    const f = fixture();
    const failed = f.runs.create(delegation("pepper", "t-pepper"));
    f.runs.transition(failed.id, "failed", { failureClass: "quota" });
    const other = f.runs.create(delegation("pepper", "t-pepper-2"));
    f.runs.transition(other.id, "failed", { failureClass: "quota" });
    f.needsYou.runChanged();
    f.needsYou.setRead([`run:${failed.id}`], "later");
    f.setRunsOn(false);
    f.needsYou.runChanged();
    expect(f.needsYou.list()).toEqual([]);
    f.setRunsOn(true);
    expect(f.needsYou.list().map((item) => [item.id, item.read])).toEqual([[`run:${other.id}`, "new"], [`run:${failed.id}`, "later"]]);
  });

  it("reach a teammate only for bots they may see, without the result or the failure", () => {
    const f = fixture();
    for (const botId of ["pepper", "scout"]) {
      const run = f.runs.create(delegation(botId, botId === "pepper" ? "t-pepper" : "t-scout"));
      f.runs.transition(run.id, "failed", { failureClass: "quota", reason: "the key sk-fixture was refused" });
    }
    f.needsYou.runChanged();
    f.settle();
    const visibleToBob = new VisibleSet(bots, groups, BOB);
    const seen = needsYouFor(PEER, f.needsYou.list(), visibleToBob);
    expect(seen.map((item) => [item.kind, item.botId])).toEqual([["run_failed", "pepper"]]);
    expect(JSON.stringify(seen)).not.toContain("sk-fixture");
    expect(needsYouFor(OWNER, f.needsYou.list(), visibleToBob)).toHaveLength(2);
  });
});

describe("spine health", () => {
  const failedStart: SpineHealthResponse = {
    ...healthy, status: "not_started",
    start: { state: "failed", at: NOW - 5_000, reason: "hattera.db is newer than this build", code: "schema_too_new", file: "/data/hattera.db", backupsDir: "/data/backups", backupFile: null },
  };

  it("a spine that did not start is one blocking item linking to the health notice, and it leaves once the spine starts", () => {
    const f = fixture();
    f.setSpine({ health: failedStart, failingSince: null });
    f.settle();
    const [item] = f.needsYou.list();
    expect(item).toMatchObject({
      id: `health:spine:not_started:${NOW - 5_000}`, kind: "health", where: null, health: { component: "spine", status: "not_started" },
      link: settingsPath("routing", settingsSpot.routingHealth), blocking: true, durable: true, text: "hattera.db is newer than this build",
    });
    expect(item).not.toHaveProperty("botId");
    f.setSpine({ health: { ...healthy, start: { state: "started", at: NOW } }, failingSince: null });
    f.settle();
    expect(f.needsYou.list()).toEqual([]);
    expect(f.frameOf(item!.id)).toEqual([true, false]);
  });

  it("a failing store informs until every operation worked again; a later spell is a new item", () => {
    const f = fixture();
    const failing = (since: number, message: string): SpineHealthFacts => ({
      health: { ...healthy, status: "failing", failures: 1, firstFailureAt: since, lastFailureAt: since, lastOperation: "run-settle", lastKind: "must", lastMessage: message, failingOperations: ["run-settle"] },
      failingSince: since,
    });
    f.setSpine(failing(NOW - 100, "database is locked"));
    expect(f.needsYou.list().map((item) => [item.id, item.blocking, item.text])).toEqual([[`health:spine:failing:${NOW - 100}`, false, "database is locked"]]);
    f.setSpine({ health: { ...healthy, status: "recovered", failures: 1, recoveredAt: NOW }, failingSince: null });
    expect(f.needsYou.list()).toEqual([]);
    f.setSpine(failing(NOW + 500, "disk I/O error"));
    expect(f.needsYou.list().map((item) => item.id)).toEqual([`health:spine:failing:${NOW + 500}`]);
    // off in config: nothing to tell
    f.setSpine(null);
    expect(f.needsYou.list()).toEqual([]);
  });

  it("a store that did not open is one item: the store's own with routing off, routing's with it on", () => {
    const f = fixture();
    const failed = (at: number) => ({ status: "not_opened" as const, error: new HdbOpenError("schema_too_new", "hattera.db has a newer schema version"), at });
    f.setStoreFailure(failed(NOW - 9_000));
    f.setSpine({ health: failedStart, failingSince: null });
    expect(f.needsYou.list()).toMatchObject([{ health: { component: "spine", status: "not_started" } }]);

    f.setSpine(null);
    const [item] = f.needsYou.list();
    expect(needsYouItemSchema.parse(item)).toEqual(item);
    expect(item).toMatchObject({ kind: "health", health: { component: "store", status: "not_opened" }, blocking: false,
      createdAt: NOW - 9_000, text: "hattera.db has a newer schema version" });
    // The next start fails the same way: nothing new to the owner.
    f.needsYou.setRead([item!.id], "seen");
    f.setStoreFailure(failed(NOW));
    expect(f.needsYou.list()).toMatchObject([{ id: item!.id, read: "seen" }]);
    f.setStoreFailure({ status: "not_opened", error: new Error("disk full"), at: NOW });
    expect(f.needsYou.list()).toMatchObject([{ read: "new", text: "disk full" }]);
    f.setStoreFailure(null);
    expect(f.needsYou.list()).toEqual([]);
  });

  it("a store that fails while it runs is one item, with routing off or on, gone once it works again", () => {
    const f = fixture();
    f.setStoreFailure({ status: "failing", error: new Error("database or disk is full"), at: NOW - 100 });
    const ids = [null, { health: { ...healthy, start: { state: "started" as const, at: NOW } }, failingSince: null }].map((spine) => {
      f.setSpine(spine);
      const items = f.needsYou.list();
      expect(items).toMatchObject([{ health: { component: "store", status: "failing" }, blocking: false, createdAt: NOW - 100, text: "database or disk is full" }]);
      expect(needsYouItemSchema.parse(items[0])).toEqual(items[0]);
      return items[0]!.id;
    });
    expect(new Set(ids)).toEqual(new Set([`health:store:failing:${NOW - 100}`]));
    // Routing says the same of itself: that one is enough.
    f.setSpine({ health: { ...healthy, status: "failing", failures: 1, lastMessage: "database or disk is full", failingOperations: ["run-settle"] }, failingSince: NOW - 50 });
    expect(f.needsYou.list()).toMatchObject([{ health: { component: "spine", status: "failing" } }]);
    f.setSpine(null);
    f.setStoreFailure(null);
    expect(f.needsYou.list()).toEqual([]);
  });

  it("says the way out of a damaged file, whoever noticed it and in whatever words", () => {
    for (const why of ["database disk image is malformed", "could not record a run: file is not a database"]) {
      expect(storeFailureItems({ status: "failing", error: new Error(why), at: 1 })[0]!.text).toBe(DAMAGED);
    }
    expect(storeFailureItems({ status: "failing", error: new Error("database or disk is full"), at: 1 })[0]!.text).toBe("database or disk is full");
    // An update that failed names its own way back, which must stay.
    const update = "Migration 0108 failed: database disk image is malformed. The copy taken before migrating is /data/copies/hattera.db.";
    expect(storeFailureItems({ status: "not_opened", error: new Error(update), at: 1 })[0]!.text).toBe(update);
  });

  it("a restart after an internal error informs once, spine or no spine, and the next one is new", () => {
    const f = fixture();
    const at = new Date(NOW - 1_000).toISOString();
    f.setRestarted({ at, origin: "uncaughtException", error: "Error (ENOSPC): no space left on device" });
    const [item] = f.needsYou.list();
    expect(needsYouItemSchema.parse(item)).toEqual(item);
    expect(item).toMatchObject({ id: `health:server:restarted:${at}`, kind: "health", health: { component: "server", status: "restarted" },
      blocking: false, createdAt: NOW - 1_000, text: "Error (ENOSPC): no space left on device" });
    f.needsYou.setRead([item!.id], "later");
    expect(f.restarted()).not.toBeNull();
    f.needsYou.setRead([item!.id], "seen");
    expect(f.needsYou.list()).toEqual([]);
    // Its life ends there: the health answer reads the same record.
    expect(f.restarted()).toBeNull();
    // Trouble that goes on stays after it is seen.
    f.setSpine({ health: failedStart, failingSince: null });
    f.needsYou.setRead([f.needsYou.list()[0]!.id], "seen");
    expect(f.needsYou.list()).toHaveLength(1);
    f.setSpine(null);
    f.setRestarted({ at: new Date(NOW).toISOString(), origin: "unhandledRejection", error: "again" });
    expect(f.needsYou.list().map((next) => next.text)).toEqual(["again"]);
  });

  it("reaches only the owner: never in a teammate's list or stream", () => {
    const f = fixture();
    f.setSpine({ health: failedStart, failingSince: null });
    f.settle();
    const visibleToBob = new VisibleSet(bots, groups, BOB);
    expect(needsYouFor(OWNER, f.needsYou.list(), visibleToBob).map((item) => item.kind)).toEqual(["health"]);
    expect(needsYouFor(PEER, f.needsYou.list(), visibleToBob)).toEqual([]);
    const ctx: FrameContext = { visible: visibleToBob, webhookBot: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
    const frames = f.frames.filter((frame) => frame.kind === "needs_you.changed");
    expect(frames).toHaveLength(1);
    for (const frame of frames) {
      const shared = clientPayload(frame as unknown as Record<string, unknown>);
      expect(shared ? frameForMember(shared, ctx, { bots: new Set(), groups: new Set() }) : undefined).toBeUndefined();
    }
  });
});
