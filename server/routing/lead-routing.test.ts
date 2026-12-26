// P1-14: the lead-facing catalog. What the lead reads from route_preview, how
// a candidate id it passes back resolves, which role an ask routes by, and
// how a routed delegate records its source. Pure, over plain records with
// neutral names; the end-to-end acceptance is in delegate.e2e.test.ts.
import { describe, expect, it } from "vitest";

import type { EngineCapability, ModelIdentity, ModelPrice, PoolKey, RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { candidateId, leadLabel, parsePreviewAsk, policyFor, previewRoute, previewText, refusalText, relatedRunOf, requesterVendorOf, resolvePick, roleNeeded, selectionSourceOf, verifiedKeys } from "./lead-routing.ts";
import { candidates, decide, UNKNOWN_HEADROOM, type ModelFacts, type RouterWorld } from "./router.ts";
import { notKnown } from "./model-identity.ts";
import type { Run } from "./runs.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const TIERS = ["economy", "standard", "premium"];

function entry(instanceId: string, model: string, vendor: string | null, tier: string, overrides: Partial<FixtureEntry> = {}): FixtureEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null, ...overrides,
  };
}

function capability(instanceId: string, overrides: Partial<EngineCapability> = {}): EngineCapability {
  return {
    instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
    effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
    contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {}, ...overrides,
  };
}

function role(roleId: string, overrides: Partial<RolePolicy> = {}): RolePolicy {
  return {
    roleId, defaultTier: "standard", writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: TIERS, highRiskTiers: [], diversity: [], required: {}, bots: [], botsSource: "none",
    source: "seed", updatedAt: 1, ...overrides,
  };
}

const keyText = (key: PoolKey) => `${key.instanceId}/${key.model}`;

type Past = NonNullable<ReturnType<NonNullable<RouterWorld["outcomes"]>>>;
const past = (counts: Partial<Past>): Past => ({ passed: 0, failed: 0, blocked: 0, notChecked: 0, selfReviewed: 0, workerFailed: 0, passedByReviewOnly: 0, modelNotReported: 0, ...counts });

interface WorldOptions {
  prices?: Record<string, ModelPrice>;
  context?: Record<string, number>;
  engines?: EngineCapability[];
  facts?: Record<string, Partial<ModelFacts>>;
  outcomes?: Record<string, Past>;
  cap?: number;
}

function world(entries: FixtureEntry[], options: WorldOptions = {}): RouterWorld {
  return {
    pool: poolOf(entries, { version: 3, ...(options.cap ? { leadListCap: options.cap } : {}) }),
    engines: options.engines ?? [...new Set(entries.map((candidate) => candidate.instanceId))].map((instanceId) => capability(instanceId)),
    models: (key) => ({ price: options.prices?.[keyText(key)] ?? { basis: "subscription", source: "provider-listed" }, contextWindow: options.context?.[keyText(key)] ?? null, verified: false, ...options.facts?.[keyText(key)] }),
    outcomes: (key, roleId) => options.outcomes?.[`${roleId}:${keyText(key)}`] ?? null,
    quota: UNKNOWN_HEADROOM,
    now: 1_800_000_000_000,
  };
}

// No bot uses the no-login engine; it is in the pool all the same.
const fixture = () => world([
  entry("work-account", "house-mid", "vendor-a", "standard"),
  entry("api-key", "metered-mid", "vendor-b", "standard"),
  entry("no-login", "free-small", "vendor-c", "economy"),
  entry("no-login", "free-large", "vendor-c", "economy"),
  entry("work-account", "house-top", "vendor-a", "premium"),
  entry("signed-out", "gone-mid", "vendor-d", "standard", { available: false, unavailableReason: "sign in again" }),
], {
  prices: { "no-login/free-small": { basis: "free", source: "provider-listed" }, "no-login/free-large": { basis: "free", source: "provider-listed" }, "api-key/metered-mid": { basis: "metered", usdPerMTok: { input: 3, output: 15 }, source: "provider-listed" } },
  context: { "work-account/house-mid": 200_000, "no-login/free-small": 128_000 },
  engines: [capability("work-account"), capability("api-key", { images: false }), capability("no-login", { images: null }), capability("signed-out", { state: "signed-out", reason: "sign in again" })],
});

