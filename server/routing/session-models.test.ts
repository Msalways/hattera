// A6 unit tests: the role a bot's own session routes by, the general role
// seeded as data, and the frozen per-thread selection with its ModelChange
// rows. Neutral names: routing code and its tests name no real engine.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { EngineCapability, ModelPrice, RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { createModelChangeLedger, type ModelChangeLedger } from "./model-changes.ts";
import { poolProposalRefusal } from "./pool-gate.ts";
import { createRoleStore, GENERAL_ROLE } from "./roles.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import { createSessionModels, RouteRefusedError, routeAtLevel, routeSession, sessionRoleFor, SESSION_MODEL_ACTOR, type SessionModels } from "./session-models.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; ledger: ModelChangeLedger; sessions: SessionModels } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-session-models-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const ledger = createModelChangeLedger(hdb);
  return { hdb, ledger, sessions: createSessionModels({ db: hdb.db, decisions: createRouteDecisionStore(hdb), ledger }) };
}

const entry = (instanceId: string, model: string, tier: string, overrides: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId, model, variant: "", vendor: `${instanceId}-vendor`, vendorSource: "engine", tier, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, ...overrides,
});
const capability = (instanceId: string): EngineCapability => ({
  instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
  contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
});
function world(entries: FixtureEntry[], prices: Record<string, ModelPrice> = {}): RouterWorld {
  return {
    pool: poolOf(entries, { version: 3 }),
    engines: [...new Set(entries.map((candidate) => candidate.instanceId))].map(capability),
    models: (key) => ({ price: prices[key.model] ?? { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false }),
    quota: UNKNOWN_HEADROOM,
    now: 1_800_000_000_000,
  };
}
const role = (roleId: string, bots: string[] = []): RolePolicy => ({
  roleId, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [], required: {}, bots, botsSource: bots.length ? "owner" : "none",
  source: "seed", updatedAt: 1,
});

describe("the role a bot's own session routes by", () => {
  const roles = [role("builder", ["bot-b"]), role("mechanical", ["bot-b"]), role("verifier", ["bot-v"]), role(GENERAL_ROLE)];

  it("is the one role the bot serves, the first by name of several, else the general role", () => {
    expect(sessionRoleFor("bot-v", roles)).toMatchObject({ ok: true, value: { roleId: "verifier" } });
    expect(sessionRoleFor("bot-b", roles)).toMatchObject({ ok: true, value: { roleId: "builder" } });
    expect(sessionRoleFor("bot-none", roles)).toMatchObject({ ok: true, value: { roleId: GENERAL_ROLE } });
  });

  it("refuses a bot with no role when there is no general role", () => {
    expect(sessionRoleFor("bot-none", roles.filter((candidate) => candidate.roleId !== GENERAL_ROLE)))
      .toEqual({ ok: false, error: expect.stringContaining("serves no role") });
  });

  it("is normal work, whatever a model costs, and is refused when there is no model at all", () => {
    const pool = [entry("acct-a", "model-dear", "standard"), entry("acct-b", "model-cheap", "standard"), entry("acct-c", "model-top", "premium")];
    const decided = routeSession(world(pool, { "model-dear": { basis: "metered", usdPerMTok: { input: 10, output: 30 }, source: "provider-listed" }, "model-cheap": { basis: "free", source: "provider-listed" } }), roles, "bot-none");
    expect(decided).toMatchObject({ ok: true, decision: { roleId: GENERAL_ROLE, level: "normal", chosen: { instanceId: "acct-a", model: "model-dear", level: "normal" }, chosenBy: "router-top" } });
    expect(routeSession(world([]), roles, "bot-none")).toMatchObject({ ok: false, error: expect.stringContaining("No model can do the general role's work now") });
  });

  it("is normal work also for a bot whose role's work is easy or hard", () => {
    const pool = [entry("acct-a", "model-top", "premium"), entry("acct-b", "model-mid", "standard"), entry("acct-a", "model-low", "economy")];
    for (const level of ["easy", "hard"] as const) {
      expect(routeSession(world(pool), [{ ...role("builder", ["bot-b"]), level }], "bot-b")).toMatchObject({ ok: true, decision: { level: "normal", chosen: { model: "model-mid" }, why: "Nobody said how hard the work is, so it counts as normal." } });
    }
  });
});

describe("a job another bot handed over, for a bot with or without a role", () => {
  const roles = [role("builder", ["bot-b"]), role(GENERAL_ROLE)];
  const pool = [entry("acct-a", "model-top", "premium"), entry("acct-b", "model-mid", "standard"), entry("acct-a", "model-low", "economy")];
  const model = (botId: string, job?: Parameters<typeof routeSession>[3]) => {
    const decided = routeSession(world(pool), roles, botId, job);
    return decided.ok ? decided.decision.chosen.model : decided.error;
  };

  it("runs on a model of the level it was said to be", () => {
    for (const botId of ["bot-none", "bot-b"]) {
      expect(model(botId, { level: "hard", judged: true })).toBe("model-top");
      expect(model(botId, { level: "normal", judged: true })).toBe("model-mid");
      expect(model(botId, { level: "easy", judged: true })).toBe("model-low");
      expect(model(botId, { judged: true })).toBe("model-mid");
    }
  });

  it("starts easy work at normal when no other bot reads the result", () => {
    expect(model("bot-none", { level: "easy" })).toBe("model-mid");
    expect(model("bot-none", { level: "hard" })).toBe("model-top");
  });

  it("keeps on its decision how hard it was said to be", () => {
    const { hdb, sessions } = open();
    const { thread } = sessions.freeze("job-1", "bot-none", () => routeSession(world(pool), roles, "bot-none", { level: "easy", levelReason: "one line", judged: true }));
    expect(createRouteDecisionStore(hdb).get(thread.routeDecisionId!)?.profile).toMatchObject({ level: "easy", levelReason: "one line", judged: true });
  });
});

describe("the general role is data in hattera.db", () => {
  it("is seeded as normal work, with no bots and no model", () => {
    const { hdb, ledger } = open();
    const general = createRoleStore(hdb, ledger).get(GENERAL_ROLE, { chiefBotIds: [] });
    expect(general).toMatchObject({ roleId: GENERAL_ROLE, level: "normal", bots: [], source: "seed" });
  });
});

describe("the frozen per-thread selection", () => {
  const pool = [entry("acct-a", "model-a", "standard"), entry("acct-b", "model-b", "standard")];
  const roles = [role(GENERAL_ROLE)];

  it("freezes the router's top candidate at the first turn, with its decision and one router ModelChange, and keeps it when the ranking moves", () => {
    const { hdb, ledger, sessions } = open();
    const first = sessions.freeze("thread-1", "bot-1", () => routeSession(world(pool), roles, "bot-1"));
    expect(first).toMatchObject({ picked: true, thread: { selection: { instanceId: "acct-a", model: "model-a" }, source: "router", setBy: SESSION_MODEL_ACTOR } });
    expect(hdb.db.prepare("SELECT role_id, chosen_instance_id FROM route_decisions WHERE id = ?").get(first.thread.routeDecisionId)).toEqual({ role_id: GENERAL_ROLE, chosen_instance_id: "acct-a" });
    expect(ledger.list({ scope: "thread", scopeId: "bot-1/thread-1" })).toEqual([expect.objectContaining({ from: null, to: { instanceId: "acct-a", model: "model-a" }, source: "router", actor: SESSION_MODEL_ACTOR })]);
    // The owner's order moves: the thread keeps its pick, and the router is not asked.
    let asked = 0;
    const second = sessions.freeze("thread-1", "bot-1", () => {
      asked += 1;
      return routeSession(world([...pool].reverse()), roles, "bot-1");
    });
    expect(second).toEqual({ picked: false, thread: first.thread });
    expect(asked).toBe(0);
    // Another thread routes afresh on the moved order, so the two differ.
    expect(sessions.freeze("thread-2", "bot-1", () => routeSession(world([...pool].reverse()), roles, "bot-1")).thread.selection.instanceId).toBe("acct-b");
    expect(sessions.forBot("bot-1").size).toBe(2);
  });

  it("freezes nothing when the router cannot pick, and says why", () => {
    const { ledger, sessions } = open();
    // A refusal is the router's answer, not a store failure: its own error
    // type and code, so the caller can say the pool has nothing for the
    // role instead of reporting hattera.db as failing.
    let refused: unknown;
    try {
      sessions.freeze("thread-1", "bot-1", () => routeSession(world([]), roles, "bot-1"));
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(RouteRefusedError);
    expect(refused).toMatchObject({ code: "no-candidates", roleId: GENERAL_ROLE });
    expect((refused as Error).message).toMatch(/could not pick a model for this conversation: No model can do the general role's work now/);
    expect(sessions.get("thread-1", "bot-1")).toBeNull();
    expect(ledger.list()).toEqual([]);
  });

  it("the owner's switch replaces the pick with one person ModelChange; later turns keep it", () => {
    const { ledger, sessions } = open();
    sessions.freeze("thread-1", "bot-1", () => routeSession(world(pool), roles, "bot-1"));
    const switched = sessions.setByPerson("thread-1", "bot-1", { instanceId: "acct-b", model: "model-b", effort: "high" }, "person");
    expect(switched).toMatchObject({ selection: { instanceId: "acct-b", model: "model-b", effort: "high" }, source: "person", routeDecisionId: null });
    expect(sessions.freeze("thread-1", "bot-1", () => { throw new Error("not asked"); })).toEqual({ picked: false, thread: switched });
    expect(ledger.list({ scope: "thread", scopeId: "bot-1/thread-1" }).map((row) => [row.source, row.from?.instanceId ?? null, row.to?.instanceId])).toEqual([
      ["router", null, "acct-a"], ["person", "acct-a", "acct-b"],
    ]);
    // The same choice again records nothing.
    sessions.setByPerson("thread-1", "bot-1", { instanceId: "acct-b", model: "model-b", effort: "high" }, "person");
    expect(ledger.list({ scope: "thread" })).toHaveLength(2);
  });

  it("the owner may pick a model that stands in no level, which routing itself gives no work", () => {
    const { sessions } = open();
    const at = world([entry("acct-a", "model-mid", "standard"), entry("acct-z", "model-loose", "standard", { tier: null })]);
    const limited: RouterWorld = { ...at, quota: { ...UNKNOWN_HEADROOM, headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key),
      ...(key.instanceId === "acct-a" ? { refusal: { reason: "limit" as const, until: null } } : {}) }) } };
    const roles = [role(GENERAL_ROLE)], route = () => routeSession(limited, roles, "bot-none");
    expect(() => sessions.freeze("thread-1", "bot-none", route)).toThrow(RouteRefusedError);
    const pick = { instanceId: "acct-z", model: "model-loose" };
    expect(poolProposalRefusal(limited.pool, pick)).toBeNull();
    sessions.setByPerson("thread-1", "bot-none", pick, "owner");
    expect(sessions.freeze("thread-1", "bot-none", route)).toMatchObject({ picked: false, thread: { source: "person", selection: pick } });
  });

  it("UI-17: Let routing choose drops the owner's pin with one person ModelChange; the router picks again next turn", () => {
    const { ledger, sessions } = open();
    sessions.freeze("thread-1", "bot-1", () => routeSession(world(pool), roles, "bot-1"));
    // A router pick is routing's choice already: nothing to drop.
    expect(sessions.releaseToRouter("thread-1", "bot-1", "person")).toBe(false);
    sessions.setByPerson("thread-1", "bot-1", { instanceId: "acct-b", model: "model-b" }, "person");
    expect(sessions.releaseToRouter("thread-1", "bot-1", "person")).toBe(true);
    expect(sessions.get("thread-1", "bot-1")).toBeNull();
    expect(sessions.releaseToRouter("thread-1", "bot-1", "person")).toBe(false);
    expect(sessions.freeze("thread-1", "bot-1", () => routeSession(world(pool), roles, "bot-1"))).toMatchObject({ picked: true, thread: { source: "router", selection: { instanceId: "acct-a" } } });
    expect(ledger.list({ scope: "thread", scopeId: "bot-1/thread-1" }).map((row) => [row.source, row.from?.instanceId ?? null, row.to?.instanceId ?? null])).toEqual([
      ["router", null, "acct-a"], ["person", "acct-a", "acct-b"], ["person", "acct-b", null], ["router", null, "acct-a"],
    ]);
  });
});

