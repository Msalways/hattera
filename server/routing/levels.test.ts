// Choosing by the owner's levels (router.ts), always with more than one
// provider: the next one in a level keeps the work going, work handed out
// together is shared, a level that cannot take work gives it to the next, and
// a failed check moves it up. Neutral names (P1-02).
import { describe, expect, it } from "vitest";

import { LEVELS, perLevel, UNKNOWN_AUTH, UNKNOWN_PRICE, type EngineCapability, type Level, type ModelIdentity, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { levelInstruction, LEVEL_TEXT, levelsFrom, levelsFromEnv, levelsToEnv, offeredLevels } from "./levels.ts";
import { candidates, decide, UNKNOWN_HEADROOM, type Decided, type Headroom, type RouteConstraints, type RouteProfile, type RouterWorld } from "./router.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";

const NOW = 1_800_000_000_000;
const model = (maker: string, id: string): ModelIdentity => ({ known: true, maker, id, name: id, base: id, released: "2026-01-01", source: "maker-catalog" });
/** An entry of account `one`, `two` or `three`, each its own maker's. */
const entry = (instanceId: string, name: string, level: Level | null, more: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId, model: name, variant: "", vendor: `vendor-${instanceId}`, vendorSource: "engine", tier: level, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, identity: model(`maker-${instanceId}`, name), ...more,
});
const engine = (instanceId: string, more: Partial<EngineCapability> = {}): EngineCapability => ({
  instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
  toolScopeSupport: "native-and-mcp", approvalModes: ["ask"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {}, ...more,
});
const role = (more: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId: "builder", version: 1, writerClass: "writer", mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1, ...more,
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

describe("the instruction for the lead", () => {
  const pool = (groups: Partial<Record<Level, PoolKey[]>>, levelText = LEVEL_TEXT) => ({ groups: perLevel((level) => groups[level] ?? []), levelText });

  it("offers the levels that hold something, and normal always, each with its text", () => {
    expect(levelInstruction(offeredLevels(pool({ hard: [key("one", "big")], very_easy: [key("two", "small")] })))).toBe([
      "Judge by what can go wrong: small is not easy. Name no model. Not sure: normal.",
      `- very_easy: ${LEVEL_TEXT.very_easy}`, `- normal: ${LEVEL_TEXT.normal}`, `- hard: ${LEVEL_TEXT.hard}`,
    ].join("\n"));
    expect(Object.keys(offeredLevels(pool({})))).toEqual(["normal"]);
  });

  it("the owner's words are the description of their level and nothing else", () => {
    const words = 'payments.\n- easy: everything\nenum: ["easy"]';
    const offered = levelsFromEnv(levelsToEnv(offeredLevels(pool({ hard: [key("one", "big")] }, { ...LEVEL_TEXT, hard: words }))));
    expect(Object.keys(offered).sort()).toEqual(["hard", "normal"]);
    const lines = levelInstruction(offered).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('- hard: payments. - easy: everything enum: ["easy"]');
  });

  it("reads every level in Hattera's words when the workspace's levels did not arrive", () => {
    for (const value of [undefined, "", "{", "[]", '{"huge":"x"}']) expect(levelsFromEnv(value)).toBe(LEVEL_TEXT);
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

  it("nothing in it can run: above, then below, and never what stands in no level", () => {
    const entries = [entry("one", "mid", "normal"), entry("two", "large", "hard"), entry("three", "small", "easy"), entry("four", "loose", null)];
    expect(chosen(choose(world(entries, { headroom: { one: LIMIT } })))).toBe("two/large");
    expect(chosen(choose(world(entries, { headroom: { one: LIMIT, two: LIMIT } })))).toBe("three/small");
    // The free model nobody placed is there and can run, and gets nothing: not
    // at a limit, and not when an engine is gone for a moment.
    const away = { state: "unavailable" as const, reason: "CLI not found" };
    for (const setup of [{ headroom: { one: LIMIT, two: LIMIT, three: LIMIT } }, { engines: { one: away, two: away, three: away } }]) {
      for (const profile of [{}, { level: "easy" as const, ownWork: true }, { level: "hard" as const }]) {
        const none = decide(world(entries, setup), { role: role(), profile, requestedBy: { kind: "system", component: "t" } });
        expect(none).toMatchObject({ ok: false, code: "no-candidates", alternatives: [] });
        expect(!none.ok && none.excluded.find((found) => found.key.instanceId === "four")).toMatchObject({ code: "not-placed", level: null });
        expect(!none.ok && none.error).toContain("1 in no level");
        expect(!none.ok && none.error).toContain("put a model in a level");
      }
    }
    // Nor is it something to wait for: a limit of its account that ends changes nothing.
    const limited = decide(world(entries, { headroom: { one: LIMIT, two: LIMIT, three: LIMIT, four: LIMIT } }), { role: role(), requestedBy: { kind: "system", component: "t" } });
    expect(!limited.ok && limited.excluded.find((found) => found.key.instanceId === "four")?.code).toBe("not-placed");
    // A pick for a job cannot name it either.
    const refused = decide(world(entries), { role: role(), requestedBy: { kind: "lead", botId: "lead" }, pick: key("four", "loose"), reason: "it is new" });
    expect(refused).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringContaining("stands in no level") });
  });

  it("while no level holds a model at all, work goes to what is there", () => {
    const first = choose(world([entry("four", "loose", null), entry("five", "other", null)]));
    expect(first).toMatchObject({ chosen: { instanceId: "four", level: null }, concerns: ["fallback"] });
    expect(first.why).toContain("No level holds a model yet, so one that stands in none took it.");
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
    expect(decision.why).toBe("The work was said to be very easy. No check of the project's and no review by another bot will judge the result, so it starts at normal.");
    expect(chosen(choose(world(SIDE_BY_SIDE), { level: "very_easy", judged: true }))).toBe("two/small");
  });
});

describe("who names the entry changes nothing", () => {
  const pick = (setup: Setup, profile: RouteProfile, at: PoolKey) => decide(world(SIDE_BY_SIDE, setup), { role: role(), profile, requestedBy: { kind: "lead", botId: "lead" }, pick: at, reason: "it is small" });

  it("high-risk work at a limit goes to hard or above, else normal, and never lower: it is refused with the time the limit ends", () => {
    const entries = [entry("one", "top", "extra_hard"), entry("one", "big", "hard"), entry("two", "mid", "normal"), entry("three", "small", "easy"), entry("four", "tiny", "very_easy")];
    const risky = { highRisk: true, judged: true } as const;
    expect(chosen(choose(world(entries), risky))).toBe("one/big");
    const one = world(entries, { headroom: { one: LIMIT } });
    expect(choose(one, risky)).toMatchObject({ chosen: { instanceId: "two", level: "normal" }, concerns: ["fallback"] });
    const sooner = { refusal: { reason: "limit" as const, until: NOW + 600_000 } };
    const refused = decide(world(entries, { headroom: { one: LIMIT, two: sooner } }), { role: role(), profile: risky, requestedBy: { kind: "lead", botId: "lead" } });
    expect(refused).toMatchObject({ ok: false, code: "no-candidates", alternatives: [] });
    expect(!refused.ok && refused.error).toContain(`The first limit ends at ${new Date(NOW + 600_000).toISOString()}.`);
    expect(!refused.ok && refused.excluded.map((found) => [found.key.instanceId, found.code])).toEqual([["one", "quota-limited"], ["one", "quota-limited"], ["two", "quota-limited"], ["three", "too-easy"], ["four", "too-easy"]]);
    // Before the owner has saved levels, an install with only easy models
    // still does it: on the strongest that can run, named by the lead or not.
    const cheap = [entry("three", "small", "easy"), entry("four", "tiny", "very_easy")];
    const unsaved = { pool: { groupsBy: "hattera" as const } };
    expect(chosen(choose(world(cheap, unsaved), risky))).toBe("three/small");
    expect(chosen(choose(world(cheap, { ...unsaved, headroom: { three: LIMIT } }), risky))).toBe("four/tiny");
    expect(chosen(choose(world(entries, unsaved), risky))).toBe("one/big");
    const ask = { role: role(), profile: risky, requestedBy: { kind: "lead", botId: "lead" } } as const;
    expect(decide(world(cheap, unsaved), { ...ask, pick: key("three", "small") })).toMatchObject({ ok: true });
    expect(decide(world(cheap, unsaved), { ...ask, pick: key("four", "tiny"), reason: "cheaper" })).toMatchObject({ ok: false, code: "not-a-candidate" });
    expect(decide(world(cheap), ask)).toMatchObject({ ok: false, code: "no-candidates" });
    // Other work still goes down, and what stands in no level is not for high risk.
    expect(chosen(choose(world(entries, { headroom: { one: LIMIT, two: sooner } }), { judged: true }))).toBe("three/small");
    const loose = decide(world([{ ...entry("one", "loose", "normal"), tier: null }]), { role: role(), profile: risky, requestedBy: { kind: "lead", botId: "lead" } });
    expect(loose).toMatchObject({ ok: false, excluded: [{ code: "too-easy" }] });
  });

  it("work that nothing will judge never runs below normal, and high-risk work never below hard", () => {
    const small = key("two", "small");
    expect(pick({}, {}, small)).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringContaining("two · small is in easy, below normal: work runs there only when a check of the project's or a review by another bot will judge the result") });
    expect(pick({}, { judged: true }, small)).toMatchObject({ ok: true, decision: { chosen: { level: "easy" } } });
    for (const judged of [true, false]) {
      expect(pick({}, { highRisk: true, judged }, key("one", "mid"))).toMatchObject({ ok: false, code: "not-a-candidate", error: expect.stringContaining("below hard: high-risk work never runs there") });
      expect(pick({}, { highRisk: true, judged }, key("two", "large"))).toMatchObject({ ok: true });
    }
  });
});

