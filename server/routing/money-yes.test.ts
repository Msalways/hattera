// The owner's yes to spending money, per account (billing.ts, pool.ts,
// migration 0102), and that every place which uses a model asks for it: the
// router, a model named by a bot or the owner, and a selection kept from
// earlier. Two accounts throughout: one on a plan, one that charges per use.
// Neutral names (P1-02); no server starts here.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelPrice, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { createAuthChecks } from "./auth-check.ts";
import { accountBilling, paidForAlready } from "./billing.ts";
import { checkSelection } from "./delegate.ts";
import { createEnforcementChecks } from "./enforcement-checks.ts";
import { rerouteDecision } from "./failures.ts";
import { poolCatalogInstance, poolProposalRefusal } from "./pool-gate.ts";
import { createPoolStore, PoolEditError, type PoolStore } from "./pool.ts";
import { askSelectionProblem } from "./room-asks.ts";
import { checkOverride } from "./room-turns.ts";
import { candidates, decide, UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import { RouteRefusedError } from "./session-models.ts";
import { chooseSessionModel, needMoneyYesForRun, planRoomTurn, startRoutingSpine, stopRoutingSpine, turnRouteRefusedTool, type RoutingSpine, type SessionRoute } from "./spine.ts";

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
/** Both accounts' models admitted, as an owner did before; no yes. */
function admitted(pool: PoolStore, engines: readonly SelectableInstance[] = BOTH): PoolStore {
  pool.sync(engines);
  for (const { instanceId } of engines) pool.patch({ admitAll: { instanceId, tier: "standard" } });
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
    expect(["x", "own", "own-free", "gone"].map((model) => paidForAlready(own, model, "subscription"))).toEqual([true, false, true, false]);
  });
});

