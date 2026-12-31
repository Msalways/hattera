// The owner's yes to spending money, per account (billing.ts, pool.ts,
// migration 0102), and that every place which uses a model asks for it: the
// router, a model named by a bot or the owner, and a selection kept from
// earlier. Two accounts throughout: one on a plan, one that charges per use.
// Neutral names (P1-02); no server starts here.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { routeKnowledge } from "../knowledge/extract-route.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelPrice, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { CheckedEngine } from "../turn-engine-check.ts";
import { createAuthChecks } from "./auth-check.ts";
import { accountBilling, paidForAlready } from "./billing.ts";
import { checkSelection } from "./delegate.ts";
import { createEnforcementChecks } from "./enforcement-checks.ts";
import { rerouteDecision } from "./failures.ts";
import { poolCatalogInstance, poolProposalRefusal } from "./pool-gate.ts";
import { knownBy, OPUS, testAccount } from "../testing/named-accounts.ts";
import { createPoolStore, PoolEditError, type PoolStore } from "./pool.ts";
import { askSelectionProblem } from "./room-asks.ts";
import { checkOverride } from "./room-turns.ts";
import { leadLabel } from "./lead-routing.ts";
import { candidates, decide, UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import { RouteRefusedError } from "./session-models.ts";
import { chooseSessionModel, missingMoneyYes, needMoneyYesForRun, planRoomTurn, settleDelegatedRun, turnRouteRefusedTool, type RoutingSpine, type SessionRoute } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  stopRoutingSpine();
  for (const hdb of opened.splice(0)) hdb.close();
});
const tempDir = () => mkdtempSync(join(tmpdir(), "omb-money-"));

type Billing = "metered" | "subscription" | undefined;
type Model = { id: string; price?: ModelPrice; custom?: boolean };
function engine(instanceId: string, models: Model[], billing?: Billing, snapshot: Partial<SelectableInstance["snapshot"]> = {}): SelectableInstance {
  return {
    instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, ...(billing ? { billing } : {}), ...snapshot },
    models: { default: models[0]?.id ?? "", options: models.map((model) => ({ label: model.id, ...model })) },
  };
}
const free: ModelPrice = { basis: "free", source: "provider-listed" };
const metered: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };
const PLAN = engine("plan", [{ id: "p-one" }], "subscription");
const PAID = engine("paid", [{ id: "m-one", price: metered }, { id: "m-two", price: metered }], "metered");
const BOTH = [PLAN, PAID];
const key = (instanceId: string, model: string): PoolKey => ({ instanceId, model, variant: "" });

function openPool(dataDir = tempDir()): PoolStore {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  return createPoolStore(hdb);
}
/** Both accounts' models in the pool; no yes. */
function listed(pool: PoolStore, engines: readonly SelectableInstance[] = BOTH): PoolStore {
  pool.sync(engines);
  return pool;
}
const whyNot = (pool: PoolResponse) => Object.fromEntries(pool.entries.map((entry) => [`${entry.instanceId}/${entry.model}`, entry.whyNot]));

describe("how an account is paid for", () => {
  it("is the driver's word, else the listed prices when they settle it, else not known", () => {
    expect(accountBilling(engine("a", [{ id: "x", price: metered }], "subscription"))).toBe("subscription");
    expect(accountBilling(engine("a", [{ id: "x", price: free }], "metered"))).toBe("per-use");
    expect(accountBilling(engine("a", [{ id: "x", price: free }, { id: "y", price: free }]))).toBe("free");
    expect(accountBilling(engine("a", [{ id: "x", price: free }, { id: "y", price: metered }]))).toBe("per-use");
    expect(accountBilling(engine("a", [{ id: "x", price: free }, { id: "y" }]))).toBe("unknown");
    expect(accountBilling(engine("a", [{ id: "x", price: { basis: "free", source: "unknown" } }]))).toBe("unknown");
    expect(accountBilling(engine("a", []))).toBe("unknown");
    // The owner's own price for a model of their own provider is their word.
    const own: ModelPrice = { basis: "free", source: "owner" };
    expect(accountBilling(engine("a", [{ id: "x", price: own }], "metered"))).toBe("free");
    const mixed = engine("a", [{ id: "x", price: own }, { id: "y" }], "metered");
    expect([accountBilling(mixed), paidForAlready(mixed, "x", "per-use"), paidForAlready(mixed, "y", "per-use")]).toEqual(["per-use", true, false]);
  });

  it("a plan does not cover a model the person added to the engine themselves", () => {
    const own = engine("a", [{ id: "x" }, { id: "own", custom: true }, { id: "own-free", custom: true, price: free }], "subscription");
    expect(["x", "own", "own-free", "gone"].map((model) => paidForAlready(own, model, "subscription"))).toEqual([true, false, true, true]);
  });
});