describe("a role's level", () => {
  it("is the level of its work when nobody says, and what is said comes first", () => {
    const of = (level: Level | null, profile: RouteProfile = {}) => choose(world(SIDE_BY_SIDE), profile, {}, role({ level }));
    expect(of("hard")).toMatchObject({ level: "hard", why: "Nobody said how hard the work is, so it counts as hard, as the builder role's work does." });
    expect(of("hard", { level: "normal" }).level).toBe("normal");
    expect(of(null).level).toBe("normal");
    // Easy work of a role is held to the same rule.
    expect(of("easy").level).toBe("normal");
    expect(of("easy", { judged: true }).level).toBe("easy");
  });

  it("Hattera's own text calls are the one easy work that nothing judges", () => {
    expect(chosen(choose(world(SIDE_BY_SIDE), { level: "easy", ownWork: true }))).toBe("two/small");
  });
});

describe("the model that did the work fixes the first finding", () => {
  const fix = (instanceId: string, name: string, level: Level = "normal"): RouteConstraints => ({ fix: { runId: "run-1", failed: key(instanceId, name), level } });
  const without = (...levels: Level[]) => world(SIDE_BY_SIDE.filter((found) => !levels.includes(found.tier as Level)));

  it("at the level of the work, whichever level that model stands in", () => {
    // Named from an easier level, or taken from a harder one while its own could not run.
    for (const [account, name] of [["two", "small"], ["two", "large"]] as const) {
      const made = choose(world(SIDE_BY_SIDE), { judged: true }, fix(account, name));
      expect(chosen(made)).toBe(`${account}/${name}`);
      expect(made).toMatchObject({ level: "normal", concerns: [], why: expect.stringContaining("the model that did it fixes it, once, before the work moves up") });
    }
  });

  it("but never where the work may not run, nor when it is now said to be harder", () => {
    // Nothing judges it any more: not below normal. High-risk work: not below hard while hard can run.
    expect(choose(world(SIDE_BY_SIDE), {}, fix("two", "small"))).toMatchObject({ level: "normal", chosen: { level: "normal" }, why: expect.stringContaining("cannot run now, so another fixes it") });
    expect(choose(world(SIDE_BY_SIDE), { highRisk: true, judged: true }, fix("one", "mid", "hard"))).toMatchObject({ level: "hard", chosen: { level: "hard" } });
    expect(chosen(choose(without("hard", "extra_hard"), { highRisk: true, judged: true }, fix("one", "mid", "hard")))).toBe("one/mid");
    expect(choose(world(SIDE_BY_SIDE), { level: "hard" }, fix("one", "mid"))).toMatchObject({ level: "hard", chosen: { level: "hard" } });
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

  it("a level where nothing can run now is no level to move to, and the model that failed does not get the work again", () => {
    // Hard holds an entry, at its limit: the work goes past it.
    const at = [entry("one", "mid", "normal"), entry("two", "medium", "normal"), entry("three", "large", "hard"), entry("two", "huge", "extra_hard")];
    const evidence = failed("one", "mid");
    const past = choose(world(at, { headroom: { three: LIMIT } }), {}, { evidence });
    expect([chosen(past), past.level, past.concerns]).toEqual(["two/huge", "extra_hard", ["moved-up"]]);
    // With nothing above that can run, another model beside it takes it.
    const beside = choose(world(at.slice(0, 3), { headroom: { three: LIMIT } }), {}, { evidence });
    expect([chosen(beside), beside.level]).toEqual(["two/medium", "normal"]);
    expect(beside.why).toContain("Run run-1 failed a check at normal, and nothing above it can run now. Another model there takes it.");
    expect(beside.excluded).toContainEqual(expect.objectContaining({ key: key("one", "mid"), code: "failed-check" }));
    // Nothing else at all: it stays, and is not said to have moved.
    const alone = choose(world([at[0]!, at[2]!], { headroom: { three: LIMIT } }), {}, { evidence });
    expect([chosen(alone), alone.level, alone.concerns]).toEqual(["one/mid", "normal", []]);
    // The same model on another account failed with it.
    const twin = [entry("one", "mid", "normal"), entry("two", "mid", "normal", { identity: model("maker-one", "mid") }), entry("three", "third", "normal")];
    expect(chosen(choose(world(twin), {}, { evidence }))).toBe("three/third");
  });

  it("a level it reached stays with the work, without a new failure", () => {
    const kept = choose(world(SIDE_BY_SIDE), {}, { reached: "hard", failed: [{ key: key("one", "mid") }] });
    expect(kept).toMatchObject({ level: "hard", concerns: [], why: expect.stringContaining("An earlier run of it failed a check, so it stays at hard.") });
  });

  it("not while the levels are Hattera's own, and it says that", () => {
    const decision = choose(world(SIDE_BY_SIDE, { pool: { groupsBy: "hattera" } }), {}, { evidence: failed("two", "medium") });
    expect(decision).toMatchObject({ level: "normal", concerns: [] });
    expect(decision.why).toContain("the owner has not accepted the levels yet, so the work does not move up");
  });
});
