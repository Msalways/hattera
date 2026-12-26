// Choosing by the owner's levels (router.ts), always with more than one
// provider: the next one in a level keeps the work going, work handed out
// together is shared, a level that cannot take work gives it to the next, and
// a failed check moves it up. Neutral names (P1-02).
import { describe, expect, it } from "vitest";

import { LEVELS, UNKNOWN_AUTH, UNKNOWN_PRICE, type EngineCapability, type Level, type ModelIdentity, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { LEVEL_TEXT, levelsFrom } from "./levels.ts";
import { candidates, decide, UNKNOWN_HEADROOM, type Decided, type Headroom, type RouteConstraints, type RouteProfile, type RouterWorld } from "./router.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";

const NOW = 1_800_000_000_000;
const model = (maker: string, id: string): ModelIdentity => ({ known: true, maker, id, name: id, base: id, released: "2026-01-01", source: "maker-catalog" });
/** An entry of account `one`, `two` or `three`, each its own maker's. */
const entry = (instanceId: string, name: string, level: Level | null, more: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId, model: name, variant: "", vendor: `vendor-${instanceId}`, vendorSource: "engine", tier: level, tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null, identity: model(`maker-${instanceId}`, name), ...more,
});
const engine = (instanceId: string, more: Partial<EngineCapability> = {}): EngineCapability => ({
  instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
  toolScopeSupport: "native-and-mcp", approvalModes: ["ask"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {}, ...more,
});
const role = (more: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId: "builder", defaultTier: "standard", version: 1, writerClass: "writer", mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  allowedTiers: ["standard"], highRiskTiers: [], diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1, ...more,
});
interface Setup {
  engines?: Record<string, Partial<EngineCapability>>;
  headroom?: Record<string, Partial<Headroom>>;
  pool?: Partial<PoolResponse>;
}
function world(entries: readonly FixtureEntry[], setup: Setup = {}): RouterWorld {
  return {
    pool: poolOf(entries, setup.pool), engines: [...new Set(entries.map((item) => item.instanceId))].map((id) => engine(id, setup.engines?.[id])),
    models: () => ({ price: UNKNOWN_PRICE, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
    quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...setup.headroom?.[key.instanceId] }), snapshotAt: () => null }, now: NOW,
  };
}
const choose = (at: RouterWorld, profile: RouteProfile = {}, constraints: Omit<RouteConstraints, "requesterVendor"> = {}, who = role()): Extract<Decided, { ok: true }>["decision"] => {
  const decided = decide(at, { role: who, profile, constraints, requestedBy: { kind: "lead", botId: "lead" } });
  if (!decided.ok) throw new Error(decided.error);
  return decided.decision;
};
const key = (instanceId: string, name: string): PoolKey => ({ instanceId, model: name, variant: "" });
const chosen = (decision: { chosen: PoolKey }) => `${decision.chosen.instanceId}/${decision.chosen.model}`;
const LIMIT = { refusal: { reason: "limit" as const, until: NOW + 3_600_000 } };

/** Two providers side by side in each of three levels. */
const SIDE_BY_SIDE = [
  entry("one", "big", "hard"), entry("two", "large", "hard"), entry("one", "mid", "normal"), entry("two", "medium", "normal"), entry("two", "small", "easy"), entry("one", "tiny", "easy"),
];

describe("the levels", () => {
  it("are one list, strongest first; each start goes up, then down, over all of them", () => {
    expect(LEVELS).toEqual(["extra_hard", "hard", "normal", "easy", "very_easy"]);
    expect(levelsFrom("normal")).toEqual(["normal", "hard", "extra_hard", "easy", "very_easy"]);
    expect(levelsFrom("very_easy")).toEqual(["very_easy", "easy", "normal", "hard", "extra_hard"]);
    for (const level of LEVELS) expect([...levelsFrom(level)].sort()).toEqual([...LEVELS].sort());
    expect(Object.keys(LEVEL_TEXT)).toEqual([...LEVELS]);
  });
});