describe("candidate ids (P1-14)", () => {
  it("are short, stable for a key, and differ between keys", () => {
    const key = { instanceId: "work-account", model: "house-mid", variant: "" };
    expect(candidateId(key)).toMatch(/^[0-9a-z]{5}$/);
    expect(candidateId({ ...key })).toBe(candidateId(key));
    expect(candidateId({ ...key, variant: "fast" })).not.toBe(candidateId(key));
    expect(candidateId({ ...key, model: "house-top" })).not.toBe(candidateId(key));
  });

  it("resolve back to their pool key; an unknown id or an incomplete selection is refused", () => {
    const pool = fixture().pool;
    const free = pool.entries.find((candidate) => candidate.model === "free-large")!;
    expect(resolvePick(pool, { id: candidateId(free) })).toEqual({ ok: true, value: { instanceId: "no-login", model: "free-large", variant: "" } });
    expect(resolvePick(pool, { id: ` ${candidateId(free).toUpperCase()} ` })).toEqual({ ok: true, value: { instanceId: "no-login", model: "free-large", variant: "" } });
    expect(resolvePick(pool, { instanceId: "api-key", model: "metered-mid" })).toEqual({ ok: true, value: { instanceId: "api-key", model: "metered-mid", variant: "" } });
    const unknown = resolvePick(pool, { id: "zzzzz" });
    expect(unknown).toMatchObject({ ok: false });
    expect(!unknown.ok && unknown.error).toContain("route_preview");
    expect(resolvePick(pool, { model: "free-large" })).toMatchObject({ ok: false });
  });
});

describe("which role an ask routes by (P1-14)", () => {
  const roles = [role("builder", { bots: ["worker-1", "both"] }), role("verifier", { bots: ["both"] }), role("mechanical")];

  it("a named role, whoever the bot", () => {
    expect(policyFor({ role: "mechanical", botId: "worker-1" }, roles)).toMatchObject({ ok: true, value: { roleId: "mechanical" } });
  });

  it("refuses a role that does not exist, naming the roles there are", () => {
    expect(policyFor({ role: "astronaut" }, roles)).toEqual({ ok: false, error: "There is no role astronaut; the roles are builder, verifier, mechanical." });
  });

  it("a bot's one bound role; none when it serves no role or several", () => {
    expect(policyFor({ botId: "worker-1" }, roles)).toMatchObject({ ok: true, value: { roleId: "builder" } });
    expect(policyFor({ botId: "nobody" }, roles)).toEqual({ ok: true, value: null });
    expect(policyFor({ botId: "both" }, roles)).toEqual({ ok: true, value: null });
  });

  it("when no role is settled, says which: the teammate's own roles when it serves several, else every role", () => {
    expect(roleNeeded({ botId: "both" }, roles)).toBe("This teammate serves several routing roles (builder, verifier): give role, the one this slice serves.");
    expect(roleNeeded({ botId: "nobody" }, roles, "or pass a selection")).toBe("This teammate serves no routing role: give role, the one this slice serves (builder, verifier, mechanical), or pass a selection.");
    expect(roleNeeded({}, roles)).toBe("Give role, the one this slice serves (builder, verifier, mechanical).");
  });
});

