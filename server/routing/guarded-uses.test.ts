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
import { chooseJobModel, chooseLeadTurn, chooseLevelModel, chooseSessionModel, jobLevelOf, endRoomRun, hasRoomOverride, hasSessionModel, levelProblem, noteRunTokens, planRoomTurn, roomRunSelection, roomRunUsageSelection, runningRunSessions, sessionModelsOf, fittingRoute, releaseSessionModel, setSessionModel, settleDelegatedRun, spineChoosesTurn, spineOwnsThread, SpineStoreError, startRoomRun, turnRouteRefusedTool, type SessionRoute } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { RouteRefusedError } from "./session-models.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import type { EngineCapability } from "../../shared/routing.ts";

const SPINE = join(dirname(fileURLToPath(import.meta.url)), "spine.ts");

/** Each guarded use in spine.ts, by operation. */
const CLASSIFIED: Record<string, "must" | "may"> = {
  "session-started": "may",
  "usage-fields": "may",
  "owns-thread": "must",
  "selects-turn": "must",
  "delegated-run": "must",
  "run-money": "must",
  "turn-money": "must",
  "run-level": "must",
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
  "session-model": "must",
  "job-model": "must",
  "job-level": "must",
  "job-model-read": "must",
  "run-jobs": "may",
  "session-models-read": "may",
  "session-model-set": "must",
  "session-model-release": "must",
  "level-model": "must",
  "level-problem": "may",
  "room-override": "must",
  "run-tool-call": "may",
  "reconcile-queued": "may",
  "cancel-run": "must",
  "cancel-request": "may",
  "cancel-unstarted": "may",
  "after-wake": "may",
  "run-lease": "must",
  "run-handover": "must",
  "run-turn-read": "may",
  "run-turn-check": "must",
  "folder-workspace": "may",
  "chain-step": "may",
  "workspace-places": "may",
};

afterEach(() => {
  stopRoutingSpine();
  vi.restoreAllMocks();
});

const selection = { instanceId: "instance-a", model: "model-a" };
const start = () => startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-guarded-")), appVersion: "9.9.9" });
/** The router's world over the spine's own (empty) pool. */
const route: SessionRoute = {
  world: (spine) => ({ pool: spine.pool.list([]), engines: [], models: () => null, quota: UNKNOWN_HEADROOM, now: 1 }),
  roles: (spine) => spine.roles.list({ chiefBotIds: [] }),
  waitsForYes: () => false,
  chiefBotIds: [],
};

