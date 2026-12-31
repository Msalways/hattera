// P1-08: the routing half of `delegate`, without the harness. The end to end
// claims are in delegate.e2e.test.ts; these pin the rules each one rests on.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { EngineCapability, Level, RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import {
  briefText, checkSelection, checkTarget, createDelegations, fixTargetRefusal, holdsLeadWake, leadReport, nameless, parseDelegateRequest, parseSubmittedResult,
  RESULT_SUMMARY_LIMIT, routeSelection, unstructuredResult, type DelegateRequest,
} from "./delegate.ts";
import { candidateId, leadLabel, modelMentions } from "./lead-routing.ts";
import { HIGH_RISK_ALIAS_REASON } from "./risk.ts";
import { UNKNOWN_HEADROOM, type RelatedRun, type RouterWorld } from "./router.ts";
import { willBeJudged } from "./judged.ts";
import { createRunStore, type Run } from "./runs.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function stores(signedOut: string[] = []) {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-delegate-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const runs = createRunStore(hdb);
  return { runs, delegations: createDelegations(runs, (instanceId) => signedOut.includes(instanceId)) };
}

const entry = (instanceId: string, model: string, overrides: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId, model, variant: "", vendor: null, vendorSource: "engine", tier: "standard",
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, ...overrides,
});
const pool = (entries: FixtureEntry[]) => poolOf(entries);
const facts = () => ({ effortLevels: ["low", "high"], variants: ["fast"] });
const request = (overrides: Partial<DelegateRequest> = {}): DelegateRequest => ({
  toBotId: "worker", title: "Slice", brief: { goal: "Build it.", doneCheck: "tests pass" },
  selection: { instanceId: "engine-a", model: "model-1" }, ...overrides,
});

