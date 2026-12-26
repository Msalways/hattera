// Work handed out by separate calls shares the accounts of a level from the
// moment it is chosen (in-use.ts), over two providers. Neutral names (P1-02).
import { describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, UNKNOWN_PRICE, type EngineCapability, type RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { createInUse } from "./in-use.ts";
import { admitLeadAsk, type LeadAskInput } from "./room-asks.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";

const entry = (instanceId: string): FixtureEntry => ({
  instanceId, model: "mid", variant: "", vendor: `vendor-${instanceId}`, vendorSource: "engine", tier: "normal", tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null,
});
const engine = (instanceId: string): EngineCapability => ({
  instanceId, driverKind: "d", vendors: null, needsLogin: "none", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null, toolScopeSupport: null, approvalModes: null,
  perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
});
const world: RouterWorld = {
  pool: poolOf([entry("one"), entry("two")]), engines: [engine("one"), engine("two")],
  models: () => ({ price: UNKNOWN_PRICE, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }), quota: UNKNOWN_HEADROOM, now: 1,
};
const role: RolePolicy = {
  roleId: "builder", defaultTier: "standard", version: 1, writerClass: "none", mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  allowedTiers: ["standard"], highRiskTiers: [], diversity: [], required: {}, bots: ["b"], botsSource: "owner", source: "seed", updatedAt: 1,
};
const LEAD = { botId: "lead", threadId: "t" };

describe("choices on their way to a run", () => {
  it("count for the same requester in the same conversation until they are given back, once", () => {
    const inUse = createInUse();
    const first = inUse.take(LEAD, ["one"]);
    const second = inUse.take(LEAD, ["one", "two"]);
    expect(inUse.taken(LEAD)).toEqual(["one", "one", "two"]);
    expect(inUse.taken({ ...LEAD, threadId: "other" })).toEqual([]);
    first();
    first();
    expect(inUse.taken(LEAD)).toEqual(["one", "two"]);
    second();
    expect(inUse.taken(LEAD)).toEqual([]);
  });

  it("two asks made at once take one account each; when one fails, its account is free again", async () => {
    const inUse = createInUse();
    const ask = () => {
      let release = () => {};
      const input: LeadAskInput = {
        threadId: "t", senderId: "lead", leadBots: ["lead"], bots: [{ id: "b", name: "B" }], routing: null, roles: [role], requester: { botId: "lead" }, facts: () => ({ effortLevels: null, variants: [] }),
        // Both calls wait for the world at the same time.
        world: async () => { await new Promise((done) => setTimeout(done, 5)); return world; },
        discussion: { refusal: () => null, accepted: () => {} },
        sharing: { alongside: () => inUse.taken(LEAD), hold: (accounts) => { release = inUse.take(LEAD, accounts); } },
      };
      return admitLeadAsk(input).then((admitted) => {
        if (!admitted.ok) throw new Error(admitted.error);
        return { account: admitted.value[0]!.selection.instanceId, release: () => release() };
      });
    };
    const [a, b] = await Promise.all([ask(), ask()]);
    expect([a.account, b.account].sort()).toEqual(["one", "two"]);
    const [one, two] = a.account === "one" ? [a, b] : [b, a];
    one.release();
    expect((await ask()).account).toBe("one");
    two.release();
  });
});