describe("guarded uses in spine.ts", () => {
  it("are each classified must or may, once per operation, and match the classified list", () => {
    const source = readFileSync(SPINE, "utf8");
    const calls = [...source.matchAll(/\bguarded(?:Later)?\(/g)].length; // the definition is guarded<T>(
    const uses = [...source.matchAll(/\bguarded(?:Later)?\(\s*"(must|may)",\s*"([a-z-]+)"/g)].map((match) => [match[2]!, match[1]!] as const);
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
    expect(() => planRoomTurn("thread-1", "bot-1", selection, route)).toThrow(SpineStoreError);
    expect(spineHealth()).toMatchObject({ status: "failing", failures: 1, lastOperation: "room-plan", lastKind: "must", failingOperations: ["room-plan"] });
    expect(spineHealth().lastMessage).toContain("could not choose the model of thread thread-1");
    spine.hdb.db.exec("ALTER TABLE room_thread_overrides_hidden RENAME TO room_thread_overrides");
    // A6: with nothing else deciding, the turn runs on its frozen thread pick, never the bot's default.
    spine.sessionModels.setByPerson("thread-1", "bot-1", { instanceId: "instance-b", model: "model-b" }, "person");
    expect(planRoomTurn("thread-1", "bot-1", selection, route)).toEqual({ selection: { instanceId: "instance-b", model: "model-b" }, source: "owner_override" });
    expect(spineHealth()).toMatchObject({ status: "recovered", failures: 1, failingOperations: [] });
  });

  it("must: a routine's run at a level never passes over a room's own model, or its level, when they cannot be read", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE room_thread_overrides RENAME TO room_thread_overrides_hidden");
    expect(() => hasRoomOverride("thread-1", "bot-1")).toThrow(/could not choose the model of thread thread-1/);
    const unreadable: SessionRoute = { ...route, world: () => { throw new Error("no such table"); } };
    expect(() => chooseLevelModel("bot-1", "normal", "ask", unreadable)).toThrow(SpineStoreError);
    // Asked before a start: it stays on hold, and nothing else is chosen.
    expect(levelProblem([{ id: "bot-1", approvalMode: "ask" }], "normal", unreadable)).toBe("no-model");
    expect(spineHealth()).toMatchObject({ status: "failing", failingOperations: ["level-model", "level-problem", "room-override"] });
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
    const pool = () => poolOf([]);
    expect(() => chooseLeadTurn("thread-1", "bot-1", pool, ["bot-1"])).toThrow(SpineStoreError);
    expect(spineHealth()).toMatchObject({ status: "failing", lastOperation: "lead-turn", lastKind: "must" });
    spine.hdb.db.exec("ALTER TABLE lead_selection_hidden RENAME TO lead_selection");
    expect(chooseLeadTurn("thread-1", "bot-1", pool, ["bot-1"])).toBeNull();
    expect(spineHealth().status).toBe("recovered");
  });

  it("an empty pool refuses the turn with the router's words and leaves the spine's health alone (A6)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    start();
    // The pool is empty: the router cannot pick, so nothing runs and nothing
    // is frozen. hattera.db answered every read: this is not a store failure,
    // so it is not wrapped as one and the health stays ok (a fresh install
    // once read "Model routing cannot read or write its records" here).
    expect(() => chooseSessionModel("thread-1", "bot-1", route)).toThrow(RouteRefusedError);
    expect(() => chooseSessionModel("thread-1", "bot-1", route)).toThrow(/No model can do the general role's work now/);
    expect(() => planRoomTurn("thread-2", "bot-1", selection, route)).toThrow(RouteRefusedError);
    expect(() => planRoomTurn("thread-2", "bot-1", selection, route)).not.toThrow(SpineStoreError);
    expect(spineHealth()).toMatchObject({ status: "ok", failures: 0, failingOperations: [] });
    // The turn's row says so plainly and links to the pool's first-run step.
    let refused: unknown;
    try {
      chooseSessionModel("thread-1", "bot-1", route);
    } catch (error) {
      refused = error;
    }
    const tool = turnRouteRefusedTool("Scout", refused as RouteRefusedError);
    expect(tool.settingsLink).toBe(settingsPath("routing", settingsSpot.poolSetup));
    expect(tool.name).toMatch(/^error: Scout's turn did not run: there is no model yet that can serve the general role\./);
    expect(tool.name).toContain("Sign in to an engine in Settings, AI, Model providers");
    expect(tool.name).not.toContain("hattera.db");
  });

  it("must: a thread's model that cannot be read throws instead of running on the bot's default, and is recorded (A6)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = start();
    spine.hdb.db.exec("ALTER TABLE thread_selections RENAME TO thread_selections_hidden");
    expect(() => chooseSessionModel("thread-1", "bot-1", route)).toThrow(SpineStoreError);
    expect(() => planRoomTurn("thread-2", "bot-1", selection, route)).toThrow(SpineStoreError);
    expect(() => setSessionModel("thread-1", "bot-1", selection, "person")).toThrow(SpineStoreError);
    expect(() => releaseSessionModel("thread-1", "bot-1", "person")).toThrow(SpineStoreError);
    expect(sessionModelsOf("bot-1", [])).toBeNull();
    expect(spineHealth().failingOperations).toEqual(["room-plan", "session-model", "session-model-release", "session-model-set", "session-models-read"]);
    spine.hdb.db.exec("ALTER TABLE thread_selections_hidden RENAME TO thread_selections");
    expect(setSessionModel("thread-1", "bot-1", selection, "person")).toMatchObject({ selection, source: "person" });
    expect(chooseSessionModel("thread-1", "bot-1", route)).toEqual({ selection, picked: false, source: "person" });
  });

  it("a bot that serves the lead role is never routed: no thread pick, and with no lead selection set its group turns run on its default", () => {
    const spine = start();
    const lead: SessionRoute = { ...route, chiefBotIds: ["chief"] };
    expect(chooseSessionModel("thread-1", "chief", lead)).toBeNull();
    expect(chooseJobModel("thread-1", "chief", { level: "hard" }, lead)).toBeNull();
    expect(jobLevelOf("thread-1", "chief")).toBeNull();
    expect(planRoomTurn("thread-1", "chief", selection, lead)).toEqual({ selection, source: "bot_default" });
    expect(spine.sessionModels.get("thread-1", "chief")).toBeNull();
    expect(sessionModelsOf("chief", ["chief"])).toEqual({ routed: false, threads: new Map(), delegated: new Set() });
    expect(spineChoosesTurn("thread-1", "chief", ["chief"])).toBe(false);
    expect(spineChoosesTurn("thread-1", "bot-1", ["chief"])).toBe(true);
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
    expect(planRoomTurn("thread-1", "bot-1", selection, route)).toEqual({ selection, source: "bot_default" });
    expect(chooseSessionModel("thread-1", "bot-1", route)).toBeNull();
    expect(setSessionModel("thread-1", "bot-1", selection, "person")).toBeNull();
    expect(sessionModelsOf("bot-1", [])).toBeNull();
    expect(startRoomRun("thread-1", "bot-1", { selection, source: "bot_default" }, { ownSession: true })).toBeNull();
    expect(settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" })).toBeNull();
    expect(() => planRoomTurn("thread-1", "bot-1", selection, route, { askNodeId: "ask-1" } as never)).toThrow("the routing spine is off");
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

describe("a thread that not every engine can work in", () => {
  const engine = (instanceId: string): EngineCapability => ({
    instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
    effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
    contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
  });
  const entry = (instanceId: string): FixtureEntry => ({
    instanceId, model: `model-${instanceId}`, variant: "", vendor: instanceId, vendorSource: "engine", tier: "standard", status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
  });
  const over = (...ids: string[]): SessionRoute => ({ ...route, world: () => ({
    pool: poolOf(ids.map(entry)), engines: ids.map(engine), models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false }), quota: UNKNOWN_HEADROOM, now: 1 }) });
  const limits = { unfit: (instanceId: string) => instanceId === "first", unfitWhy: "it cannot work without commands", noneFits: "Give this bot another model." };
  const chosen = (threadId: string, by: SessionRoute) => chooseSessionModel(threadId, "bot-1", by, undefined, true)!.selection.instanceId;

  it("gets one that can, at its first turn, at a level and in place of an earlier choice of the router's", () => {
    start();
    const both = over("first", "second");
    expect(chosen("thread-1", both)).toBe("first");
    expect(chosen("thread-2", fittingRoute(both, limits))).toBe("second");
    expect(chooseLevelModel("bot-1", "normal", "ask", fittingRoute(both, limits)).instanceId).toBe("second");
    // It is marked after its first turn, and stays on what it got then.
    expect(chosen("thread-1", fittingRoute(both, limits))).toBe("second");
    expect(chosen("thread-1", both)).toBe("second");
  });

  it("gives a job its model as it is sent, kept by its turns and with the level it was said to be", () => {
    start();
    const both = over("first", "second");
    expect(jobLevelOf("job-1", "bot-1")).toBeNull();
    expect(hasSessionModel("job-1", "bot-1")).toBe(false);
    expect(chooseJobModel("job-1", "bot-1", { level: "hard", judged: true }, both)).toEqual({ selection: { instanceId: "first", model: "model-first" }, picked: true });
    expect(jobLevelOf("job-1", "bot-1")).toEqual({ said: "hard", counted: "hard" });
    expect(hasSessionModel("job-1", "bot-1")).toBe(true);
    expect(chooseSessionModel("job-1", "bot-1", both)).toMatchObject({ picked: false, selection: { instanceId: "first" } });
    // Said again, it keeps its model; chosen again, it is still hard work.
    expect(chooseJobModel("job-1", "bot-1", { level: "easy", judged: true }, both)).toMatchObject({ picked: false });
    expect(chosen("job-1", fittingRoute(both, limits))).toBe("second");
    expect(jobLevelOf("job-1", "bot-1")).toEqual({ said: "hard", counted: "hard" });
    // Nobody said: normal. A person's own choice has no level.
    chooseJobModel("job-2", "bot-1", { judged: true }, both);
    expect(jobLevelOf("job-2", "bot-1")).toEqual({ said: "normal", counted: "normal" });
    // With points left open it counts as normal, and stays said to be easy.
    chooseJobModel("job-4", "bot-1", { level: "easy", openPoints: 1, judged: true }, both);
    expect(jobLevelOf("job-4", "bot-1")).toEqual({ said: "easy", counted: "normal" });
    setSessionModel("job-2", "bot-1", selection, "person");
    expect(jobLevelOf("job-2", "bot-1")).toBeNull();
    expect(() => chooseJobModel("job-3", "bot-1", { level: "hard" }, route)).toThrow(RouteRefusedError);
  });

  it("says why when none can, and leaves the person's own choice to the turn's refusal", () => {
    start();
    expect(() => chosen("thread-1", fittingRoute(over("first"), limits))).toThrow(/Give this bot another model\./);
    expect(() => chooseLevelModel("bot-1", "normal", "ask", fittingRoute(over("first"), limits))).toThrow(/Give this bot another model\./);
    setSessionModel("thread-2", "bot-1", { instanceId: "first", model: "model-first" }, "person");
    expect(chosen("thread-2", fittingRoute(over("first", "second"), limits))).toBe("first");
  });
});
