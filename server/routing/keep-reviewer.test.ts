// High-risk work never uses up the last model that could review it. Through
// the delegate route on a real hattera.db: no engine, server or keychain.
// Neutral names only (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createDelegateInternal } from "./delegate-internal.ts";
import type { Maker } from "./independence.ts";
import { keptForReview } from "./keep-reviewer.ts";
import { reviewPick, reviewRoleOf } from "./review-chain.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";

afterEach(() => stopRoutingSpine());

const known = (id: string): ModelIdentity => ({ known: true, maker: id.split("-")[0]!, id, name: id, base: id, released: null, source: "engine-listing" });
/** `alpha-mid` on `acct-alpha`: one account for each maker. */
const entry = (model: string, tier: string): FixtureEntry => {
  const instanceId = `acct-${model.split("-")[0]}`;
  return { instanceId, model, variant: "", vendor: instanceId, vendorSource: "engine", tier, identity: known(model), status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null };
};
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} });
/** One maker's small, ordinary and strong model. */
const ONE_MAKER = [entry("alpha-small", "economy"), entry("alpha-mid", "standard"), entry("alpha-big", "premium")];
const world = (entries: FixtureEntry[]): RouterWorld => ({
  pool: poolOf(entries), engines: [...new Set(entries.map((found) => found.instanceId))].map(engine), quota: UNKNOWN_HEADROOM, now: 1,
  models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
});

function setUp(entries: FixtureEntry[]) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-keep-")), appVersion: "9.9.9" });
  const roles = () => spine.roles.list({ chiefBotIds: [] });
  let threads = 0;
  const internal = createDelegateInternal({
    spine: () => spine, world: async () => world(entries), roles, owner: () => ({}), threadSenders: () => [], leadSelection: () => undefined, runApprovalMode: () => undefined,
    roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => ["lead"], maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id }), handoffRefusal: () => null, freeSlots: () => 9,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false, queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: { onThreadCreated(task: { threadId: string }): void }) => {
      const task = { threadId: `worker-thread-${++threads}` };
      options.onThreadCreated(task);
      return { status: 201, body: { delegationId: `d-${threads}`, threadId: task.threadId, botName: target.name } };
    },
  } as never);
  /** The model a slice was given, and why. */
  const slice = async (body: Record<string, unknown> = {}) => {
    const reply = (await internal("POST", "/api/internal/delegate", async () => ({ title: "T", brief: { goal: "g", doneCheck: "d" }, role: "builder", toBotId: "worker", ...body }),
      { threadId: "lead-thread", depth: 0, openedThreads: 0 } as never, { id: "lead", name: "Lead" } as BotRecord))!;
    expect(reply, JSON.stringify(reply.body)).toMatchObject({ status: 201 });
    const run = spine.runs.get(String(reply.body.runId))!;
    return { run, model: run.requested.model, why: spine.routeDecisions.get(run.routeDecisionId!)!.why };
  };
  /** Whether somebody could review what these runs made together. */
  const reviewable = (group: string) => {
    const members = spine.chains.groupMembers(spine.chains.groupByLabel({ botId: "lead", threadId: "lead-thread" }, group)!.id);
    const makers: Maker[] = members.map(({ id, botId, requested }) => ({ runId: id, botId, requested, vendor: null, turns: [{ instanceId: requested.instanceId, model: requested.model, identity: known(requested.model) }] }));
    return reviewPick(world(entries), reviewRoleOf(roles())!, { risk: "high", level: "normal", diversity: "required", makers }).ok;
  };
  return { spine, roles, slice, reviewable };
}
const HIGH = { risk: "high", riskReason: "it moves money" };
const GROUP = { reviewGroup: "app" };

describe("the slices of a high-risk group", () => {
  it.each([["ordinary first", [{}, HIGH, {}]], ["risky first", [HIGH, {}, HIGH]]] as const)("leave a model that can review them together, %s", async (_name, asks) => {
    const at = setUp(ONE_MAKER);
    const made = [];
    for (const ask of asks) made.push(await at.slice({ ...GROUP, ...ask }));
    expect(made.map((found) => found.model)).toEqual(["alpha-mid", "alpha-mid", "alpha-mid"]);
    expect(at.reviewable("app")).toBe(true);
    expect(made.find((found) => found.run.risk.level === "high")!.why).toContain("kept free to review this high-risk work");
  });

  it("are routed as before where another maker's model can review them", async () => {
    const at = setUp([...ONE_MAKER, entry("beta-mid", "standard")]);
    const first = await at.slice(GROUP);
    const risky = await at.slice({ ...GROUP, ...HIGH });
    expect(risky.model).toBe("alpha-big");
    expect(first.model).not.toBe(risky.model);
    expect(at.reviewable("app")).toBe(true);
  });

  it("are routed as before where nobody could review them whatever ran", async () => {
    const at = setUp([entry("alpha-small", "economy"), entry("alpha-mid", "standard")]);
    expect((await at.slice({ ...GROUP, ...HIGH })).model).toBe("alpha-mid");
  });
});

describe("high-risk work on its own", () => {
  it("goes to the strong model as before: the ordinary one can review it", async () => {
    const at = setUp(ONE_MAKER);
    expect((await at.slice(HIGH)).model).toBe("alpha-big");
  });

  it("ordinary groups, and a model the lead names, are left alone", async () => {
    const at = setUp(ONE_MAKER);
    expect((await at.slice({ ...GROUP, difficulty: "hard", difficultyReason: "many parts depend on each other" })).model).toBe("alpha-big");
    expect((await at.slice({ reviewGroup: "other", ...HIGH, selection: { instanceId: "acct-alpha", model: "alpha-big" }, reason: "the person asked for it" })).model).toBe("alpha-big");
  });
});

describe("which models are kept", () => {
  const by = (model: string): Maker => ({ runId: model, botId: "a-bot", requested: { instanceId: "acct-alpha", model }, vendor: null, turns: [] });
  it("the last one, by what it is and not by its name, also while its account is at a limit; none below high risk", () => {
    const at = setUp(ONE_MAKER);
    const listedTwice = [...ONE_MAKER, { ...entry("alpha-big", "premium"), instanceId: "acct-other" }];
    const kept = (entries: FixtureEntry[], risk: "normal" | "high", limited = false) => {
      const view = world(entries);
      const quota = limited ? { ...UNKNOWN_HEADROOM, headroom: (key: { instanceId: string; model: string; variant: string }) => ({ ...UNKNOWN_HEADROOM.headroom(key), refusal: { reason: "limit" as const, until: 2 } }) } : view.quota;
      return keptForReview({ ...view, quota }, at.roles(), { risk, makers: [by("alpha-mid")] }).map((key) => `${key.instanceId}/${key.model}`);
    };
    expect(kept(ONE_MAKER, "high")).toEqual(["acct-alpha/alpha-big"]);
    expect(kept(ONE_MAKER, "high", true)).toEqual(["acct-alpha/alpha-big"]);
    expect(kept(listedTwice, "high").sort()).toEqual(["acct-alpha/alpha-big", "acct-other/alpha-big"]);
    expect(kept(ONE_MAKER, "normal")).toEqual([]);
    expect(kept([...ONE_MAKER, entry("beta-mid", "standard")], "high")).toEqual([]);
  });
});