describe("route_preview text (P1-14)", () => {
  it("lists candidates by tier with id, cost, context, images, tools, reasoning, headroom and account, never a model, engine or vendor name", () => {
    const view = fixture();
    const list = candidates(view, role("builder"));
    const text = previewText(view, role("builder"), {}, list, "vendor-a");
    const ids = list.candidates.map((candidate) => candidateId(candidate.key));
    expect(text.split("\n")).toEqual([
      "Role builder, default tier standard. Candidates, best first: rank id cost context images tools reasoning headroom account [notes].",
      "standard:",
      `1 ${ids[0]} sub 200k img tools? think? quota? D yours`,
      `2 ${ids[1]} $3/$15 ctx? no-img tools? think? quota? A`,
      "economy:",
      `3 ${ids[2]} free ctx? img? tools? think? quota? B`,
      `4 ${ids[3]} free 128k img? tools? think? quota? B`,
      // Decision D1 (assurance routing, slice 1): the premium entry is above
      // the builder's default tier and nothing opened it, so it is no
      // candidate at all.
      "Excluded: 1 not-ready.",
      "delegate with no selection takes rank 1. To take another, pass selection {\"id\"} and a reason. A tier above the default needs a failed run's redo (previous_run), not a reason.",
    ]);
    for (const name of ["work-account", "house-mid", "vendor-a", "no-login", "free-small", "api-key"]) expect(text).not.toContain(name);
  });

  it("says so when nothing can serve the role", () => {
    const view = world([entry("signed-out", "gone-mid", "vendor-d", "standard", { available: false, unavailableReason: "sign in again" })], {
      engines: [capability("signed-out", { state: "signed-out", reason: "sign in again" })],
    });
    expect(previewText(view, role("builder"), {}, candidates(view, role("builder")), null))
      .toBe("Role builder, default tier standard. No pool entry can serve it now.\nExcluded: 1 not-ready.");
  });

  it("shows the top 12 by rank, says how many it left out, and stays under 2,000 characters for 30 pool entries (tool contract)", () => {
    const entries = Array.from({ length: 30 }, (_, index) => entry(`account-${index % 7}`, `model-number-${index}`, `vendor-${index % 4}`, TIERS[index % 3]!));
    const view = world(entries, { context: Object.fromEntries(entries.map((candidate) => [keyText(candidate), 1_000_000])) });
    const list = candidates(view, role("builder"));
    // Decision D1: the ten premium entries sit above the builder's default
    // tier, which nothing opened; the other twenty are candidates.
    expect(list.candidates).toHaveLength(20);
    const text = previewText(view, role("builder"), { highRisk: true }, list, "vendor-0");
    const lines = text.split("\n");
    expect(lines.filter((line) => /^\d+ [0-9a-z]{5} /.test(line)).map((line) => Number(line.split(" ")[0]))).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(lines).toContain("8 more candidates rank below these; the list shows the top 12.");
    expect(text.length).toBeLessThan(2_000);
  });

  it("takes the owner's cap, and lists every candidate when there are no more than the cap", () => {
    const entries = Array.from({ length: 5 }, (_, index) => entry("account", `m-${index}`, "vendor-a", "standard"));
    const capped = world(entries, { cap: 3 });
    const text = previewText(capped, role("builder"), {}, candidates(capped, role("builder")), null);
    expect(text.split("\n").filter((line) => /^\d+ [0-9a-z]{5} /.test(line))).toHaveLength(3);
    expect(text).toContain("2 more candidates rank below these; the list shows the top 3.");
    const open = world(entries);
    expect(previewText(open, role("builder"), {}, candidates(open, role("builder")), null)).not.toContain("more candidates");
  });

  it("shows each model's own facts without its name: tools, reasoning, its images, free, verified, and this role's past outcomes", () => {
    const view = world([entry("acct", "known", "vendor-a", "standard"), entry("acct", "plain", "vendor-a", "standard")], {
      prices: { "acct/known": { basis: "free", source: "provider-listed" } },
      context: { "acct/known": 1_000_000 },
      facts: { "acct/known": { tools: true, reasoning: true, images: false, verified: true }, "acct/plain": { tools: null, reasoning: false, images: true } },
      outcomes: { "builder:acct/known": past({ passed: 3, failed: 1, notChecked: 5 }), "verifier:acct/plain": past({ passed: 9 }) },
    });
    const list = candidates(view, role("builder"));
    const [known, plain] = ["known", "plain"].map((model) => candidateId({ instanceId: "acct", model, variant: "" }));
    const lines = previewText(view, role("builder"), {}, list, null).split("\n");
    expect(lines).toContain(`1 ${known} free 1m no-img tools think quota? A verified past:3p/1f/0b/5u`);
    expect(lines).toContain(`2 ${plain} sub ctx? img tools? no-think quota? A`);
    expect(lines.join("\n")).not.toMatch(/known|plain|vendor-a|acct\b/);
    expect(lines.filter((line) => line.startsWith("past: "))).toHaveLength(1);
    expect(lines.find((line) => line.startsWith("past: "))).toContain("u unchecked: finished otherwise, never a pass");
  });

  it("names a worker that gave up and work whose model was not reported, and keeps the whole list under the tool contract's 2,000 characters", () => {
    const entries = Array.from({ length: 30 }, (_, index) => entry(`account-${index % 7}`, `model-number-${index}`, `vendor-${index % 4}`, TIERS[index % 3]!));
    const view = world(entries, { context: Object.fromEntries(entries.map((candidate) => [keyText(candidate), 1_000_000])),
      outcomes: Object.fromEntries(entries.map((candidate) => [`builder:${keyText(candidate)}`, past({ passed: 12, failed: 3, blocked: 1, notChecked: 24, selfReviewed: 11, workerFailed: 2, passedByReviewOnly: 4, modelNotReported: 9 })])) });
    const text = previewText(view, role("builder"), {}, candidates(view, role("builder")), null);
    expect(text).toContain("past:12p(4r)/3f/1b/24u(11s)/2g/9m?");
    expect(text.length).toBeLessThan(2_000);
  });

  it("says the brief's complexity in the head line (S1)", () => {
    const view = fixture();
    expect(previewText(view, role("builder"), { complexity: "low" }, candidates(view, role("builder"), { complexity: "low" }), null).split("\n")[0])
      .toBe("Role builder, default tier standard (low complexity). Candidates, best first: rank id cost context images tools reasoning headroom account [notes].");
  });
});