describe("delegate input (P1-08)", () => {
  it("needs a title and a brief with a goal and a done check", () => {
    expect(parseDelegateRequest({ title: "", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: false });
    expect(parseDelegateRequest({ title: "T", brief: { goal: "g" } })).toMatchObject({ ok: false, error: expect.stringContaining("done_check") });
    expect(parseDelegateRequest({ title: "T\nT", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: false });
    expect(parseDelegateRequest({ title: "T", brief: { goal: "g", doneCheck: "d", decisions: [{ open: "o", decided: "x" }] } })).toMatchObject({ ok: true, value: { brief: { decisions: [{ open: "o", decided: "x" }] } } });
    expect(parseDelegateRequest({ title: "T", brief: { goal: "g", doneCheck: "d", decisions: [{ open: "o" }] } })).toMatchObject({ ok: false, error: expect.stringContaining("each decision needs open") });
    expect(parseDelegateRequest({ title: "T", toBotId: "w", brief: { goal: "g", doneCheck: "d", files: ["a.ts"] }, selection: { instanceId: "i", model: "m" }, reason: "why" }))
      .toEqual({ ok: true, value: { title: "T", toBotId: "w", brief: { goal: "g", doneCheck: "d", files: ["a.ts"] }, selection: { instanceId: "i", model: "m" }, reason: "why" } });
    // P1-14: a candidate id, a tier and a high-risk mark. Slice 2: the old
    // highRisk: true is read as risk "high" with the alias's fixed reason.
    expect(parseDelegateRequest({ title: "T", role: "builder", brief: { goal: "g", doneCheck: "d" }, selection: { id: "k3f9a" }, highRisk: true }))
      .toEqual({ ok: true, value: { title: "T", role: "builder", brief: { goal: "g", doneCheck: "d" }, selection: { id: "k3f9a" }, risk: "high", riskReason: HIGH_RISK_ALIAS_REASON } });
    // How hard the work is, with one sentence on why. What is no level, and
    // the words of an older tool, are "nobody said", never a refusal.
    const bare = { title: "T", role: "builder", brief: { goal: "g", doneCheck: "d" } };
    expect(parseDelegateRequest({ ...bare, difficulty: "extra_hard", difficultyReason: " Others build on it. " })).toEqual({ ok: true, value: { ...bare, difficulty: "extra_hard", difficultyReason: "Others build on it." } });
    for (const old of [{ difficulty: "impossible", difficultyReason: "x" }, { complexity: "low", tier: "economy" }]) expect(parseDelegateRequest({ ...bare, ...old })).toEqual({ ok: true, value: bare });
  });

  it("takes risk with its reason, the old high_risk as risk high, and refuses a bad level or a missing reason (slice 2)", () => {
    const base = { title: "T", role: "builder", brief: { goal: "g", doneCheck: "d" } };
    expect(parseDelegateRequest({ ...base, risk: "high", riskReason: "changes how refunds are paid" }))
      .toEqual({ ok: true, value: { ...base, risk: "high", riskReason: "changes how refunds are paid" } });
    expect(parseDelegateRequest({ ...base, risk: "normal" })).toEqual({ ok: true, value: { ...base, risk: "normal" } });
    expect(parseDelegateRequest({ ...base, risk: "low" })).toMatchObject({ ok: false, error: expect.stringContaining('risk "low" needs a one-line risk_reason') });
    expect(parseDelegateRequest({ ...base, risk: "critical", riskReason: "r" })).toMatchObject({ ok: false, error: expect.stringContaining("risk is low, normal or high") });
    expect(parseDelegateRequest({ ...base, highRisk: true })).toEqual({ ok: true, value: { ...base, risk: "high", riskReason: HIGH_RISK_ALIAS_REASON } });
    expect(parseDelegateRequest({ ...base, highRisk: "yes" })).toMatchObject({ ok: false });
  });

  it("takes the brief's facts by id only, and one project id or name (knowledge K-12; resolved at delegate, run-project.ts)", () => {
    expect(parseDelegateRequest({ title: "T", role: "builder", project: "harbor", brief: { goal: "g", doneCheck: "d", facts: ["f:12", "f3", "f:12"] } }))
      .toEqual({ ok: true, value: { title: "T", role: "builder", project: "harbor", brief: { goal: "g", doneCheck: "d", facts: ["f:12", "f3"] } } });
    expect(parseDelegateRequest({ title: "T", brief: { goal: "g", doneCheck: "d", facts: ["The owner's accountant is Sam."] } }))
      .toEqual({ ok: false, error: "brief.facts names facts by id only, such as f:12 or f3" });
    // A registered project's name may hold spaces; delegate resolves it, and
    // refuses one the registry does not hold (personal:* included).
    expect(parseDelegateRequest({ title: "T", project: "My shop", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: true, value: { project: "My shop" } });
    expect(parseDelegateRequest({ title: "T", project: "two\nlines", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: false });
  });

  it("takes wake each, keeps all as the default, and refuses anything else", () => {
    const base = { title: "T", role: "builder", brief: { goal: "g", doneCheck: "d" } };
    expect(parseDelegateRequest({ ...base, wake: "each" })).toMatchObject({ ok: true, value: { wake: "each" } });
    expect(parseDelegateRequest({ ...base, wake: "all" })).toEqual(parseDelegateRequest(base));
    expect((parseDelegateRequest(base) as { value: DelegateRequest }).value.wake).toBeUndefined();
    expect(parseDelegateRequest({ ...base, wake: "sometimes" })).toMatchObject({ ok: false, error: expect.stringContaining("wake is all") });
  });

  it("names a bot, or a role for Hattera to pick a bot for (P1-15)", () => {
    expect(checkTarget(request())).toEqual({ ok: true, value: { botId: "worker" } });
    expect(checkTarget(request({ toBotId: undefined, role: "builder" }))).toEqual({ ok: true, value: { role: "builder" } });
    expect(checkTarget(request({ toBotId: undefined }))).toMatchObject({ ok: false });
  });
});

describe("selection against the pool (P1-08)", () => {
  const entries = [
    entry("engine-a", "model-1"), entry("engine-a", "model-gone", { available: false, unavailableReason: "engine engine-a no longer offers model-gone" }),
    entry("engine-a", "model-removed", { status: "removed_by_owner" }),
    ...["m2", "m3", "m4", "m5", "m6", "m7"].map((model) => entry("engine-b", model)),
  ];

  it("freezes an in-pool, available entry with its effort and variant", () => {
    expect(checkSelection({ instanceId: "engine-a", model: "model-1", variant: "fast" }, "high", pool(entries), facts))
      .toEqual({ ok: true, value: { instanceId: "engine-a", model: "model-1", variant: "fast", effort: "high" } });
  });

  it("refuses outside the pool, removed and unavailable entries, with at most five runnable alternatives, the same engine's first", () => {
    for (const model of ["no-such", "model-removed", "model-gone"]) {
      const checked = checkSelection({ instanceId: "engine-a", model }, undefined, pool(entries), facts);
      expect(checked.ok).toBe(false);
      const lines = (checked as { error: string }).error.split("\n").filter((line) => line.startsWith("- "));
      expect(lines).toHaveLength(5);
      expect(lines[0]).toBe(`- ${leadLabel({ instanceId: "engine-a", model: "model-1", variant: "" })}, normal, account A`);
      for (const gone of ["model-gone", "model-removed"]) expect(lines.join()).not.toContain(candidateId({ instanceId: "engine-a", model: gone, variant: "" }));
      // The lead reads it: no engine and no model by name.
      for (const name of ["engine-", "model-", "no-such"]) expect((checked as { error: string }).error).not.toContain(name);
    }
  });

  it("refuses a model that needs a key or sign-in its engine does not have (S1 routing)", () => {
    const checked = checkSelection({ instanceId: "engine-a", model: "keyed" }, undefined, pool([...entries, entry("engine-a", "keyed", { auth: { value: "missing", source: "observed" } })]), facts);
    expect(checked).toMatchObject({ ok: false, error: expect.stringContaining("needs a key or sign-in") });
    expect(checkSelection({ instanceId: "engine-a", model: "keyed" }, undefined, pool([...entries, entry("engine-a", "keyed", { auth: { value: "present", source: "probed" } })]), facts).ok).toBe(true);
  });

  it("refuses an effort or variant the engine lacks", () => {
    expect(checkSelection({ instanceId: "engine-a", model: "model-1" }, "max", pool(entries), facts)).toMatchObject({ ok: false });
    expect(checkSelection({ instanceId: "engine-a", model: "model-1", variant: "slow" }, undefined, pool(entries), facts)).toMatchObject({ ok: false });
  });
});

describe("routing a delegated run (P1-14)", () => {
  const entries = [
    entry("engine-a", "mid-a", { vendor: "vendor-a" }), entry("engine-b", "mid-b", { vendor: "vendor-b" }),
    entry("engine-c", "free-c", { vendor: "vendor-c", tier: "economy" }), entry("engine-a", "top-a", { vendor: "vendor-a", tier: "premium" }),
  ];
  const capability = (instanceId: string): EngineCapability => ({
    instanceId, driverKind: "d", vendors: null, needsLogin: "none", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
    toolScopeSupport: "native-and-mcp", approvalModes: null, perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
  });
  const world: RouterWorld = {
    pool: pool(entries), engines: ["engine-a", "engine-b", "engine-c"].map(capability),
    models: (key) => ({ price: key.instanceId === "engine-c" ? { basis: "free", source: "provider-listed" } : { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false }),
    quota: UNKNOWN_HEADROOM, now: 1,
  };
  const policy = (roleId: string, bots: string[] = []): RolePolicy => ({
    roleId, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [], required: {}, bots,
    botsSource: bots.length ? "owner" : "none", source: "seed", updatedAt: 1,
  });
  const roles = [policy("builder", ["worker"]), policy("mechanical"), policy("general")];
  const lead = { botId: "lead", selection: { instanceId: "engine-a", model: "top-a" } };
  const route = (overrides: Partial<DelegateRequest>) => routeSelection(request({ selection: undefined, ...overrides }), world, roles, lead, facts);

  it("no selection: the router's top candidate for the bot's one role, recorded as router_top", () => {
    const routed = route({});
    expect(routed).toMatchObject({ ok: true, value: { source: "router_top", roleId: "builder", selection: { instanceId: "engine-a", model: "mid-a" } } });
    expect(routed.ok && routed.value.decision?.chosenBy).toBe("router-top");
  });

  it("a named role routes even for a bot bound to none, at the level the lead says the work is", () => {
    const at = (difficulty: DelegateRequest["difficulty"], judged = false) => routeSelection({ ...request({ selection: undefined, toBotId: "other", role: "mechanical" }), difficulty, difficultyReason: "a rename", judged }, world, roles, lead, facts);
    expect(at("hard")).toMatchObject({ ok: true, value: { roleId: "mechanical", selection: { model: "top-a" }, decision: { level: "hard", profile: { level: "hard", levelReason: "a rename" } } } });
    expect(at("easy", true)).toMatchObject({ ok: true, value: { selection: { instanceId: "engine-c", model: "free-c" } } });
    // Nothing will judge it, so easy work starts at normal.
    expect(at("easy")).toMatchObject({ ok: true, value: { decision: { level: "normal" } } });
  });

  it("runs the lead still has going share the level's accounts with the next one", () => {
    const shared = routeSelection(request({ selection: undefined }), world, roles, { ...lead, alongside: ["engine-a"] }, facts);
    expect(shared).toMatchObject({ ok: true, value: { selection: { instanceId: "engine-b" }, decision: { constraints: { alongside: ["engine-a"] } } } });
  });

  it("a candidate id from route_preview picks that entry; one that is not the top needs a reason", () => {
    const id = candidateId({ instanceId: "engine-c", model: "free-c", variant: "" });
    const judged = (more: Partial<DelegateRequest>) => routeSelection({ ...request({ selection: { id }, ...more }), judged: true }, world, roles, lead, facts);
    const refused = judged({});
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining(`id ${id} is not the first candidate`) });
    expect(!refused.ok && refused.error).not.toContain("engine-");
    expect(judged({ reason: "a rename only" })).toMatchObject({ ok: true, value: { source: "lead", selection: { instanceId: "engine-c", model: "free-c" } } });
  });

  it("a bot that serves no role needs a role or an explicit selection; a selection is checked against the pool as before", () => {
    expect(route({ toBotId: "other" })).toMatchObject({ ok: false, error: "This teammate serves no routing role: give role, the one this slice serves (builder, mechanical, general), or pass a selection." });
    expect(route({ toBotId: "other", selection: { instanceId: "engine-b", model: "mid-b" } })).toMatchObject({ ok: true, value: { selection: { instanceId: "engine-b", model: "mid-b" }, source: "lead", roleId: null, decision: { roleId: "general", level: "normal", chosenBy: "lead-override" } } });
  });

  it("the levels and the risk hold for a named model with a role and without: never below normal when nothing judges it, nor below hard at high risk, nor above without a failed check", () => {
    const cheap = { instanceId: "engine-c", model: "free-c" };
    for (const who of [{ toBotId: "other" }, { toBotId: "worker" }]) {
      const named = (selection: DelegateRequest["selection"], more: Partial<DelegateRequest> & { judged?: boolean } = {}) =>
        routeSelection({ ...request({ selection, reason: "a small one", ...who }), ...more }, world, roles, lead, facts);
      expect(named(cheap)).toMatchObject({ ok: false, error: expect.stringContaining("nothing will judge this") });
      expect(named(cheap, { judged: true })).toMatchObject({ ok: true, value: { selection: cheap } });
      expect(named(cheap, { judged: true, risk: "high" })).toMatchObject({ ok: false, error: expect.stringContaining("high-risk work never runs there") });
      expect(named({ instanceId: "engine-a", model: "top-a" }, { risk: "high" })).toMatchObject({ ok: true, value: { selection: { model: "top-a" } } });
      const above = named({ instanceId: "engine-a", model: "top-a" });
      expect(above).toMatchObject({ ok: false, error: expect.stringContaining("above this work's level") });
      for (const name of ["engine-", "top-a", "vendor-"]) expect(!above.ok && above.error).not.toContain(name);
    }
  });

  it("a run outside any role is judged by the project's tests, which Hattera runs on what it writes, and by nothing else", () => {
    const spine = (kind: string) => ({ workspaces: { get: () => null }, projects: { list: () => [], get: () => ({ id: "shop", name: "Shop", components: [{ componentId: "web", commands: [{ kind, gate: true, lastTry: null }] }] }) } }) as unknown as Parameters<typeof willBeJudged>[0];
    const ask = { toBotId: "other", workspace: { project: "shop", purpose: "slice" } } as unknown as Parameters<typeof willBeJudged>[1];
    expect(willBeJudged(spine("test"), ask, roles, "lead", () => null)).toBe(true);
    expect(willBeJudged(spine("lint"), ask, roles, "lead", () => null)).toBe(false);
    expect(willBeJudged(spine("test"), { toBotId: "other" }, roles, "lead", () => null)).toBe(false);
  });

  it("a role's work is judged when a bot that did not do it can review it, on any model", () => {
    const spine = { workspaces: { get: () => null }, projects: { list: () => [], get: () => null } } as unknown as Parameters<typeof willBeJudged>[0];
    const judged = (reviewers: string[], more: Partial<Parameters<typeof willBeJudged>[1]> = {}, refused: string[] = []) => {
      const all = [{ ...policy("builder", ["worker", "second"]), assurance: { ...DOING_ASSURANCE, normal: { ...DOING_ASSURANCE.normal, review: "always" as const } } }, { ...policy("verifier", reviewers), writerClass: "reader" as const }];
      return willBeJudged(spine, { role: "builder", ...more }, all, "lead", (botId) => (refused.includes(botId) ? "hidden" : null));
    };
    expect(judged(["checker"])).toBe(true);
    // Whichever bot takes the work, the other can review it.
    expect(judged(["worker", "second"])).toBe(true);
    expect(judged(["worker"])).toBe(false);
    expect(judged(["worker"], { toBotId: "second" })).toBe(true);
    expect(judged(["worker"], { toBotId: "worker" })).toBe(false);
    expect(judged(["checker"], {}, ["checker"])).toBe(false);
    expect(judged([])).toBe(false);
  });

  it("a check the lead hands out is as hard as the work it is about, and goes to another model of that level first", () => {
    const verifier = { ...policy("verifier", ["checker"]), writerClass: "reader" as const };
    const related = (level: Level, model: string, instanceId: string): RelatedRun => ({ roleId: "builder", instanceId, model, vendor: null, made: { bots: ["worker"], models: [{ instanceId, model }], level, makers: [] } });
    const check = (made: RelatedRun, difficulty?: Level) => routeSelection({ ...request({ selection: undefined, toBotId: "checker", role: "verifier", ...(difficulty ? { difficulty, difficultyReason: "a look" } : {}) }), judged: true }, world, [...roles, verifier], lead, facts, undefined, made);
    expect(check(related("hard", "top-a", "engine-a"))).toMatchObject({ ok: true, value: { selection: { model: "top-a" }, decision: { level: "hard", why: expect.stringContaining("on another bot in a chat of its own") } } });
    // Called easy, it still is no lower than the work; called harder, it is that.
    expect(check(related("hard", "top-a", "engine-a"), "easy")).toMatchObject({ ok: true, value: { selection: { model: "top-a" } } });
    expect(check(related("normal", "mid-a", "engine-a"))).toMatchObject({ ok: true, value: { selection: { model: "mid-b" } } });
    expect(check(related("normal", "mid-a", "engine-a"), "hard")).toMatchObject({ ok: true, value: { selection: { model: "top-a" } } });
  });

  it("high-risk work starts at hard, for any role; low and normal risk change nothing", () => {
    for (const writerClass of ["reader", "writer"] as const) {
      const at = (risk?: DelegateRequest["risk"]) =>
        routeSelection(request({ selection: undefined, toBotId: "other", role: "builder", ...(risk ? { risk } : {}) }), world, [{ ...policy("builder"), writerClass }], lead, facts);
      expect(at("high")).toMatchObject({ ok: true, value: { selection: { model: "top-a" }, decision: { profile: { highRisk: true }, level: "hard" } } });
      for (const risk of [undefined, "normal", "low"] as const) expect(at(risk)).toMatchObject({ ok: true, value: { decision: { level: "normal" } } });
    }
  });

  it("related_run: a verifier routes away from the builder run's vendor, and the decision keeps the related run", () => {
    const verifier = policy("verifier");
    verifier.diversity = [{ differentFrom: "builder", level: "vendor", required: false }];
    const related = { roleId: "builder", instanceId: "engine-a", model: "mid-a", vendor: "vendor-a" };
    const plain = routeSelection(request({ selection: undefined, toBotId: "other", role: "verifier" }), world, [...roles, verifier], lead, facts);
    expect(plain).toMatchObject({ ok: true, value: { selection: { instanceId: "engine-a" } } });
    const diverse = routeSelection(request({ selection: undefined, toBotId: "other", role: "verifier", relatedRun: "run-b" }), world, [...roles, verifier], lead, facts, undefined, related);
    expect(diverse).toMatchObject({ ok: true, value: { selection: { instanceId: "engine-b", model: "mid-b" } } });
    expect(diverse.ok && diverse.value.decision?.constraints.related).toEqual([related]);
    expect(parseDelegateRequest({ title: "T", role: "verifier", brief: { goal: "g", doneCheck: "d" }, relatedRun: "run-b" })).toMatchObject({ ok: true, value: { relatedRun: "run-b" } });
  });

  it("refuses an effort the chosen engine does not take", () => {
    expect(route({ effort: "max" })).toMatchObject({ ok: false, error: expect.stringContaining("does not take effort max") });
  });

  it("a writer role's run never lands on an engine without per-call enforcement; the run's approval mode reaches the router (P2-23)", () => {
    const enforcing = { ...world, engines: [
      { ...capability("engine-a"), approvalModes: ["ask", "auto"] as EngineCapability["approvalModes"] },
      { ...capability("engine-b"), perCallEnforcement: false, approvalModes: ["ask", "auto"] as EngineCapability["approvalModes"] },
      { ...capability("engine-c"), perCallEnforcement: null, approvalModes: ["ask"] as EngineCapability["approvalModes"] },
    ] };
    const builder = { ...policy("builder", ["worker"]), writerClass: "writer" as const };
    const verifier = { ...policy("verifier"), writerClass: "reader" as const };
    const writer = routeSelection({ ...request({ selection: undefined }), judged: true }, enforcing, [builder, verifier], lead, facts, undefined, undefined, "auto");
    expect(writer).toMatchObject({ ok: true, value: { roleId: "builder", selection: { instanceId: "engine-a", model: "mid-a" } } });
    expect(writer.ok && writer.value.decision?.constraints.approvalMode).toBe("auto");
    expect(writer.ok && writer.value.decision?.excluded.map((excluded) => [excluded.key.instanceId, excluded.code]).sort())
      .toEqual([["engine-b", "no-enforcement"], ["engine-c", "no-enforcement"]]);
    // The lead cannot name an excluded entry for a writer either.
    const picked = routeSelection(request({ selection: { instanceId: "engine-b", model: "mid-b" }, reason: "cheaper" }), enforcing, [builder, verifier], lead, facts, undefined, undefined, "auto");
    expect(picked).toMatchObject({ ok: false, error: expect.stringContaining("is excluded (no-enforcement)") });
    // A reader may run anywhere its approval mode exists.
    const reader = routeSelection({ ...request({ selection: undefined, toBotId: "other", role: "verifier" }), judged: true }, enforcing, [builder, verifier], lead, facts, undefined, undefined, "auto");
    expect(reader).toMatchObject({ ok: true, value: { roleId: "verifier", selection: { instanceId: "engine-a" } } });
    expect(reader.ok && reader.value.decision?.excluded.map((excluded) => [excluded.key.instanceId, excluded.code])).toEqual([["engine-c", "approval-incompatible"]]);
  });
});

describe("results (P1-08)", () => {
  it("cuts a summary to 1,500 characters, submitted or unstructured", () => {
    const long = "x".repeat(RESULT_SUMMARY_LIMIT + 10);
    expect(parseSubmittedResult({ status: "done", summary: long })).toMatchObject({ ok: true, value: { summary: "x".repeat(RESULT_SUMMARY_LIMIT), truncated: true } });
    expect(unstructuredResult(long)).toMatchObject({ status: "unstructured", summary: "x".repeat(RESULT_SUMMARY_LIMIT), truncated: true });
    expect(parseSubmittedResult({ status: "maybe", summary: "s" })).toMatchObject({ ok: false });
  });

  it("tells the worker to submit only when its engine can mount the tool", () => {
    expect(briefText(request(), "RUN", true)).toContain("call submit_result");
    expect(briefText(request(), "RUN", false)).not.toContain("submit_result");
    // A worker never settles an open point in silence; a checker settles none.
    expect(briefText(request(), "RUN", true)).toContain("do not choose silently: name it in open_questions with the reading you took");
    expect(briefText(request(), "RUN", false)).toContain("do not choose silently: name it in your summary");
    expect(briefText({ ...request(), chain: { step: "review", text: "judge it" } }, "RUN", true)).not.toContain("do not choose silently");
    for (const canSubmit of [true, false]) expect(briefText(request(), "RUN", canSubmit)).toContain("A script fed to an interpreter or a shell");
    // K-12: the run's knowledge section sits after the brief, before how to report.
    const withKnowledge = briefText(request(), "RUN", true, "Knowledge for this run (...):\n[f:1] fact");
    expect(withKnowledge.indexOf("Knowledge for this run")).toBeGreaterThan(withKnowledge.indexOf("Done when: tests pass"));
    expect(withKnowledge.indexOf("Knowledge for this run")).toBeLessThan(withKnowledge.indexOf("call submit_result"));
    expect(briefText(request(), "RUN", true, "")).toBe(briefText(request(), "RUN", true));
  });

  it("tells a worker in a writer workspace to commit before submit_result; a review checkout or no workspace is not told (C8)", () => {
    const slice = briefText({ ...request(), workspace: { project: "p", purpose: "slice", sliceKey: "k" } }, "RUN", true);
    expect(slice).toMatch(/commit every change there before you call submit_result[\s\S]*Never commit to or switch to the default branch/);
    expect(slice.indexOf("commit every change")).toBeLessThan(slice.indexOf("call submit_result once"));
    expect(briefText({ ...request(), workspace: { workspaceId: "01W" } }, "RUN", false)).toContain("commit every change there before you finish");
    expect(briefText({ ...request(), workspace: { project: "p", purpose: "review" } }, "RUN", true)).not.toContain("commit every change");
    expect(briefText(request(), "RUN", true)).not.toContain("commit every change");
  });
});

describe("a delegated run's lifecycle (P1-08)", () => {
  const requested = { instanceId: "engine-a", model: "model-1" };

  it("an engine's failure reaches the lead without its display name, its program's name, its maker, the account or the model", () => {
    const run = { requested: { instanceId: "acct-1", model: "big-2" }, actualModel: "big-2-0101", modelIdentity: { known: true, maker: "makerco", id: "big-2-0101", name: "Big 2", base: null, released: null, source: "engine-reported" } } as unknown as Run;
    const id = leadLabel({ instanceId: "acct-1", model: "big-2", variant: "" });
    expect(nameless(run, "My Work Engine: MakerCo refused Big 2 (big-2-0101) on acct-1. Engine Code (v2.0) went quiet; a workbench is not My Work.", ["My Work Engine", "Engine Code (v2.0)", "engineCode"]))
      .toBe(`${id}: ${id} refused ${id} (${id}) on ${id}. ${id} went quiet; a workbench is not My Work.`);
    const { runs } = stores();
    const delegations = createDelegations(runs, () => false, Date.now, { headroom: () => ({ status: "ok" }), decisions: { get: () => null, record: () => { throw new Error("no decision"); } }, modelChanges: { append: () => [] }, markUnavailable: () => {}, resumeAt: () => {},
      engineNames: () => ["Studio Engine"] } as never);
    delegations.open({ botId: "worker", audience: ["owner"], threadId: "t-named", requested: { instanceId: "acct-1", model: "big-2" } });
    delegations.starting("t-named");
    expect(delegations.settle("t-named", { ok: false, reply: "", failure: "Studio Engine stopped answering" })?.failure).toMatch(/failure: id [0-9a-z]{5} stopped answering/);
  });

  it("a hand-off's result as the lead's model gets it names no model; beside it, for the screen, each id says its model and account, of two providers", () => {
    const { runs, delegations } = stores();
    for (const [index, [asked, ran]] of ([[{ instanceId: "engine-a", model: "short" }, "vendor-a-exact-5"], [{ instanceId: "engine-b", model: "model-2" }, null]] as const).entries()) {
      const threadId = `t-${index}`;
      const run = delegations.open({ botId: "worker", audience: ["owner"], threadId, requested: asked });
      delegations.starting(threadId);
      if (ran) runs.recordActual(run.id, { actualModel: ran, actualSource: "engine_reported" });
      delegations.submit(threadId, "worker", { status: "done", summary: "built", artifacts: [], openQuestions: [], proposedSplit: [] });
      const text = delegations.settle(threadId, { ok: true, reply: "", failure: "" })!.reply;
      const id = candidateId({ ...asked, variant: "" });
      expect(text).toContain(`model: id ${id}`);
      for (const name of [asked.instanceId, asked.model, "vendor-a-exact-5"]) expect(text).not.toContain(name);
      expect(modelMentions(text, [runs.get(run.id)!], () => [])).toEqual([{ id, instanceId: asked.instanceId, model: ran ?? asked.model }]);
    }
    expect(modelMentions("nothing is named here", [], () => { throw new Error("the pool was read"); })).toEqual([]);
  });

  it("queued at delegate, running at dispatch, succeeded with the submitted result and figures", () => {
    const { runs, delegations } = stores();
    const run = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested, reason: "small slice" });
    expect(run).toMatchObject({ status: "queued", kind: "delegation", selectionSource: "lead", threadId: "t1", sessionKey: "t1" });
    expect(runs.transitions(run.id)[0]).toMatchObject({ toStatus: "queued", reason: "small slice" });
    expect(delegations.submit("t1", "worker", unstructuredResult("early"))).toMatchObject({ ok: false });
    expect(delegations.starting("t1")).toMatchObject({ status: "running" });
    delegations.noteTokens("t1", "worker", 100, 20);
    expect(delegations.submit("t1", "worker", { status: "done", summary: "built", artifacts: ["a.ts"], openQuestions: [], proposedSplit: [] })).toMatchObject({ ok: true });
    const settled = delegations.settle("t1", { ok: true, reply: "raw reply", failure: "" });
    expect(settled?.reply).toContain(`[run id: ${run.id}]`);
    expect(settled?.reply).toContain(`model: ${leadLabel({ instanceId: "engine-a", model: "model-1", variant: "" })} · its engine did not say which model ran`);
    for (const name of ["engine-a", "model-1"]) expect(settled?.reply).not.toContain(name);
    expect(settled?.reply).toContain("tokens: 100 in, 20 out");
    expect(runs.get(run.id)).toMatchObject({ status: "succeeded", result: { status: "done", summary: "built" } });
    // Settled once; a thread with no delegated run is not this module's.
    expect(delegations.settle("t1", { ok: true, reply: "again", failure: "" })).toBeNull();
    expect(delegations.settle("other", { ok: true, reply: "x", failure: "" })).toBeNull();
    expect(delegations.owning("t1")?.id).toBe(run.id);
  });

  it("fails with class auth when its engine is signed out, whatever the words", () => {
    const { runs, delegations } = stores(["engine-a"]);
    const run = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested });
    delegations.starting("t1");
    const settled = delegations.settle("t1", { ok: false, reply: "", failure: "Delegated turn did not finish" });
    expect(settled).toMatchObject({ ok: false });
    expect(settled?.failure.split("\n")[0]).toContain("failed (auth)");
    expect(runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "auth" });
  });

  it("a worker that reports failed fails its run; a handoff that never ran cancels it", () => {
    const { runs, delegations } = stores();
    const failing = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested });
    delegations.starting("t1");
    delegations.submit("t1", "worker", { status: "failed", summary: "could not", artifacts: [], openQuestions: [], proposedSplit: [] });
    delegations.settle("t1", { ok: true, reply: "", failure: "" });
    expect(runs.get(failing.id)).toMatchObject({ status: "failed", failureClass: "worker_reported" });

    const dropped = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t2", requested });
    delegations.bindHandoff(dropped.id, "handoff-1");
    expect(delegations.handoffEnded("handoff-1", "dropped", "the delegating turn did not finish")).toMatchObject({ status: "cancelled" });
    expect(delegations.handoffEnded("handoff-1", "dropped", undefined)).toBeNull();
  });

  it("stores the run's task risk, opened now or to wait in line", () => {
    const { runs, delegations } = stores();
    const risk = { level: "high" as const, source: "lead" as const, reason: "moves money", raisedAt: null, area: null };
    const now = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested, risk });
    const later = delegations.openWaiting({ roleId: "builder", audience: ["owner"], requested, requester: { botId: "lead", threadId: "lead-thread" }, risk });
    expect(runs.get(now.id)?.risk).toMatchObject(risk);
    expect(runs.get(later.id)?.risk).toMatchObject(risk);
    // Without one, a run is normal by default.
    expect(runs.get(delegations.open({ botId: "worker", audience: ["owner"], threadId: "t2", requested }).id)?.risk).toMatchObject({ level: "normal", source: "default" });
  });

  it("keeps wake each with the run's end, so the requester's wake carries it", () => {
    const { delegations } = stores();
    const done = { status: "done" as const, summary: "built", artifacts: [], openQuestions: [], proposedSplit: [] };
    const base = { title: "T", brief: { goal: "g", doneCheck: "d" } };
    delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested, request: { ...base, wake: "each" } });
    delegations.open({ botId: "worker", audience: ["owner"], threadId: "t2", requested, request: base });
    for (const thread of ["t1", "t2"]) {
      delegations.starting(thread);
      delegations.submit(thread, "worker", done);
    }
    expect(delegations.settle("t1", { ok: true, reply: "", failure: "" })).toMatchObject({ ok: true, wakeEach: true });
    expect(delegations.settle("t2", { ok: true, reply: "", failure: "" })?.wakeEach).toBeUndefined();
  });

  it("writes a short lead report", () => {
    const { delegations } = stores();
    const run = delegations.open({ botId: "worker", audience: ["owner"], threadId: "t1", requested });
    const report = leadReport(run, { result: unstructuredResult("y".repeat(5000)) }, { tokens: null, durationMs: null });
    expect(report.length).toBeLessThan(2000);
    expect(report).toContain("status: unstructured");
  });
});