describe("inside a level the next provider keeps the work going", () => {
  it.each([
    ["at its limit", { headroom: { one: LIMIT } }, "at its limit"],
    ["signed out", { engines: { one: { state: "signed-out" as const, reason: "sign in again" } } }, "its engine is not ready"],
    ["without the permission check", { engines: { one: { perCallEnforcement: null } } }, "its engine has not passed the permission check"],
  ])("when the first is %s", (_what, setup, words) => {
    const decision = choose(world(SIDE_BY_SIDE, setup));
    expect(chosen(decision)).toBe("two/medium");
    expect(decision).toMatchObject({ level: "normal", concerns: [] });
    expect(decision.why).toBe(`Nobody said how hard the work is, so it counts as normal. 1 before it in the level cannot run now (${words}).`);
  });

  it("when the first lacks a tool or images the work needs", () => {
    const needs = role({ required: { images: true, toolScope: "native-and-mcp" } });
    expect(chosen(choose(world(SIDE_BY_SIDE, { engines: { one: { toolScopeSupport: "mcp" } } }), {}, {}, needs))).toBe("two/medium");
    expect(chosen(choose(world(SIDE_BY_SIDE, { engines: { one: { images: null } } }), {}, {}, needs))).toBe("two/medium");
  });
});

describe("work handed out at the same time", () => {
  it("three pieces over two accounts: one each, then the first again, in the list's order", () => {
    const at = world([entry("one", "mid", "normal"), entry("one", "mid-b", "normal"), entry("two", "medium", "normal")]);
    const alongside: string[] = [];
    const taken = [1, 2, 3].map(() => {
      const decision = choose(at, {}, { alongside: [...alongside] });
      alongside.push(decision.chosen.instanceId);
      return decision;
    });
    expect(taken.map(chosen)).toEqual(["one/mid", "two/medium", "one/mid"]);
    expect(taken[1]!.why).toContain("Work handed out at the same time already runs on the accounts before it.");
    expect(taken[0]!.why).not.toContain("at the same time");
  });

  it("stays in the level: a free account in another one takes nothing", () => {
    const at = world([entry("one", "mid", "normal"), entry("two", "large", "hard")]);
    expect(chosen(choose(at, {}, { alongside: ["one", "one"] }))).toBe("one/mid");
  });
});

describe("a level that cannot take the work", () => {
  it("empty: the nearest above, else the nearest below", () => {
    const upper = choose(world([entry("one", "big", "hard"), entry("two", "small", "easy")]));
    expect([chosen(upper), upper.concerns]).toEqual(["one/big", ["fallback"]]);
    expect(upper.why).toContain("Normal is empty. So hard took it.");
    const lower = choose(world([entry("two", "small", "easy"), entry("one", "tiny", "very_easy")]));
    expect(chosen(lower)).toBe("two/small");
  });

  it("nothing in it can run: above, then below, then what stands in no level", () => {
    const entries = [entry("one", "mid", "normal"), entry("two", "large", "hard"), entry("three", "small", "easy"), entry("four", "loose", null)];
    expect(chosen(choose(world(entries, { headroom: { one: LIMIT } })))).toBe("two/large");
    expect(chosen(choose(world(entries, { headroom: { one: LIMIT, two: LIMIT } })))).toBe("three/small");
    const last = choose(world(entries, { headroom: { one: LIMIT, two: LIMIT, three: LIMIT } }));
    expect(last).toMatchObject({ chosen: { instanceId: "four", level: null }, concerns: ["fallback"] });
    expect(last.why).toContain("Nothing in normal, hard, easy can run now (at its limit). So a model that stands in no level took it.");
    // A pick cannot name it while something else can run.
    const refused = decide(world(entries), { role: role(), requestedBy: { kind: "lead", botId: "lead" }, pick: key("four", "loose"), reason: "it is new" });
    expect(refused).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringContaining("stands in no level") });
  });

  it("refuses only when nothing at all can run, and says what the owner can do", () => {
    const entries = [entry("one", "mid", "normal", { whyNot: "needs-yes" }), entry("two", "large", null)];
    const refused = decide(world(entries, { engines: { two: { state: "signed-out", reason: "signed out" } } }), { role: role(), requestedBy: { kind: "system", component: "t" } });
    expect(refused).toMatchObject({ ok: false, code: "no-candidates" });
    expect(!refused.ok && refused.error).toMatch(/The owner can say yes to an account that charges for each use; or sign in to an engine, or turn one on \(Settings/);
  });

  it("with one provider only, everything still works", () => {
    const alone = [entry("one", "mid", "normal"), entry("one", "big", "hard")];
    expect(chosen(choose(world(alone)))).toBe("one/mid");
    expect(chosen(choose(world(alone), { level: "easy", judged: true }))).toBe("one/mid");
    expect(chosen(choose(world(alone), {}, { alongside: ["one", "one"] }))).toBe("one/mid");
  });
});