describe("routed decisions for the lead (P1-14)", () => {
  it("no selection takes the router's top candidate and records router_top; a pick that needs a reason is refused with compact alternatives", () => {
    const view = fixture();
    const top = decide(view, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: "vendor-b" });
    expect(top.ok && selectionSourceOf(top.decision)).toBe("router_top");
    const economy = view.pool.entries.find((candidate) => candidate.model === "free-small")!;
    const refused = decide(view, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: "vendor-a", pick: economy, brandFree: leadLabel });
    if (refused.ok) throw new Error("expected a refusal");
    const text = refusalText(view, refused, "vendor-a");
    expect(text.split("\n")).toEqual([
      `A pick other than the top candidate needs a reason: id ${candidateId(economy)} is not the top candidate (id ${candidateId(top.ok ? top.decision.chosen : economy)}).`,
      "Candidates: rank id tier cost context images tools reasoning headroom account [notes].",
      expect.stringMatching(/^1 [0-9a-z]{5} standard sub 200k img tools\? think\? quota\? D yours$/),
      expect.stringMatching(/^2 [0-9a-z]{5} standard \$3\/\$15 ctx\? no-img tools\? think\? quota\? A$/),
      expect.stringMatching(/^3 [0-9a-z]{5} economy /),
      expect.stringMatching(/^4 [0-9a-z]{5} economy /),
    ]);
    const overridden = decide(view, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: "vendor-b", pick: economy, reason: "a rename across two files" });
    expect(overridden.ok && selectionSourceOf(overridden.decision)).toBe("lead");
    // Decision D1: a pick above the default tier is refused, whatever the
    // reason, until a failed run of the same work opens it.
    const premium = view.pool.entries.find((candidate) => candidate.tier === "premium")!;
    const above = decide(view, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: "vendor-b", pick: premium, reason: "schema migration", brandFree: leadLabel });
    expect(above).toMatchObject({ ok: false, code: "evidence-required" });
    expect(!above.ok && above.error).toContain("Work above the default tier needs evidence");
  });

  it("a refusal for the lead names entries by id and no vendor, engine or model", () => {
    const view = fixture();
    const own = view.pool.entries.find((candidate) => candidate.model === "house-mid")!;
    // The lead (vendor-a) picks its own entry below a cheaper one of vendor-c.
    const economy = world([entry("no-login", "free-small", "vendor-c", "standard"), entry("work-account", "house-mid", "vendor-a", "standard")], {
      prices: { "no-login/free-small": { basis: "free", source: "provider-listed" } },
    });
    const refused = decide(economy, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: "vendor-a", pick: own, brandFree: leadLabel });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.error).toContain("it is your own vendor, while id ");
    for (const name of ["work-account", "house-mid", "vendor-a", "no-login", "free-small", "vendor-c"]) expect(refusalText(economy, refused, "vendor-a")).not.toContain(name);
    const gone = view.pool.entries.find((candidate) => candidate.model === "gone-mid")!;
    const excluded = decide(view, { role: role("builder"), requestedBy: { kind: "lead", botId: "lead" }, pick: gone, brandFree: leadLabel });
    expect(!excluded.ok && excluded.error).toBe(`id ${candidateId(gone)} is excluded (not-ready). Pick one of the candidates.`);
  });

  it("the lead's vendor is the vendor of its own selection's pool entry, unknown when it is not in the pool", () => {
    const pool = fixture().pool;
    expect(requesterVendorOf(pool, { instanceId: "api-key", model: "metered-mid" })).toBe("vendor-b");
    expect(requesterVendorOf(pool, { instanceId: "elsewhere", model: "x" })).toBeNull();
    expect(requesterVendorOf(pool, undefined)).toBeNull();
  });

  it("an entry is verified once a run on it had its model reported by the engine", () => {
    const run = (model: string, actualModel: string | null, actualSource: Run["actualSource"]) =>
      ({ requested: { instanceId: "work-account", model, frozen: true }, actualModel, actualSource, modelIdentity: notKnown("maker-unknown") }) as Run;
    const verified = verifiedKeys([run("house-mid", "house-mid", "engine_reported"), run("house-top", "house-top", "switch_acknowledged"), run("free-small", "other", "engine_reported")], () => ({ identity: notKnown("maker-unknown"), resolvesTo: null }));
    expect(verified({ instanceId: "work-account", model: "house-mid", variant: "" })).toBe(true);
    expect(verified({ instanceId: "work-account", model: "house-top", variant: "" })).toBe(false);
    expect(verified({ instanceId: "work-account", model: "free-small", variant: "" })).toBe(false);
  });

  it("an alias is verified by its full id, and an alias that has moved is not", () => {
    const model = (id: string): ModelIdentity => ({ known: true, maker: "maker-a", id, name: null, base: null, released: null, source: "engine-reported" });
    const ran = [{ requested: { instanceId: "acct", model: "alias", frozen: true }, actualModel: "full-1", actualSource: "engine_reported", modelIdentity: model("full-1") } as Run];
    const key = (id: string, instanceId = "acct") => ({ instanceId, model: id, variant: "" });
    const now = verifiedKeys(ran, () => ({ identity: model("full-1"), resolvesTo: null }));
    expect(now(key("alias"))).toBe(true);
    expect(now(key("full-1"))).toBe(true);
    expect(now(key("alias", "other"))).toBe(false);
    expect(verifiedKeys(ran, () => ({ identity: model("full-2"), resolvesTo: "full-2" }))(key("alias"))).toBe(false);
    // By the engine's own listing, with no maker known.
    expect(verifiedKeys(ran, () => ({ identity: notKnown("maker-unknown"), resolvesTo: "full-1" }))(key("alias"))).toBe(true);
  });
});