describe("the yes", () => {
  it("a plan needs none; an account that charges per use, or does not say, waits until the owner says yes, and again once they take it back", () => {
    const pool = openPool();
    const silent = engine("silent", [{ id: "s-one" }]);
    const engines = [...BOTH, silent];
    admitted(pool, engines);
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
    const pool = admitted(openPool());
    expect(() => pool.patch({ accountYes: { instanceId: "gone", yes: true } }, BOTH)).toThrow(PoolEditError);
    expect(() => pool.patch({ accountYes: { instanceId: "plan", yes: true } }, BOTH)).toThrow(/needs no yes/);
  });

  it("a free account that starts to charge waits for it", () => {
    const pool = openPool();
    const was = engine("beta", [{ id: "b-one", price: free }]);
    admitted(pool, [was]);
    expect(whyNot(pool.list([was]))).toEqual({ "beta/b-one": null });
    const now = engine("beta", [{ id: "b-one", price: metered }]);
    pool.sync([now]);
    expect(whyNot(pool.list([now]))).toEqual({ "beta/b-one": "needs-yes" });
  });

  it("an engine that gives no answer is paid for as when it last said", () => {
    const pool = admitted(openPool());
    const silent = (billing?: Billing) => engine("plan", [{ id: "p-one" }], billing, { authenticated: false, unconfirmed: "no-answer" });
    expect(pool.waitsForYes(silent(), "p-one")).toBe(false);
    // Signed in another way since, it says so itself.
    expect(pool.waitsForYes(silent("metered"), "p-one")).toBe(true);
    expect(pool.waitsForYes(engine("other", [{ id: "o" }], undefined, { unconfirmed: "no-answer" }), "o")).toBe(true);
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
  roleId: "general", defaultTier: "standard", version: 1, writerClass: "none", mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1,
};
const facts = () => ({ effortLevels: null, variants: [] });
const SAYS_WHY = /can cost money for each use, and the owner has not said yes/;

describe("a model without the yes is used nowhere", () => {
  const waiting = () => admitted(openPool()).list(BOTH);
  const paid = { instanceId: "paid", model: "m-one" };

  it("the router: not a candidate, not a pick, not a retry's next", () => {
    const world = worldOf(waiting());
    const list = candidates(world, role);
    expect(list.candidates.map((candidate) => candidate.key)).toEqual([key("plan", "p-one")]);
    expect(list.excluded.map((excluded) => [excluded.key.model, excluded.code])).toEqual([["m-one", "needs-yes"], ["m-two", "needs-yes"]]);
    expect(decide(world, { role, requestedBy: { kind: "lead", botId: "lead" }, pick: key("paid", "m-one"), reason: "I like it" })).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringMatching(SAYS_WHY) });
    const failed = { id: "run-1", requested: { instanceId: "plan", model: "p-one", frozen: true } } as unknown as Run;
    const next = rerouteDecision(world, { failed, failureClass: "engine_startup", role, profile: {}, constraints: {}, avoid: { accounts: ["plan"], signInModels: [], entries: [] } });
    expect(next).toMatchObject({ ok: false, text: expect.stringContaining("paid · m-one (needs-yes)") });
  });

  it("a model named without the router: a lead's pick, a hand-off in a room, the owner's choice for a conversation, a proposal and its catalog", () => {
    const pool = waiting();
    expect(checkSelection(paid, undefined, pool, facts)).toMatchObject({ ok: false, error: expect.stringMatching(SAYS_WHY) });
    expect(askSelectionProblem(paid, pool)).toMatch(SAYS_WHY);
    expect(() => checkOverride(paid, pool, facts)).toThrow(SAYS_WHY);
    expect(poolProposalRefusal(pool, paid)).toMatch(SAYS_WHY);
    expect(poolCatalogInstance(PAID, pool)).toMatchObject({ modelsChosen: false, models: { default: "", options: [] } });
    const said = admitted(openPool());
    said.patch({ accountYes: { instanceId: "paid", yes: true } }, BOTH);
    expect(checkSelection(paid, undefined, said.list(BOTH), facts).ok).toBe(true);
    expect(poolProposalRefusal(said.list(BOTH), paid)).toBeNull();
  });
});

describe("a selection kept from earlier needs the yes at every turn", () => {
  function spineWithYes(): { spine: RoutingSpine; route: SessionRoute; takeBack: () => void } {
    const spine = startRoutingSpine({ dataDir: tempDir(), appVersion: "9.9.9" });
    admitted(spine.pool);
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

  it("a conversation's model, whoever chose it", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.sessionModels.setByPerson("thread-1", "bot-1", paid, "person");
    expect(chooseSessionModel("thread-1", "bot-1", route)?.selection).toEqual(paid);
    takeBack();
    const refused = refusedBy(() => chooseSessionModel("thread-1", "bot-1", route));
    expect(refused).toMatchObject({ code: "needs-yes" });
    const row = turnRouteRefusedTool("Scout", refused);
    expect(row.name).toMatch(SAYS_WHY);
    expect(row.settingsLink).toBeTruthy();
  });

  it("the owner's model for a bot in a room, and the pick of its conversation there; a bot's own model stays the owner's choice", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.roomTurns.setOverride("room-1", "bot-1", paid, "owner");
    spine.sessionModels.setByPerson("room-2", "bot-1", paid, "person");
    expect(planRoomTurn("room-1", "bot-1", paid, route).source).toBe("owner_override");
    takeBack();
    for (const room of ["room-1", "room-2"]) expect(refusedBy(() => planRoomTurn(room, "bot-1", paid, route)).code).toBe("needs-yes");
    expect(planRoomTurn("room-3", "chief", paid, route)).toEqual({ selection: paid, source: "bot_default" });
  });

  it("a delegated run that waited, resumes or is asked again", () => {
    const { spine, route, takeBack } = spineWithYes();
    spine.delegations.open({ botId: "worker", threadId: "run-thread", requested: paid, audience: ["owner"] });
    expect(() => needMoneyYesForRun("run-thread", route)).not.toThrow();
    takeBack();
    expect(refusedBy(() => needMoneyYesForRun("run-thread", route)).code).toBe("needs-yes");
    expect(() => needMoneyYesForRun("a-chat", route)).not.toThrow();
  });

  it("the lead's own model: a backup that needs none runs instead", () => {
    const { spine, takeBack } = spineWithYes();
    spine.roles.setLead({ selection: paid, backups: [{ instanceId: "plan", model: "p-one" }] }, { pool: spine.pool.list(BOTH), facts });
    const context = { chiefBotIds: ["chief"] };
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(BOTH), context)).toMatchObject({ kind: "run", selection: paid });
    takeBack();
    expect(spine.leadTurns.forTurn("chief", spine.pool.list(BOTH), context)).toMatchObject({ kind: "run", selection: { instanceId: "plan" }, notice: expect.stringMatching(SAYS_WHY) });
    expect(() => spine.roles.setLead({ selection: paid }, { pool: spine.pool.list(BOTH), facts })).toThrow(SAYS_WHY);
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
