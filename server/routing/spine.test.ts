// The routingSpine setting and the spine's boot and shutdown hooks.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseStoredConfig, routingSpineEnabled, type AppConfig } from "../config.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import type { PlanProviderRow, PlanWindow } from "../plan-usage.ts";
import { engineCapability } from "./capabilities.ts";
import { candidates } from "./router.ts";
import { currentRoutingSpine, noteTurnError, onRoutingFactsChanged } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

describe("routingSpine setting", () => {
  it("is off by default and on only with features.routingSpine true", () => {
    expect(routingSpineEnabled({} as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: {} } as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: { routingSpine: false } } as AppConfig)).toBe(false);
    expect(routingSpineEnabled({ features: { routingSpine: true } } as AppConfig)).toBe(true);
  });

  it("survives a stored config round trip", () => {
    const stored = parseStoredConfig({ features: { routingSpine: true } });
    expect(stored).toEqual({ features: { routingSpine: true } });
    expect(routingSpineEnabled(stored)).toBe(true);
  });
});

describe("routing spine lifecycle", () => {
  it("opens hattera.db in the data folder on start and closes the boot cleanly on stop", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    expect(currentRoutingSpine()).toBeNull();
    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(currentRoutingSpine()).toBe(spine);
    expect(existsSync(join(dataDir, "hattera.db"))).toBe(true);
    const { db, bootId } = spine.hdb;
    expect(db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(bootId)).toEqual({ clean_exit: 0 });
    stopRoutingSpine();
    expect(currentRoutingSpine()).toBeNull();
    const again = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(again.hdb.db.prepare("SELECT clean_exit FROM boots WHERE id = ?").get(bootId)).toEqual({ clean_exit: 1 });
  });

  it("runs the boot pass on start: runs left running by an earlier boot are interrupted", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    const first = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    const run = first.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-a" }, selectionSource: "lead", botId: "bot-1" });
    first.runs.transition(run.id, "running");
    stopRoutingSpine();
    const second = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(second.runs.get(run.id)?.status).toBe("interrupted");
  });

  it("tells its facts listeners when what the owner's setup notices read may have changed", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    let heard = 0;
    const stop = onRoutingFactsChanged(() => { heard += 1; });
    try {
      const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
      expect(heard).toBe(1);
      const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-a" }, selectionSource: "lead", botId: "bot-1" });
      expect(heard).toBe(1);
      spine.runs.transition(run.id, "running");
      expect(heard).toBe(2);
      spine.pool.sync([]);
      expect(heard).toBe(3);
      spine.pool.patch({ leadListCap: 7 });
      expect(heard).toBe(4);
      spine.authChecks.record({ instanceId: "instance-a", model: "model-a" }, { outcome: "refused", detail: "401", checkedAt: 1, automatic: false });
      expect(heard).toBe(5);
      stopRoutingSpine();
      expect(heard).toBe(6);
    } finally {
      stop();
    }
    startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(heard).toBe(6);
  });

  it("refuses a second start while one is running", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(() => startRoutingSpine({ dataDir, appVersion: "1.2.3" })).toThrow(/already started/);
  });
});

// A4: deleting a room removes its thread rows. Its asks are append-only
// history and stay.
describe("routing spine: a deleted room's thread rows", () => {
  it("removes the room's thread records, discussions and run links, keeps its asks, and leaves other rooms alone", () => {
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-spine-")), appVersion: "1.2.3" });
    const card = { brief: "b", doneCheck: "d", openQuestions: [] };
    spine.roomThreads.insert({ threadId: "t-task", groupId: "room-1", kind: "task", card, createdBy: "owner" });
    // A row hattera.db files under the room for a thread groups.json no longer lists.
    spine.roomThreads.insert({ threadId: "t-stray", groupId: "room-1", kind: "decision", card, createdBy: "owner" });
    spine.roomThreads.insert({ threadId: "t-other", groupId: "room-2", kind: "task", card, createdBy: "owner" });
    for (const threadId of ["t-task", "t-stray", "t-overview", "t-other"]) spine.roomDiscussions.ensure(threadId);
    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-a" }, selectionSource: "lead", botId: "bot-1" });
    spine.roomThreadRuns.link("t-task", run.id);
    spine.roomAsks.record({ nodeId: "node-1", askId: "ask-1", groupId: "room-1", threadId: "t-task", botId: "bot-1", askedBy: "lead-1",
      selection: { instanceId: "instance-a", model: "model-a" }, selectionSource: "lead", reason: null }, null);
    const rows = (sql: string) => spine.hdb.db.prepare(sql).all().map((row) => Object.values(row as object)[0]);

    spine.forgetRoom("room-1", ["t-overview", "t-task"]);

    expect(rows("SELECT thread_id FROM room_threads ORDER BY thread_id")).toEqual(["t-other"]);
    expect(rows("SELECT thread_id FROM room_discussions ORDER BY thread_id")).toEqual(["t-other"]);
    expect(rows("SELECT thread_id FROM room_thread_runs")).toEqual([]);
    expect(spine.roomThreadRuns.threadOf(run)).toBeNull();
    expect(rows("SELECT node_id FROM room_asks")).toEqual(["node-1"]);
    expect(spine.runs.get(run.id)).not.toBeNull();
  });
});

