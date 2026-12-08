// No silent spine paths (phase 1 follow-up "spine store errors fall back
// quietly"). Every hook in spine.ts reads or writes hattera.db through
// `guarded`, and each use is classified "must" (the operation fails) or
// "may" (it goes on, recorded). A new use fails the first test here until it
// is classified in CLASSIFIED below, with its reason in spine.ts. The rest
// drive the real hooks over a hattera.db with a table hidden.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { spineHealth } from "./spine-health.ts";
import {
  chooseLeadTurn, endRoomRun, noteRunTokens, planRoomTurn, roomRunSelection, roomRunUsageSelection, runningRunSessions, settleDelegatedRun, spineChoosesTurn,
  spineOwnsThread, SpineStoreError, startRoomRun, startRoutingSpine, stopRoutingSpine,
} from "./spine.ts";

const SPINE = join(dirname(fileURLToPath(import.meta.url)), "spine.ts");

/** Each guarded use in spine.ts, by operation. */
const CLASSIFIED: Record<string, "must" | "may"> = {
  "session-started": "may",
  "usage-fields": "may",
  "owns-thread": "must",
  "selects-turn": "must",
  "delegated-run": "must",
  "run-starting": "must",
  "run-tokens": "may",
  "run-settle": "must",
  "handoff-ended": "may",
  "turn-error": "may",
  "room-plan": "must",
  "room-run-start": "must",
  "room-run-end": "may",
  "running-sessions": "may",
  "room-run-selection": "must",
  "room-usage-selection": "may",
  "lead-turn": "must",
};

afterEach(() => {
  stopRoutingSpine();
  vi.restoreAllMocks();
});

const selection = { instanceId: "instance-a", model: "model-a" };
const start = () => startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-guarded-")), appVersion: "9.9.9" });

describe("guarded uses in spine.ts", () => {
  it("are each classified must or may, once per operation, and match the classified list", () => {
    const source = readFileSync(SPINE, "utf8");
    const calls = [...source.matchAll(/\bguarded\(/g)].length; // the definition is guarded<T>(
    const uses = [...source.matchAll(/\bguarded\(\s*"(must|may)",\s*"([a-z-]+)"/g)].map((match) => [match[2]!, match[1]!] as const);
    expect(uses).toHaveLength(calls);
    expect(new Set(uses.map(([operation]) => operation)).size).toBe(uses.length);
    expect(Object.fromEntries(uses)).toEqual(CLASSIFIED);
  });
});

describe("spine hooks over a failing hattera.db", () => {
  it("must: an owner's override that cannot be read throws instead of planning the bot's default, and is recorded", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE room_thread_overrides RENAME TO room_thread_overrides_hidden");
    expect(() => planRoomTurn("thread-1", "bot-1", selection)).toThrow(SpineStoreError);
    expect(spineHealth()).toMatchObject({ status: "failing", failures: 1, lastOperation: "room-plan", lastKind: "must", failingOperations: ["room-plan"] });
    expect(spineHealth().lastMessage).toContain("could not read the model override of thread thread-1");
    spine.hdb.db.exec("ALTER TABLE room_thread_overrides_hidden RENAME TO room_thread_overrides");
    expect(planRoomTurn("thread-1", "bot-1", selection)).toEqual({ selection, source: "bot_default" });
    expect(spineHealth()).toMatchObject({ status: "recovered", failures: 1, failingOperations: [] });
  });

  it("must: runs that cannot be read fail the delegated, room run and routing reads", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE runs RENAME TO runs_hidden");
    expect(() => spineOwnsThread("thread-1")).toThrow(SpineStoreError);
    expect(() => spineChoosesTurn("thread-1", "bot-1", [])).toThrow(SpineStoreError);
    expect(() => roomRunSelection("thread-1", "bot-1")).toThrow(SpineStoreError);
    expect(() => startRoomRun("thread-1", "bot-1", { selection, source: "bot_default" }, { ownSession: true })).toThrow(SpineStoreError);
    // The turn has ended: the lead reads a failed result naming why, never the raw reply.
    expect(settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" })).toMatchObject({ ok: false, reply: "" });
    expect(settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" })!.failure).toContain("could not finish the run of thread thread-1");
    expect(spineHealth().failingOperations).toEqual(["owns-thread", "room-run-selection", "room-run-start", "run-settle", "selects-turn"]);
  });

  it("must: a lead whose model choice cannot be read throws instead of running on its bot's model", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE lead_selection RENAME TO lead_selection_hidden");
    const pool = () => ({ version: 0, tiers: [], entries: [] });
    expect(() => chooseLeadTurn("thread-1", "bot-1", pool, ["bot-1"])).toThrow(SpineStoreError);
    expect(spineHealth()).toMatchObject({ status: "failing", lastOperation: "lead-turn", lastKind: "must" });
    spine.hdb.db.exec("ALTER TABLE lead_selection_hidden RENAME TO lead_selection");
    expect(chooseLeadTurn("thread-1", "bot-1", pool, ["bot-1"])).toBeNull();
    expect(spineHealth().status).toBe("recovered");
  });

  it("may: bookkeeping goes on with its fallback, and the failure is still recorded", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE runs RENAME TO runs_hidden");
    expect(() => noteRunTokens("thread-1", "bot-1", 1, 1)).not.toThrow();
    expect(() => endRoomRun("run-1", "succeeded")).not.toThrow();
    expect(runningRunSessions("bot-1")).toEqual([]);
    expect(roomRunUsageSelection("thread-1", "bot-1")).toBeNull();
    expect(spineHealth()).toMatchObject({ status: "failing", failures: 4, lastKind: "may", failingOperations: ["room-run-end", "room-usage-selection", "run-tokens", "running-sessions"] });
  });

  it("while the spine is off every hook is a no-op", () => {
    expect(spineOwnsThread("thread-1")).toBe(false);
    expect(planRoomTurn("thread-1", "bot-1", selection)).toEqual({ selection, source: "bot_default" });
    expect(startRoomRun("thread-1", "bot-1", { selection, source: "bot_default" }, { ownSession: true })).toBeNull();
    expect(settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" })).toBeNull();
    expect(() => planRoomTurn("thread-1", "bot-1", selection, { askNodeId: "ask-1" } as never)).toThrow("the routing spine is off");
  });

  it("a fresh start begins with clean health", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE runs RENAME TO runs_hidden");
    noteRunTokens("thread-1", "bot-1", 1, 1);
    expect(spineHealth().status).toBe("failing");
    stopRoutingSpine();
    start();
    expect(spineHealth()).toMatchObject({ status: "ok", failures: 0, lastMessage: null });
  });
});