describe("verifier diversity from the lead (related_run, phase-1-slices section 10)", () => {
  const verifier = role("verifier", { diversity: [{ differentFrom: "builder", level: "vendor", required: false }] });
  const builderRun = (instanceId: string, model: string, overrides: Partial<Run> = {}) =>
    ({ id: "run-b", kind: "delegation", roleId: "builder", requested: { instanceId, model, frozen: true }, ...overrides }) as Run;

  it("names the related run's role, selection and vendor from the pool", () => {
    const pool = fixture().pool;
    expect(relatedRunOf("run-b", builderRun("work-account", "house-mid"), pool)).toEqual({ ok: true, value: { roleId: "builder", instanceId: "work-account", model: "house-mid", vendor: "vendor-a" } });
    expect(relatedRunOf("run-x", null, pool)).toMatchObject({ ok: false, error: expect.stringContaining("There is no delegated run run-x") });
    expect(relatedRunOf("run-b", builderRun("work-account", "house-mid", { roleId: null }), pool)).toMatchObject({ ok: false, error: expect.stringContaining("serves no role") });
    expect(parsePreviewAsk({ role: "verifier", relatedRun: "run-b" })).toEqual({ ok: true, value: { role: "verifier", relatedRun: "run-b" } });
    expect(parsePreviewAsk({ role: "builder", complexity: "low" })).toEqual({ ok: true, value: { role: "builder", complexity: "low" } });
    expect(parsePreviewAsk({ role: "builder", complexity: 3 })).toEqual({ ok: false, error: "complexity is low, medium or high" });
    // Slice 2: the slice's risk, as on delegate.
    expect(parsePreviewAsk({ role: "verifier", risk: "high", riskReason: "auth" })).toEqual({ ok: true, value: { role: "verifier", risk: "high", riskReason: "auth" } });
    expect(parsePreviewAsk({ role: "verifier", highRisk: true })).toEqual({ ok: true, value: { role: "verifier", risk: "high", riskReason: "set with the old high_risk flag" } });
    expect(parsePreviewAsk({ role: "verifier", risk: "high" })).toMatchObject({ ok: false, error: expect.stringContaining("needs a one-line risk_reason") });
    expect(parsePreviewAsk({ role: "verifier", risk: "huge", riskReason: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("risk is low, normal or high") });
  });

  it("the builder run's vendor ranks below the others for the verifier, with a diversity note", () => {
    const view = fixture();
    const related = relatedRunOf("run-b", builderRun("work-account", "house-mid"), view.pool);
    if (!related.ok) throw new Error(related.error);
    const plain = previewRoute(view, [verifier], { role: "verifier" }, undefined);
    const diverse = previewRoute(view, [verifier], { role: "verifier" }, undefined, related.value);
    const top = (text: string) => /^1 ([0-9a-z]{5}) /m.exec(text)?.[1];
    expect(plain.ok && top(plain.value)).toBe(candidateId({ instanceId: "work-account", model: "house-mid", variant: "" }));
    expect(diverse.ok && top(diverse.value)).toBe(candidateId({ instanceId: "api-key", model: "metered-mid", variant: "" }));
    expect(diverse.ok && diverse.value).toMatch(new RegExp(`${candidateId({ instanceId: "work-account", model: "house-mid", variant: "" })} .* diversity$`, "m"));
  });
});

describe("route_preview for a writer role (P2-23)", () => {
  it("leaves out engines that cannot enforce permissions per call and says so, without naming them; readers keep them", () => {
    const view = world([entry("enforcing", "mid-e", "vendor-a", "standard"), entry("open", "mid-o", "vendor-b", "standard"), entry("unknown", "mid-u", "vendor-c", "standard")], {
      engines: [capability("enforcing"), capability("open", { perCallEnforcement: false }), capability("unknown", { perCallEnforcement: null })],
    });
    const writer = previewRoute(view, [role("builder", { writerClass: "writer" })], { role: "builder" }, undefined, undefined, "auto");
    expect(writer.ok && writer.value).toContain("Excluded: 2 no-enforcement.");
    expect(writer.ok && writer.value).toContain(candidateId({ instanceId: "enforcing", model: "mid-e", variant: "" }));
    for (const hidden of ["open", "unknown", "mid-o", "mid-u"]) expect(writer.ok && writer.value).not.toContain(hidden);
    const reader = previewRoute(view, [role("verifier", { writerClass: "reader" })], { role: "verifier" }, undefined, undefined, "auto");
    expect(reader.ok && reader.value).not.toContain("Excluded");
    // The run's approval mode is a constraint of the preview as of delegate.
    const strict = previewRoute(view, [role("verifier", { writerClass: "reader" })], { role: "verifier" }, undefined, undefined, "custom");
    expect(strict.ok && strict.value).toContain("Excluded: 3 approval-incompatible.");
  });
});

describe("route_preview above the default tier (assurance routing, slice 1)", () => {
  it("refuses a tier above the role's default that nothing opened, saying evidence comes first; a tier at or below it previews", () => {
    const view = fixture();
    const above = previewRoute(view, [role("builder")], { role: "builder", tier: "premium" }, undefined);
    expect(above).toMatchObject({ ok: false, error: expect.stringContaining("Tier premium is above the builder role's default tier (standard). Work above the default tier needs evidence") });
    // Hard or risky work changes nothing for a builder. Slice 2: the ask's
    // risk "high" replaces highRisk: true.
    expect(previewRoute(view, [role("builder")], { role: "builder", tier: "premium", complexity: "high", risk: "high", riskReason: "billing" }, undefined)).toMatchObject({ ok: false });
    expect(previewRoute(view, [role("builder")], { role: "builder", tier: "economy" }, undefined)).toMatchObject({ ok: true });
  });

  it("previews a reviewing role's high-risk tier for risk high only (slice 2)", () => {
    const view = fixture();
    const verifier = role("verifier", { writerClass: "reader", allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"] });
    expect(previewRoute(view, [verifier], { role: "verifier", tier: "premium", risk: "high", riskReason: "auth" }, undefined)).toMatchObject({ ok: true, value: expect.stringContaining("high-risk brief") });
    expect(previewRoute(view, [verifier], { role: "verifier", tier: "premium", risk: "normal" }, undefined)).toMatchObject({ ok: false });
  });
});