describe("holding the lead's wake while its other runs go on", () => {
  const done = { status: "done", summary: "built", artifacts: [], openQuestions: [], proposedSplit: [] };
  const succeeded = (result: unknown = done) => ({ status: "succeeded" as const, result });
  const running = [{ status: "running" as const }];

  it("holds a done result with no questions while another run is queued or running", () => {
    expect(holdsLeadWake(succeeded(), "all", running)).toBe(true);
    expect(holdsLeadWake(succeeded(), "all", [{ status: "queued" }])).toBe(true);
  });

  it("wakes for the last run, and for one whose others only wait or were paused by the owner", () => {
    expect(holdsLeadWake(succeeded(), "all", [])).toBe(false);
    expect(holdsLeadWake(succeeded(), "all", [{ status: "waiting" }, { status: "paused_by_human" }, { status: "suspended" }])).toBe(false);
  });

  it("wakes at once for a failure, a result that is not done, open questions, or wake each", () => {
    for (const status of ["failed", "cancelled", "interrupted"] as const) expect(holdsLeadWake({ status, result: done }, "all", running)).toBe(false);
    for (const status of ["partial", "blocked", "too_big", "failed", "unstructured"]) expect(holdsLeadWake(succeeded({ ...done, status }), "all", running)).toBe(false);
    expect(holdsLeadWake(succeeded({ ...done, openQuestions: ["Should A log?"] }), "all", running)).toBe(false);
    expect(holdsLeadWake(succeeded(null), "all", running)).toBe(false);
    expect(holdsLeadWake(succeeded(), "each", running)).toBe(false);
  });
});