describe("an older version", () => {
  it("runs only while its newer one cannot, before the level is left", () => {
    const newer = entry("one", "line-2", "normal");
    const entries = [newer, entry("one", "line-1", "normal", { olderThan: key("one", "line-2") }), entry("two", "large", "hard")];
    const list = candidates(world(entries), role());
    expect(list.candidates.map((candidate) => candidate.key.model)).toEqual(["line-2"]);
    expect(list.excluded).toEqual([expect.objectContaining({ key: key("one", "line-1"), code: "newer-version" })]);
    const gone = [{ ...newer, available: false, unavailableReason: "no longer offered" }, ...entries.slice(1)];
    expect(chosen(choose(world(gone)))).toBe("one/line-1");
  });
});

describe("where work starts", () => {
  it("says so when easy work is not judged by anything", () => {
    const decision = choose(world(SIDE_BY_SIDE), { level: "very_easy", levelReason: "one rename" });
    expect(decision).toMatchObject({ level: "normal", profile: { level: "very_easy", levelReason: "one rename" } });
    expect(decision.why).toBe("The work was said to be very easy. No check of the project's and no independent review will judge the result, so it starts at normal.");
    expect(chosen(choose(world(SIDE_BY_SIDE), { level: "very_easy", judged: true }))).toBe("two/small");
  });
});

describe("a failed check moves the work up", () => {
  const failed = (instanceId: string, name: string, level: Level = "normal"): RouteConstraints["evidence"] => ({ runId: "run-1", failed: key(instanceId, name), level });

  it("one level, from the model that failed, over empty ones, once per failure", () => {
    const first = choose(world(SIDE_BY_SIDE), {}, { evidence: failed("two", "medium") });
    expect(first).toMatchObject({ level: "hard", concerns: ["moved-up"] });
    expect(first.why).toContain("Run run-1 failed a check at normal, so the work moves up to hard.");
    const gap = [entry("two", "medium", "normal"), entry("one", "top", "extra_hard")];
    expect(chosen(choose(world(gap), {}, { evidence: failed("two", "medium") }))).toBe("one/top");
    // Easy work that failed goes to normal, never straight past it.
    expect(choose(world(SIDE_BY_SIDE), { level: "easy", judged: true }, { evidence: failed("two", "small", "easy") }).level).toBe("normal");
  });

  it("at the top: the next entry there that is known to be another model, else it stays and says so", () => {
    const evidence = failed("one", "big", "hard");
    const moved = choose(world(SIDE_BY_SIDE), { level: "hard" }, { evidence });
    expect(chosen(moved)).toBe("two/large");
    expect(moved.concerns).toEqual(["moved-up"]);
    expect(moved.why).toContain("and there is no level above it. Another model there takes it.");
    // The same model in another program, or one nobody can tell, is not another model.
    const same = [entry("one", "big", "hard"), entry("two", "big", "hard", { identity: model("maker-one", "big") }), entry("three", "who", "hard", { identity: { known: false, why: "alias" } })];
    const stays = choose(world(same), { level: "hard" }, { evidence });
    expect([chosen(stays), stays.concerns]).toEqual(["one/big", []]);
    expect(stays.why).toContain("None there is known to be another model, so it stays at hard.");
  });

  it("not while the levels are Hattera's own, and it says that", () => {
    const decision = choose(world(SIDE_BY_SIDE, { pool: { groupsBy: "hattera" } }), {}, { evidence: failed("two", "medium") });
    expect(decision).toMatchObject({ level: "normal", concerns: [] });
    expect(decision.why).toContain("the owner has not accepted the levels yet, so the work does not move up");
  });
});