describe("routing spine quota hooks (P1-12)", () => {
  const emptyRead = { fetchedAt: new Date().toISOString(), providers: [] };

  it("reads allowance at start and again after a quota failure, and marks that account limited", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-spine-"));
    const readAllowance = vi.fn(async () => emptyRead);
    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3", readAllowance, allowanceMinGapMs: 0 });
    await vi.waitFor(() => expect(readAllowance).toHaveBeenCalledTimes(1));
    const resetsAt = Date.now() + 3_600_000;
    noteTurnError({ instanceId: "instance-a", threadId: "thread-a", message: "This account has reached its weekly limit, which resets tomorrow.", resetsAt });
    expect(spine.quota.headroom("instance-a")).toMatchObject({ status: "limited", until: resetsAt });
    await vi.waitFor(() => expect(readAllowance).toHaveBeenCalledTimes(2));
  });

  it("ignores errors that are not quota failures", () => {
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-spine-")), appVersion: "1.2.3" });
    noteTurnError({ instanceId: "instance-a", threadId: "thread-a", message: "API Error: 400 invalid request", resetsAt: null });
    expect(spine.quota.headroom("instance-a")).toMatchObject({ status: "unknown" });
  });

  it("does nothing while the spine is off", () => {
    expect(() => noteTurnError({ instanceId: "instance-a", threadId: "thread-a", message: "usage limit reached", resetsAt: null })).not.toThrow();
  });
});

describe("routing spine: the router reads the quota ledger (P1-12 into P1-13)", () => {
  // Neutral placeholders: routing code and its tests name no real engine.
  const ACCOUNTS = ["account-ok", "account-low", "account-limited", "account-lead"];
  const engines: SelectableInstance[] = ACCOUNTS.map((instanceId) => ({
    instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: "model-x", options: [{ id: "model-x", label: "model-x" }] },
  }));
  const closed: PlanWindow = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
  const fiveHour = (account: string, usedPercent: number, resetsAt: number): PlanProviderRow => ({
    id: account, name: account, driver: "driver-a", plan: null, ok: true, error: null, extra: [], models: [], weekly: closed,
    fiveHour: { available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: new Date(resetsAt).toISOString() },
  });

  it("excludes a limited account and the lead's reserved one with quota-limited, and ranks a low one after an ok one", () => {
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-spine-")), appVersion: "1.2.3" });
    spine.pool.sync(engines);
    spine.pool.patch({ entries: ACCOUNTS.map((instanceId) => ({ instanceId, model: "model-x", tier: "standard", status: "in_pool" as const })) });
    const pool = spine.pool.list(engines);
    spine.roles.setLead({ selection: { instanceId: "account-lead", model: "model-x" } }, { pool, facts: () => ({ effortLevels: null, variants: [] }) });
    const now = Date.now();
    const resetsAt = now + 2 * 3_600_000;
    spine.quota.recordVendorRead({ fetchedAt: new Date(now).toISOString(), providers: [
      fiveHour("account-ok", 30, resetsAt), fiveHour("account-low", 85, resetsAt), fiveHour("account-lead", 85, resetsAt),
    ] });
    noteTurnError({ instanceId: "account-limited", threadId: "thread-a", message: "You've hit your usage limit for this session.", resetsAt: null });

    const builder = spine.roles.get("builder", { chiefBotIds: [] })!;
    const list = candidates({
      // Engines that enforce permissions per call: the builder writes (P2-23).
      pool, engines: engines.map((engine) => ({ ...engineCapability(engine, null), perCallEnforcement: true })), models: () => null, quota: spine.headroom, now,
    }, { ...builder, required: {} });
    expect(list.candidates.map((candidate) => [candidate.key.instanceId, candidate.headroom])).toEqual([["account-ok", "ample"], ["account-low", "low"]]);
    expect(Object.fromEntries(list.excluded.map((excluded) => [excluded.key.instanceId, [excluded.code, excluded.detail]]))).toEqual({
      "account-lead": ["quota-limited", expect.stringContaining("kept for the lead")],
      "account-limited": ["quota-limited", expect.stringContaining("no reset known")],
    });
    expect(list.quotaSnapshotAt).toEqual(expect.any(Number));
  });
});
