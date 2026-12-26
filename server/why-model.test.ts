import { describe, expect, it, vi } from "vitest";
import type { TaskUsage } from "../shared/wire.ts";
import type { RouteDecision } from "./routing/route-decisions.ts";
import { whyThisModel, type WhyModelInput } from "./why-model.ts";

// Fixture names only: what the records hold, passed through as they are.
const BOT_MODEL = { instanceId: "engine-a", model: "model-a" };
const PICK = { instanceId: "engine-b", model: "model-b", variant: "fast" };

const decision: RouteDecision = {
  id: "dec-1", roleId: "general", requestedBy: { kind: "system", component: "session-model" } as RouteDecision["requestedBy"],
  profile: { level: "normal", levelReason: "some decisions" }, constraints: { requesterVendor: null } as RouteDecision["constraints"], policy: {} as RouteDecision["policy"],
  poolVersion: 3, quotaSnapshotAt: null,
  candidates: [
    { key: { instanceId: "engine-b", model: "model-b", variant: "fast" }, vendor: "vendor-b", level: "normal", rank: 1, verified: true, headroom: "ample", priceBasis: "subscription", reasons: ["cheapest capable"] },
    { key: { instanceId: "engine-c", model: "model-c", variant: "" }, vendor: null, level: "normal", rank: 2, verified: false, headroom: "unknown", priceBasis: "metered", reasons: [] },
  ],
  excluded: [{ key: { instanceId: "engine-d", model: "model-d", variant: "" }, vendor: "vendor-d", level: null, code: "needs-auth", detail: "not signed in" }],
  level: "normal", why: "The work was said to be normal.",
  chosen: { instanceId: "engine-b", model: "model-b", variant: "fast", vendor: "vendor-b", level: "normal" },
  chosenBy: "router-top", reason: null, concerns: [], decidedAt: 1_000,
};
const usage: TaskUsage = { input: 1_200, output: 300, cachedInput: 1_000, costUsd: null, turns: 2 };

function input(overrides: Partial<WhyModelInput> = {}): WhyModelInput {
  return {
    threadId: "t1", botId: "pepper", botModel: BOT_MODEL, run: null, thread: null,
    decision: (id) => (id === "dec-1" ? decision : null),
    sessionModel: null, usage, cost: vi.fn(() => ({ usd: 0.0123, source: "estimated" as const })),
    ...overrides,
  };
}

describe("whyThisModel", () => {
  it("a routed thread: the router's pick, the candidates in rank order, what it left out and why", () => {
    const why = whyThisModel(input({ thread: { selection: PICK, source: "router", routeDecisionId: "dec-1" }, sessionModel: "model-b" }));
    expect(why).toMatchObject({ source: "router", requested: PICK, actual: "model-b", differs: false });
    expect(why.decision).toEqual({
      id: "dec-1", roleId: "general", tier: "normal", level: "normal", levelReason: "some decisions", why: "The work was said to be normal.", chosenBy: "router-top", reason: null, decidedAt: 1_000,
      candidates: [
        { instanceId: "engine-b", model: "model-b", variant: "fast", vendor: "vendor-b", tier: "normal", rank: 1, verified: true, headroom: "ample", priceBasis: "subscription", reasons: ["cheapest capable"] },
        { instanceId: "engine-c", model: "model-c", variant: "", vendor: null, tier: "normal", rank: 2, verified: false, headroom: "unknown", priceBasis: "metered", reasons: [] },
      ],
      excluded: [{ instanceId: "engine-d", model: "model-d", variant: "", vendor: "vendor-d", tier: "in no level", code: "needs-auth", detail: "not signed in" }],
    });
    expect(why.tokens).toEqual({ input: 1_200, output: 300, cachedInput: 1_000 });
    expect(why.cost).toEqual({ usd: 0.0123, source: "estimated" });
  });

  it("a decision from before levels keeps the tier it had", () => {
    const old = { ...decision, level: null, why: null, profile: {}, chosen: { ...decision.chosen, level: null, tier: "mid" }, candidates: [{ ...decision.candidates[0]!, level: null, tier: "mid" }], excluded: [] };
    const why = whyThisModel(input({ thread: { selection: PICK, source: "router", routeDecisionId: "dec-1" }, decision: () => old }));
    expect(why.decision).toMatchObject({ tier: "mid", level: null, levelReason: null, why: null, candidates: [{ tier: "mid" }] });
  });

  it("flags a run whose actual model differs from the one requested", () => {
    const why = whyThisModel(input({ thread: { selection: PICK, source: "router", routeDecisionId: "dec-1" }, sessionModel: "model-b-2026" }));
    expect(why).toMatchObject({ actual: "model-b-2026", differs: true });
  });

  it("a delegated run owns the thread: its frozen selection and decision win, and its own actual model", () => {
    const why = whyThisModel(input({
      thread: { selection: BOT_MODEL, source: "person", routeDecisionId: null },
      run: { requested: { ...PICK, frozen: { at: 1 } }, routeDecisionId: "dec-1", actualModel: "model-b" },
      sessionModel: "something-else",
    }));
    expect(why).toMatchObject({ source: "run", requested: PICK, actual: "model-b", differs: false });
    expect(why.requested).not.toHaveProperty("frozen");
    expect(why.decision?.id).toBe("dec-1");
  });

  it("the owner's switch and the spine off carry no decision", () => {
    expect(whyThisModel(input({ thread: { selection: PICK, source: "person", routeDecisionId: null } }))).toMatchObject({ source: "person", decision: null });
    expect(whyThisModel(input())).toMatchObject({ source: "bot", requested: BOT_MODEL, decision: null, actual: null, differs: false });
  });

  it("says nothing of tokens or cost before a turn reported them, and passes on a price that is not known", () => {
    expect(whyThisModel(input({ usage: { input: 0, output: 0, costUsd: null, turns: 0 } }))).toMatchObject({ tokens: null, cost: null });
    expect(whyThisModel(input({ cost: () => null })).cost).toBeNull();
  });
});