describe("the yes", () => {
  it("a plan needs none; an account that charges per use, or does not say, waits until the owner says yes, and again once they take it back", () => {
    const pool = openPool();
    const silent = engine("silent", [{ id: "s-one" }]);
    const engines = [...BOTH, silent];
    listed(pool, engines);
    expect(whyNot(pool.list(engines))).toEqual({ "plan/p-one": null, "paid/m-one": "needs-yes", "paid/m-two": "needs-yes", "silent/s-one": "needs-yes" });
    expect(pool.list(engines).accounts).toEqual([
      { instanceId: "plan", billing: "subscription", yesAt: null, needsYes: false }, { instanceId: "paid", billing: "per-use", yesAt: null, needsYes: true },
      { instanceId: "silent", billing: "unknown", yesAt: null, needsYes: true },
    ]);
    const before = pool.version();
    pool.patch({ accountYes: { instanceId: "paid", yes: true } }, engines);
    expect(pool.version()).toBe(before + 1);
    expect(whyNot(pool.list(engines))).toMatchObject({ "paid/m-one": null, "paid/m-two": null, "silent/s-one": "needs-yes" });
    expect(pool.list(engines).accounts[1]).toMatchObject({ yesAt: expect.any(Number), needsYes: false });
    pool.patch({ accountYes: { instanceId: "paid", yes: false } }, engines);
    expect(whyNot(pool.list(engines))).toMatchObject({ "paid/m-one": "needs-yes", "paid/m-two": "needs-yes" });
  });

  it("is refused where it means nothing: no such account, or one that needs none", () => {
    const pool = listed(openPool());
    expect(() => pool.patch({ accountYes: { instanceId: "gone", yes: true } }, BOTH)).toThrow(PoolEditError);
    expect(() => pool.patch({ accountYes: { instanceId: "plan", yes: true } }, BOTH)).toThrow(/needs no yes/);
  });

  it("a free account that starts to charge waits for it", () => {
    const pool = openPool();
    const was = engine("beta", [{ id: "b-one", price: free }]);
    listed(pool, [was]);
    expect(whyNot(pool.list([was]))).toEqual({ "beta/b-one": null });
    const now = engine("beta", [{ id: "b-one", price: metered }]);
    pool.sync([now]);
    expect(whyNot(pool.list([now]))).toEqual({ "beta/b-one": "needs-yes" });
  });

  it("an engine that gives no answer is paid for as when it last said", () => {
    const pool = listed(openPool());
    const silent = (billing?: Billing) => engine("plan", [{ id: "p-one" }], billing, { authenticated: false, unconfirmed: "no-answer" });
    expect(pool.waitsForYes(silent(), "p-one")).toBe(false);
    // Signed in another way since, it says so itself.
    expect(pool.waitsForYes(silent("metered"), "p-one")).toBe(true);
    expect(pool.waitsForYes(engine("other", [{ id: "o" }], undefined, { unconfirmed: "no-answer" }), "o")).toBe(true);
  });

  it("a signed-out engine has no login to tell of: its work fails on the sign-in, not on a yes nobody needs", () => {
    const pool = listed(openPool());
    const out = (instanceId: string, model: string) => engine(instanceId, [{ id: model }], undefined, { authenticated: false });
    expect(pool.waitsForYes(out("plan", "p-one"), "p-one")).toBe(false);
    expect(pool.waitsForYes(out("paid", "m-one"), "m-one")).toBe(true);
    expect(pool.waitsForYes(out("other", "o"), "o")).toBe(true);
    // Signed in again without a word on how it is paid for, it is asked about.
    expect(pool.waitsForYes(engine("plan", [{ id: "p-one" }]), "p-one")).toBe(true);
  });
});