describe("a fix of a delivered run's defect (0084)", () => {
  const base = { title: "Fix it", brief: { goal: "g", doneCheck: "d" } };

  it("takes fixes_related with related_run, and refuses it without one", () => {
    expect(parseDelegateRequest({ ...base, relatedRun: "run-1", fixesRelated: true })).toMatchObject({ ok: true, value: { relatedRun: "run-1", fixesRelated: true } });
    expect(parseDelegateRequest({ ...base, fixesRelated: true })).toMatchObject({ ok: false, error: expect.stringContaining("name that run in related_run") });
    expect(parseDelegateRequest({ ...base, relatedRun: "run-1", fixesRelated: "yes" })).toMatchObject({ ok: false, error: "fixes_related is true or false" });
    const plain = parseDelegateRequest({ ...base, relatedRun: "run-1", fixesRelated: false });
    expect(plain.ok && plain.value.fixesRelated).toBeFalsy();
  });

  it("names only a delegated run that delivered work", () => {
    const delivered = { kind: "delegation" as const, status: "succeeded" as const, result: { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] } };
    expect(fixTargetRefusal("run-1", delivered)).toBeNull();
    expect(fixTargetRefusal("run-1", null)).toContain("There is no delegated run run-1");
    expect(fixTargetRefusal("run-1", { ...delivered, kind: "room_turn" })).toContain("There is no delegated run run-1");
    expect(fixTargetRefusal("run-1", { ...delivered, status: "failed" })).toContain("delivered no work (failed)");
    expect(fixTargetRefusal("run-1", { ...delivered, result: { ...delivered.result, status: "blocked" } })).toContain("delivered no work");
  });

  it("keeps the fixed run on the run delegate opens, waiting or not", () => {
    const { runs, delegations } = stores();
    const request: DelegateRequest = { ...base, relatedRun: "run-delivered", fixesRelated: true };
    const open = delegations.open({ botId: "b", threadId: "t-fix", requested: { instanceId: "i", model: "m" }, audience: ["owner"], request });
    const waiting = delegations.openWaiting({ requested: { instanceId: "i", model: "m" }, requester: { botId: "lead", threadId: "t" }, request });
    const unmarked = delegations.open({ botId: "b", threadId: "t-plain", requested: { instanceId: "i", model: "m" }, audience: ["owner"], request: { ...base, relatedRun: "run-delivered" } });
    expect([open, waiting, unmarked].map((run) => runs.get(run.id)!.fixesRunId)).toEqual(["run-delivered", "run-delivered", null]);
  });
});