describe("a level the owner chose for a routine", () => {
  const roles = [role("builder", ["bot-b"]), role(GENERAL_ROLE)];
  const pool = [entry("acct-a", "model-hard", "premium"), entry("acct-b", "model-normal", "standard"), entry("acct-c", "model-easy", "economy")];
  const at = (entries: FixtureEntry[], level: Parameters<typeof routeAtLevel>[3], botId = "bot-none") => routeAtLevel(world(entries), roles, botId, level, "ask");

  it("gives a model of that level, whichever provider has it, and never moves easy work up", () => {
    for (const level of ["easy", "normal", "hard"] as const) {
      const placed = routeAtLevel(world(pool), roles, "bot-none", level, "ask");
      const same = pool.filter((candidate) => at([candidate], level).ok).map(({ model }) => model);
      expect(same).toHaveLength(1);
      expect(placed).toMatchObject({ ok: true, decision: { level, chosen: { model: same[0], level } } });
    }
    expect(at(pool, "hard", "bot-b")).toMatchObject({ ok: true, decision: { roleId: "builder", level: "hard" } });
  });

  it("takes another model of the level when the first cannot run, and no other level", () => {
    const off = { available: false, unavailableReason: "signed out" } as Partial<FixtureEntry>;
    const two = [entry("acct-a", "model-hard", "premium", off), entry("acct-d", "model-hard-too", "premium"), ...pool.slice(1)];
    expect(at(two, "hard")).toMatchObject({ ok: true, decision: { chosen: { model: "model-hard-too" } } });
    expect(at([entry("acct-a", "model-hard", "premium", off), ...pool.slice(1)], "hard")).toMatchObject({ ok: false });
    expect(at([], "hard")).toMatchObject({ ok: false });
  });
});