describe("migration 0102 on installs that exist", () => {
  function upgraded(fill: (hdb: Hdb) => void): PoolStore {
    const dataDir = tempDir();
    const old = openHdb({ dataDir, appVersion: "3.1.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 102) });
    fill(old);
    old.close();
    return openPool(dataDir);
  }
  const insert = (hdb: Hdb, instanceId: string, model: string, status: string, rule: string | null = null) =>
    hdb.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at, admitted_by_rule)
      VALUES (?, ?, '', 'standard', 'owner', 'owner', ?, 'host', 1, 'seed', 7, ?)`).run(instanceId, model, status, rule);

  it("what was admitted on a paid account keeps running; its other models and a removed one do not", () => {
    const pool = upgraded((hdb) => {
      insert(hdb, "paid", "m-one", "in_pool");
      insert(hdb, "paid", "m-two", "offered");
      insert(hdb, "plan", "p-one", "removed_by_owner");
    });
    pool.sync(BOTH);
    expect(whyNot(pool.list(BOTH))).toEqual({ "paid/m-one": null, "paid/m-two": "needs-yes", "plan/p-one": "removed" });
    // Not a yes to the account.
    expect(pool.list(BOTH).accounts.find((account) => account.instanceId === "paid")).toMatchObject({ yesAt: null, needsYes: true });
  });

  it("taking the account's yes back, or removing the model, ends it", () => {
    const fill = (hdb: Hdb) => { insert(hdb, "paid", "m-one", "in_pool"); };
    const taken = upgraded(fill);
    taken.patch({ accountYes: { instanceId: "paid", yes: false } }, BOTH);
    expect(taken.waitsForYes(PAID, "m-one")).toBe(true);
    const removed = upgraded(fill);
    for (const status of ["removed_by_owner", "in_pool"] as const) removed.patch({ entries: [{ ...key("paid", "m-one"), status }] });
    expect(removed.waitsForYes(PAID, "m-one")).toBe(true);
  });

  it("a model a rule let in while it was free waits once it charges", () => {
    const pool = upgraded((hdb) => {
      hdb.db.prepare("INSERT INTO pool_admission_rules (id, instance_id, price_basis, tier, created_at) VALUES ('r', 'beta', 'free', 'standard', 1)").run();
      insert(hdb, "beta", "b-one", "in_pool", "r");
    });
    const charging = engine("beta", [{ id: "b-one", price: metered }]);
    pool.sync([charging]);
    expect(pool.waitsForYes(charging, "b-one")).toBe(true);
  });

  it("what conversations, rooms, the lead and the bots were set to runs on, that model alone", () => {
    const pool = upgraded((hdb) => {
      const json = (model: string) => JSON.stringify({ instanceId: "paid", model });
      for (const model of ["m-one", "m-two"]) insert(hdb, "paid", model, "offered");
      hdb.db.prepare("INSERT INTO thread_selections (thread_id, bot_id, selection_json, source, set_by, set_at) VALUES ('t', 'b', ?, 'person', 'owner', 1)").run(json("m-one"));
      hdb.db.prepare("INSERT INTO room_thread_overrides (thread_id, bot_id, selection_json, set_by, set_at) VALUES ('r', 'b', ?, 'owner', 1)").run(json("m-room"));
      hdb.db.prepare("UPDATE lead_selection SET selection_json = ?, backups_json = ?").run(json("m-lead"), `[${json("m-backup")}]`);
    });
    for (const model of ["m-one", "m-room", "m-lead", "m-backup"]) expect([model, pool.waitsForYes(PAID, model)]).toEqual([model, false]);
    expect(pool.waitsForYes(PAID, "m-two")).toBe(true);
    // The bots' own models, once: one set later asks.
    pool.keepOwnModels(() => [{ instanceId: "paid", model: "m-bot" }]);
    pool.keepOwnModels(() => [{ instanceId: "paid", model: "m-two" }]);
    expect([pool.waitsForYes(PAID, "m-bot"), pool.waitsForYes(PAID, "m-two")]).toEqual([false, true]);
    pool.patch({ accountYes: { instanceId: "paid", yes: false } }, BOTH);
    expect(pool.waitsForYes(PAID, "m-bot")).toBe(true);
  });

  it("a model that was removed gets no yes from what still names it: restored and placed, it waits, by its own name and by the others", () => {
    const claude = testAccount("claude", [OPUS, "claude-opus-5-6", "m-bot", "m-kept"], { snapshot: { state: "available", authenticated: true, billing: "metered" } });
    const dataDir = tempDir();
    const old = openHdb({ dataDir, appVersion: "3.1.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 102) });
    for (const [model, status] of [["claude-opus-5-6", "removed_by_owner"], ["opus", "in_pool"], ["m-bot", "removed_by_owner"], ["m-kept", "offered"]] as const) insert(old, "claude", model, status);
    ["claude-opus-5-6", "opus", "m-kept"].forEach((model, index) =>
      old.db.prepare("INSERT INTO thread_selections (thread_id, bot_id, selection_json, source, set_by, set_at) VALUES (?, 'b', ?, 'person', 'owner', 1)").run(`t-${index}`, JSON.stringify({ instanceId: "claude", model })));
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    const pool = createPoolStore(hdb, Date.now, knownBy(() => [claude]));
    pool.keepOwnModels(() => ["m-bot", "m-kept"].map((model) => ({ instanceId: "claude", model })));
    // The upgrade itself writes none for a removed one, on either path.
    expect(hdb.db.prepare("SELECT model FROM model_money_yes ORDER BY model").all().map((found) => found.model)).toEqual(["m-kept", "opus"]);
    const sync = () => { pool.sync([claude]); return pool.list([claude]); };
    expect(sync().entries.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({ status: "removed_by_owner" });
    for (const model of ["claude-opus-5-6", "m-bot"]) pool.patch({ entries: [{ ...key("claude", model), status: "in_pool", level: "normal" }] }, [claude]);
    for (let refresh = 0; refresh < 2; refresh += 1) {
      expect(whyNot(sync())).toEqual({ "claude/claude-opus-5-6": "needs-yes", "claude/m-bot": "needs-yes", "claude/m-kept": null });
      expect(["claude-opus-5-6", "opus", "m-bot", "m-kept"].map((model) => pool.waitsForYes(claude, model))).toEqual([true, true, true, false]);
    }
  });

  it("an empty pool stays empty", () => {
    const pool = upgraded(() => {});
    expect(pool.list([])).toMatchObject({ entries: [], accounts: [] });
  });
});

// ── Every place a selection is used ─────────────────────────────────────

const capability = (instanceId: string): EngineCapability => ({
  instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
  toolScopeSupport: "native-and-mcp", approvalModes: ["ask"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
});
const worldOf = (pool: PoolResponse): RouterWorld => ({
  pool, engines: BOTH.map((one) => capability(one.instanceId)), models: () => ({ price: metered, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }), quota: UNKNOWN_HEADROOM, now: 1,
});
const role: RolePolicy = {
  roleId: "general", version: 1, writerClass: "none", mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1,
};
const facts = () => ({ effortLevels: null, variants: [] });
const SAYS_WHY = /can cost money for each use, and the owner has not said yes/;

describe("a model without the yes is used nowhere", () => {
  const waiting = () => listed(openPool()).list(BOTH);
  const paid = { instanceId: "paid", model: "m-one" };

  it("the router: not a candidate, not a pick, not a retry's next", () => {
    const world = worldOf(waiting());
    const list = candidates(world, role);
    expect(list.candidates.map((candidate) => candidate.key)).toEqual([key("plan", "p-one")]);
    expect(list.excluded.map((excluded) => [excluded.key.model, excluded.code])).toEqual([["m-one", "needs-yes"]]);
    expect(decide(world, { role, requestedBy: { kind: "lead", botId: "lead" }, pick: key("paid", "m-one"), reason: "I like it" })).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringMatching(SAYS_WHY) });
    const failed = { id: "run-1", requested: { instanceId: "plan", model: "p-one", frozen: true } } as unknown as Run;
    const next = rerouteDecision(world, { failed, failureClass: "engine_startup", role, profile: {}, constraints: {}, avoid: { accounts: ["plan"], signInModels: [], entries: [] } });
    expect(next).toMatchObject({ ok: false, text: expect.stringContaining(`${leadLabel(key("paid", "m-one"))} (needs-yes)`) });
  });

  it("a model named without the router: a lead's pick, a hand-off in a room, the owner's choice for a conversation, a proposal and its catalog", () => {
    const pool = waiting();
    expect(checkSelection(paid, undefined, pool, facts)).toMatchObject({ ok: false, error: expect.stringMatching(SAYS_WHY) });
    expect(askSelectionProblem(paid, pool)).toMatch(SAYS_WHY);
    // The answer to the owner says whose yes is missing, for the question.
    expect(() => checkOverride(paid, pool, facts)).toThrow(expect.objectContaining({ message: expect.stringMatching(SAYS_WHY), needsYes: { instanceId: "paid" } }));
    expect(poolProposalRefusal(pool, paid)).toMatch(SAYS_WHY);
    expect(poolCatalogInstance(PAID, pool)).toMatchObject({ modelsChosen: false, models: { default: "", options: [] } });
    const said = listed(openPool());
    said.patch({ accountYes: { instanceId: "paid", yes: true } }, BOTH);
    expect(checkSelection(paid, undefined, said.list(BOTH), facts).ok).toBe(true);
    expect(poolProposalRefusal(said.list(BOTH), paid)).toBeNull();
  });
});

describe("a selection kept from earlier needs the yes at every turn", () => {
  function spineWithYes(): { spine: RoutingSpine; route: SessionRoute; takeBack: () => void } {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    listed(spine.pool);
    spine.pool.patch({ accountYes: { instanceId: "paid", yes: true } }, BOTH);
    const route: SessionRoute = {
      world: () => worldOf(spine.pool.list(BOTH)), roles: () => [role], chiefBotIds: ["chief"],
      waitsForYes: (current, selection) => current.pool.waitsForYes(BOTH.find((one) => one.instanceId === selection.instanceId)!, selection.model, selection.variant),
    };
    return { spine, route, takeBack: () => { spine.pool.patch({ accountYes: { instanceId: "paid", yes: false } }, BOTH); } };
  }
  const paid = { instanceId: "paid", model: "m-one" };
  const refusedBy = (work: () => unknown): RouteRefusedError => {
    try {
      work();
    } catch (error) {
      if (error instanceof RouteRefusedError) return error;
      throw error;
    }
    throw new Error("nothing was refused");
  };

  const PLAN = { instanceId: "plan", model: "p-one" };

  it("a conversation's model, whoever chose it: without the yes the router chooses again, once, and says why", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.sessionModels.setByPerson("thread-1", "bot-1", paid, "person");
    expect(chooseSessionModel("thread-1", "bot-1", route)?.selection).toEqual(paid);
    takeBack();
    expect(chooseSessionModel("thread-1", "bot-1", route)).toEqual({ selection: PLAN, picked: true, source: "router" });
    expect(chooseSessionModel("thread-1", "bot-1", route)).toMatchObject({ selection: PLAN, picked: false });
    expect(spine.modelChanges.list({ scope: "thread", scopeId: "bot-1/thread-1" }).at(-1)).toMatchObject({ source: "router", from: { instanceId: "paid" }, to: { instanceId: "plan" }, reason: expect.stringMatching(SAYS_WHY) });
  });

  it("no turn runs when nothing else can: the row says that the yes is missing", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.sessionModels.setByPerson("thread-1", "bot-1", paid, "person");
    takeBack();
    spine.pool.patch({ entries: [{ ...key("plan", "p-one"), status: "removed_by_owner" }] });
    const refused = refusedBy(() => chooseSessionModel("thread-1", "bot-1", route));
    expect(refused).toMatchObject({ code: "no-candidates", reason: expect.stringContaining("say yes to an account that charges for each use") });
    expect(turnRouteRefusedTool("Scout", refused).settingsLink).toBeTruthy();
    expect(spine.sessionModels.get("thread-1", "bot-1")?.selection).toEqual(paid);
  });

  it("in a room: the owner's model for a bot, the pick of its conversation there, and a bot's own model too", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.roomTurns.setOverride("room-1", "bot-1", paid, "owner");
    spine.sessionModels.setByPerson("room-2", "bot-1", paid, "person");
    expect(planRoomTurn("room-1", "bot-1", paid, route).source).toBe("owner_override");
    // The bot that leads, with no model set for the lead: its own.
    expect(planRoomTurn("room-3", "chief", paid, route)).toEqual({ selection: paid, source: "bot_default" });
    expect(chooseSessionModel("chat", "chief", route, paid)).toBeNull();
    takeBack();
    expect(planRoomTurn("room-1", "bot-1", paid, route)).toMatchObject({ selection: PLAN, source: "router_top", routeDecisionId: expect.any(String), notice: expect.stringMatching(SAYS_WHY) });
    expect(planRoomTurn("room-1", "bot-1", paid, route).notice).toBeUndefined();
    for (const [room, bot] of [["room-2", "bot-1"], ["room-3", "chief"]] as const) expect(planRoomTurn(room, bot, paid, route)).toMatchObject({ selection: PLAN, source: "router_top" });
    expect(chooseSessionModel("chat", "chief", route, paid)).toMatchObject({ selection: PLAN });
    // With the yes back, what was chosen by hand runs again.
    spine.pool.patch({ accountYes: { instanceId: "paid", yes: true } }, BOTH);
    expect(planRoomTurn("room-1", "bot-1", paid, route)).toMatchObject({ selection: paid, source: "owner_override" });
    expect(planRoomTurn("room-3", "chief", paid, route)).toEqual({ selection: paid, source: "bot_default" });
  });

  it("a lead's ask that waited in a room is chosen again on its own terms", () => {
    const { spine, route, takeBack } = spineWithYes();
    const decided = decide(route.world(spine), { role, profile: { level: "hard" }, requestedBy: { kind: "lead", botId: "lead" } });
    if (!decided.ok) throw new Error(decided.error);
    const { id } = spine.routeDecisions.record(decided.decision);
    const ask = { selection: paid, askNodeId: "node-1", routeDecisionId: id, risk: { level: "normal" as const, source: "default" as const, reason: null, raisedAt: null, area: null } };
    expect(planRoomTurn("room-1", "bot-1", paid, route, ask)).toMatchObject({ selection: paid, source: "lead" });
    takeBack();
    const plan = planRoomTurn("room-1", "bot-1", paid, route, ask);
    expect(plan).toMatchObject({ selection: PLAN, source: "router_top", askNodeId: "node-1" });
    expect(spine.routeDecisions.get(plan.routeDecisionId!)).toMatchObject({ level: "hard", roleId: "general" });
  });

  it.each([["a role", "general"], ["no role", undefined]])("a delegated run that waited, with %s, does not start and goes to another model", (_what, roleId) => {
    const { spine, route, takeBack } = spineWithYes();
    const run = spine.delegations.open({ botId: "worker", threadId: "run-thread", requested: paid, audience: ["owner"], ...(roleId ? { roleId } : {}), requester: { botId: "lead", threadId: "lead-thread" },
      request: { title: "Slice", brief: { goal: "Build it.", doneCheck: "tests pass" } } });
    expect(() => needMoneyYesForRun("run-thread", route)).not.toThrow();
    takeBack();
    spine.delegations.starting("run-thread");
    const refused = refusedBy(() => needMoneyYesForRun("run-thread", route));
    expect(refused).toMatchObject({ code: "needs-yes", reason: expect.stringMatching(SAYS_WHY) });
    const settled = settleDelegatedRun("run-thread", { ok: false, reply: "", failure: "Delegated turn could not start" });
    expect(settled?.recovery).toEqual({ kind: "reroute", runId: run.id });
    const planned = spine.delegations.planReroute(run.id, route.world(spine), [role]);
    if (!planned.ok) throw new Error(planned.report);
    expect(planned.plan.selection).toEqual(PLAN);
    expect(() => needMoneyYesForRun("a-chat", route)).not.toThrow();
  });

  it("a plan account signed out, then signed in outside Hattera with a paying key: the turn that finds out does not start; its run goes to another model", async () => {
    const { spine } = spineWithYes();
    const other = engine("other", [{ id: "o-one" }], "subscription");
    const signedOut = engine("plan", [{ id: "p-one" }], undefined, { authenticated: false });
    const paying = engine("plan", [{ id: "p-one", price: metered }], "metered");
    let plan = signedOut;
    const route: SessionRoute = {
      world: () => ({ ...worldOf(spine.pool.list([plan, other])), engines: ["plan", "other"].map(capability) }), roles: () => [role], chiefBotIds: [],
      waitsForYes: (current, selection) => current.pool.waitsForYes(selection.instanceId === "plan" ? plan : other, selection.model, selection.variant),
    };
    spine.pool.sync([BOTH[0]!, other]);
    spine.sessionModels.setByPerson("chat", "bot-1", PLAN, "person");
    const run = spine.delegations.open({ botId: "worker", threadId: "run-thread", requested: PLAN, audience: ["owner"], roleId: "general", requester: { botId: "lead", threadId: "lead-thread" },
      request: { title: "Slice", brief: { goal: "Build it.", doneCheck: "tests pass" } } });
    spine.delegations.starting("run-thread");
    const sendTurn = vi.fn(async () => ({ turnId: "turn" }));
    const turn = (threadId: string, next: SelectableInstance) => {
      plan = signedOut;
      // The check before the read lets it through: signed out asks for the sign-in.
      expect(threadId === "chat" ? chooseSessionModel(threadId, "bot-1", route)?.selection : needMoneyYesForRun(threadId, route)).toEqual(threadId === "chat" ? PLAN : undefined);
      return CheckedEngine.pass({ adapter: { sendTurn }, model: PLAN.model, current: () => true, lastRead: () => ({ engine: { ...plan, displayName: "My plan" }, read: true }),
        readAgain: async () => { plan = next; }, missingYes: () => missingMoneyYes(threadId, PLAN, route) });
    };
    await expect(turn("chat", signedOut)).rejects.toThrow("My plan is signed out.");
    await expect(turn("chat", paying)).rejects.toThrow(SAYS_WHY);
    await expect(turn("run-thread", paying)).rejects.toThrow(SAYS_WHY);
    // The next message in the chat goes to another model, and so does the run.
    expect(chooseSessionModel("chat", "bot-1", route)?.selection).toEqual({ instanceId: "other", model: "o-one" });
    expect(settleDelegatedRun("run-thread", { ok: false, reply: "", failure: "Delegated turn could not start" })?.recovery).toEqual({ kind: "reroute", runId: run.id });
    // On the plan again it runs; charging since, it does not.
    const checked = await turn("chat-2", BOTH[0]!).catch((error: unknown) => error);
    expect(checked).toBeInstanceOf(CheckedEngine);
    plan = paying;
    await expect((checked as CheckedEngine).sendTurn({ threadId: "chat-2", text: "hi", model: PLAN.model })).rejects.toThrow(SAYS_WHY);
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("the lead's own model with no backup: its yes taken back, the router chooses, in a chat and in a room; given again, the lead is back on it", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.roles.setLead({ selection: paid, backups: [] }, { pool: spine.pool.list(BOTH), facts });
    const turn = () => spine.leadTurns.forTurn("chief", spine.pool.list(BOTH), { chiefBotIds: ["chief"] });
    takeBack();
    expect(turn()).toMatchObject({ kind: "choose", notice: expect.stringMatching(SAYS_WHY) });
    expect(turn()).toEqual({ kind: "choose", notice: null });
    expect(chooseSessionModel("lead-chat", "chief", route)).toBeNull();
    expect(chooseSessionModel("lead-chat", "chief", route, undefined, true)).toMatchObject({ selection: PLAN, picked: true, source: "router" });
    expect(planRoomTurn("lead-room", "chief", paid, route)).toMatchObject({ selection: PLAN, source: "router_top" });
    spine.pool.patch({ accountYes: { instanceId: "paid", yes: true } }, BOTH);
    expect(turn()).toMatchObject({ kind: "run", selection: paid });
    expect(planRoomTurn("lead-room", "chief", PLAN, route)).toMatchObject({ selection: paid, source: "lead" });
  });

  it("the lead's own model: a backup that needs none runs instead", () => {
    const { spine, takeBack } = spineWithYes();
    spine.roles.setLead({ selection: paid, backups: [{ instanceId: "plan", model: "p-one" }] }, { pool: spine.pool.list(BOTH), facts });
    const context = { chiefBotIds: ["chief"] };
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(BOTH), context)).toMatchObject({ kind: "run", selection: paid });
    takeBack();
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(BOTH), context)).toMatchObject({ kind: "run", selection: { instanceId: "plan" }, notice: expect.stringMatching(SAYS_WHY) });
    expect(() => spine.roles.setLead({ selection: paid }, { pool: spine.pool.list(BOTH), facts })).toThrow(expect.objectContaining({ message: expect.stringMatching(SAYS_WHY), needsYes: { instanceId: "paid" } }));
  });
});

describe("Hattera's own text calls are paid calls too", () => {
  const knowledge: RolePolicy = { ...role, roleId: "knowledge", level: "easy", required: { oneShot: true } };
  const oneShotWorld = (pool: PoolResponse): RouterWorld => ({ ...worldOf(pool), engines: BOTH.map((one) => ({ ...capability(one.instanceId), oneShot: "any-model" })) });

  it("titles, summaries and memory go to a model that needs no yes, and to none when there is none", () => {
    const pool = listed(openPool());
    expect(routeKnowledge(oneShotWorld(pool.list(BOTH)), [knowledge])).toMatchObject({ ok: true, decision: { chosen: { instanceId: "plan" } } });
    pool.patch({ entries: [{ ...key("plan", "p-one"), status: "removed_by_owner" }] });
    expect(routeKnowledge(oneShotWorld(pool.list(BOTH)), [knowledge])).toMatchObject({ ok: false });
  });

  it("the server asks a bot's own engine for text only while there are no levels: every other call is chosen", () => {
    const runtime = readFileSync(new URL("../runtime.ts", import.meta.url), "utf8");
    const direct = runtime.split("\n").map((line) => line.trim()).filter((line) => /\.generate(?:Memory)?Text\b[^\n]*\bbind\(/.test(line));
    expect(direct).toEqual([
      "const generate = (instance.generateText ?? instance.generateMemoryText)?.bind(instance);",
      "return instance?.generateText && !policyModelRefusal(instance) ? { generateText: instance.generateText.bind(instance) } : {};",
    ]);
    expect(runtime).toMatch(/if \(bot && spine\) return ownTextProvider\(/);
    expect(runtime).toMatch(/if \(spine\) return ownTextProvider\(/);
    // A summary's call too (toolFreeText): chosen first, the bot's own engine only without levels.
    expect(runtime.match(/\btoolFreeText\(/g)).toHaveLength(1);
    expect(runtime.replaceAll("\r\n", "\n")).toMatch(/function summaryProviderOf\([^\n]*\n {2}const spine = currentRoutingSpine\(\);\n {2}if \(spine\) return ownTextProvider\(/);
  });
});

describe("Hattera's own checks are paid turns too", () => {
  it("a permission check does not run by itself on an account that waits, and does once the owner said yes", async () => {
    let waits = true;
    const probe = vi.fn(async () => ({ result: "pass" as const, detail: "held" }));
    const checks = createEnforcementChecks({
      store: () => ({ get: () => null, recordProbe: () => {}, setOwner: () => {}, ownerOnOtherVersion: () => null }) as never, describe: async () => [PAID],
      identityOf: () => ({ driverKind: "d", cli: "", version: "1", harness: "", instance: "" }), adapter: () => ({}) as never, context: {}, automatic: () => true, waitsForYes: () => waits, probe,
    });
    await checks.sweep();
    checks.noted(PAID);
    await checks.idle();
    expect(probe).not.toHaveBeenCalled();
    waits = false;
    await checks.sweep();
    await checks.idle();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("one that waits in the queue asks again when its turn comes; the owner's own check runs", async () => {
    let waits = false;
    const probe = vi.fn(async (_input: { model?: string }) => { waits = true; return { result: "pass" as const, detail: "held" }; });
    const permission = createEnforcementChecks({
      store: () => ({ get: () => null, recordProbe: () => {}, setOwner: () => {}, ownerOnOtherVersion: () => null }) as never, describe: async () => BOTH,
      identityOf: (one) => ({ driverKind: one.driverKind, cli: "", version: "1", harness: "", instance: "" }), adapter: () => ({}) as never, context: {}, automatic: () => true, waitsForYes: () => waits, probe: probe as never,
    });
    await permission.sweep();
    await permission.idle();
    expect(probe.mock.calls.map(([input]) => input.model)).toEqual(["p-one"]);
    await permission.check("paid");
    expect(probe.mock.calls.map(([input]) => input.model)).toEqual(["p-one", "m-one"]);
    waits = false;
    const check = vi.fn(async (_input: { model: string }) => { waits = true; return { outcome: "signed-in" as const, detail: "ok" }; });
    const signIn = createAuthChecks({
      store: () => ({ get: () => null, record: () => {}, list: () => [] }) as never, seen: () => () => ({ outcome: "refused", at: 1 }) as never, engine: () => PAID, adapter: () => ({}) as never,
      credentials: () => "read", context: {}, automatic: () => true, waitsForYes: () => waits, check,
    });
    signIn.noted("paid");
    await signIn.idle();
    expect(check.mock.calls.map(([input]) => input.model)).toEqual(["m-one"]);
    expect(await signIn.check({ instanceId: "paid", model: "m-two" })).toMatchObject({ outcome: "signed-in" });
  });

  it("nor does a sign-in check", async () => {
    const check = vi.fn(async (_input: { model: string }) => ({ outcome: "signed-in" as const, detail: "ok" }));
    const checks = createAuthChecks({
      store: () => ({ get: () => null, record: () => {}, list: () => [] }) as never, seen: () => () => ({ outcome: "refused", at: 1 }) as never, engine: () => PAID, adapter: () => ({}) as never,
      credentials: () => "read", context: {}, automatic: () => true, waitsForYes: (_engine, model) => model === "m-one", check,
    });
    checks.noted("paid");
    await checks.idle();
    expect(check.mock.calls.map(([input]) => input.model)).toEqual(["m-two"]);
  });
});
