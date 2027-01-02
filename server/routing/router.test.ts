// P1-13 acceptance tests: the router's candidates and decision. Table-driven
// and without I/O, over plain records (pool entries, engine capabilities,
// role policies, quota headroom) with neutral names; the last block records
// a decision in a temporary hattera.db. "The module has no engine, vendor or
// model literal" is the P1-02 rule: pnpm check:model-literals guards
// server/routing/.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { EngineCapability, ModelAuth, ModelPrice, PoolKey, RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { UNKNOWN_AUTH, UNKNOWN_PRICE } from "../../shared/routing.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { candidates, catalogModelFacts, decide, UNKNOWN_HEADROOM, type DecideRequest, type Headroom, type ModelFacts, type QuotaHeadroom, type RouterWorld } from "./router.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const NOW = 1_800_000_000_000;
// The labels here are the levels themselves (pool-fixture.ts); a role's own
// tiers choose nothing any more.

function entry(instanceId: string, model: string, vendor: string | null, tier: string, overrides: Partial<FixtureEntry> = {}): FixtureEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, ...overrides,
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
    roleId, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [], required: {}, bots: [], botsSource: "none",
    source: "seed", updatedAt: 1, ...overrides,
  };
}

const subscription: ModelPrice = { basis: "subscription", source: "provider-listed" };
const metered = (input: number, output: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input, output }, source: "provider-listed" });
const keyText = (key: PoolKey) => `${key.instanceId}/${key.model}`;

interface WorldSpec {
  entries: FixtureEntry[];
  engines?: EngineCapability[];
  prices?: Record<string, ModelPrice>;
  verified?: string[];
  contextWindows?: Record<string, number>;
  headroom?: Record<string, Partial<Headroom>>;
  auth?: Record<string, ModelAuth>;
}

function world(spec: WorldSpec): RouterWorld {
  const instances = [...new Set(spec.entries.map((candidate) => candidate.instanceId))];
  const quota: QuotaHeadroom = spec.headroom
    ? { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...spec.headroom![key.instanceId] }), snapshotAt: () => NOW - 1_000 }
    : UNKNOWN_HEADROOM;
  return {
    pool: poolOf(spec.entries, { version: 7 }),
    engines: spec.engines ?? instances.map((instanceId) => capability(instanceId)),
    models: (key): ModelFacts => ({
      price: spec.prices?.[keyText(key)] ?? subscription,
      contextWindow: spec.contextWindows?.[keyText(key)] ?? null,
      verified: spec.verified?.includes(keyText(key)) ?? false,
      auth: spec.auth?.[keyText(key)] ?? UNKNOWN_AUTH,
    }),
    quota,
    now: NOW,
  };
}

const lead = (overrides: Partial<DecideRequest> = {}): Omit<DecideRequest, "role"> => ({ requestedBy: { kind: "lead", botId: "chief" }, requesterVendor: "vendor-a", ...overrides });

// The P1-13 fixture: standard entries from three vendors, one engine not
// ready, and a premium and an economy entry.
const threeVendors = () => world({
  entries: [
    entry("acct-a", "a-mid", "vendor-a", "normal"),
    entry("acct-b", "b-mid", "vendor-b", "normal"),
    entry("acct-c", "c-mid", "vendor-c", "normal"),
    entry("acct-d", "d-mid", "vendor-d", "normal", { available: false, unavailableReason: "engine acct-d is not ready: sign in again" }),
    entry("acct-a", "a-top", "vendor-a", "hard"),
    entry("acct-b", "b-low", "vendor-b", "easy"),
  ],
  engines: [capability("acct-a"), capability("acct-b"), capability("acct-c"), capability("acct-d", { state: "signed-out", reason: "sign in again" })],
});

describe("router candidates (P1-13)", () => {
  it("normal work on three vendors' entries: the level's own order, then the level below; the not-ready one excluded with not-ready", () => {
    const list = candidates(threeVendors(), role("builder"), { judged: true });
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["acct-a/a-mid", "acct-b/b-mid", "acct-c/c-mid", "acct-b/b-low"]);
    expect(list.excluded).toEqual([expect.objectContaining({ key: { instanceId: "acct-d", model: "d-mid", variant: "" }, code: "not-ready", level: "normal" })]);
    expect(list.poolVersion).toBe(7);
    // Nothing opened the level above, so it holds no candidate.
    expect(list.candidates.map((candidate) => candidate.level)).toEqual(["normal", "normal", "normal", "easy"]);
    expect(list.candidates.map((candidate) => candidate.rank)).toEqual([1, 2, 3, 4]);
  });

  it("gives the same decision for the same work, levels and account state, whatever order the engines are read in", () => {
    const ask = (profile: DecideRequest["profile"], turned = false) => {
      const read = threeVendors();
      return decide(turned ? { ...read, engines: [...read.engines].reverse() } : read, { ...lead({ profile }), role: role("builder") });
    };
    for (const profile of [{}, { level: "easy", judged: true }, { level: "hard" }, { highRisk: true }] as const) {
      const first = ask(profile);
      expect(first.ok).toBe(true);
      for (let again = 0; again < 20; again += 1) expect(ask(profile, again % 2 === 1)).toEqual(first);
    }
  });

  it("starts work where it was said to be, whatever the role: easy work only when something will judge it, high-risk work at hard at least", () => {
    const first = (profile: Parameters<typeof candidates>[2], who = role("builder")) => candidates(threeVendors(), who, profile).candidates[0]!.level;
    expect(first({ level: "hard" })).toBe("hard");
    expect(first({ level: "easy", judged: true })).toBe("easy");
    expect(first({ level: "easy" })).toBe("normal");
    for (const writerClass of ["writer", "reader", "none"] as const) {
      expect(first({ highRisk: true }, role("any", { writerClass }))).toBe("hard");
      expect(first({ highRisk: true, level: "easy", judged: true }, role("any", { writerClass }))).toBe("hard");
    }
  });

  it("excludes each entry it cannot use, with a reason code", () => {
    const list = candidates(world({
      entries: [
        entry("gone", "removed", "vendor-a", "normal", { status: "removed_by_owner" }),
        entry("empty", "left", "vendor-a", "normal", { available: false, unavailableReason: "engine empty no longer offers left" }),
        entry("blind", "no-images", "vendor-a", "normal"),
        entry("small", "short", "vendor-a", "normal"),
        entry("bare", "no-tools", "vendor-a", "normal"),
        entry("strict", "no-full", "vendor-a", "normal"),
        entry("limited", "out", "vendor-a", "normal"),
        entry("fine", "ok", "vendor-a", "normal"),
      ],
      engines: [
        capability("gone"), capability("empty"), capability("blind", { images: null }), capability("small"), capability("bare", { toolScopeSupport: null }),
        capability("strict", { approvalModes: ["ask"] }), capability("limited"), capability("fine"),
      ],
      contextWindows: { "small/short": 8_000, "fine/ok": 200_000, "blind/no-images": 200_000, "bare/no-tools": 200_000, "strict/no-full": 200_000, "limited/out": 200_000 },
      headroom: { limited: { refusal: { reason: "limit", until: NOW + 60_000 } }, fine: { refusal: { reason: "limit", until: NOW - 60_000 } } },
    }), role("builder", { required: { images: true, minContext: 100_000, toolScope: "mcp" } }), {}, { approvalMode: "full" });
    expect(Object.fromEntries(list.excluded.map((excluded) => [excluded.key.instanceId, excluded.code]))).toEqual({
      // What the owner removed stands in no level: it is named only when nothing can run.
      empty: "no-models", blind: "capability", small: "capability", bare: "tool-scope", strict: "approval-incompatible", limited: "quota-limited",
    });
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["fine/ok"]);
  });

  it("a writer role goes only to engines that enforce permissions per call; unknown is not yes; readers and non-code roles may use any (P2-23)", () => {
    const pool = world({
      entries: [entry("enforcing", "e", "vendor-a", "normal"), entry("open", "o", "vendor-b", "normal"), entry("unknown", "u", "vendor-c", "normal")],
      engines: [capability("enforcing"), capability("open", { perCallEnforcement: false }), capability("unknown", { perCallEnforcement: null })],
    });
    const writer = candidates(pool, role("builder", { writerClass: "writer" }));
    expect(writer.candidates.map((candidate) => candidate.key.instanceId)).toEqual(["enforcing"]);
    expect(Object.fromEntries(writer.excluded.map((excluded) => [excluded.key.instanceId, [excluded.code, excluded.detail]]))).toEqual({
      open: ["no-enforcement", "the role writes code; the engine did not pass Hattera's permission check, or the owner said it does not enforce permissions per call"],
      unknown: ["no-enforcement", "the role writes code; the engine has not passed Hattera's permission check (Settings, Model routing, Permission checks)"],
    });
    for (const writerClass of ["reader", "none"] as const) {
      const other = candidates(pool, role("verifier", { writerClass }));
      expect(other.excluded).toEqual([]);
      expect(other.candidates.map((candidate) => candidate.key.instanceId).sort()).toEqual(["enforcing", "open", "unknown"]);
    }
    // decide() never picks an excluded entry, even when the lead names it.
    const refused = decide(pool, { role: role("builder", { writerClass: "writer" }), ...lead(), pick: { instanceId: "open", model: "o", variant: "" }, reason: "cheaper" });
    expect(refused).toMatchObject({ ok: false, code: "not-a-candidate" });
    // The run's approval mode is a constraint of its own: an enforcing engine
    // without that level is still excluded, and the decision records it.
    const strict = world({ entries: [entry("enforcing", "e", "vendor-a", "normal")], engines: [capability("enforcing", { approvalModes: ["ask"] })] });
    expect(candidates(strict, role("builder", { writerClass: "writer" }), {}, { approvalMode: "auto" }).excluded)
      .toEqual([expect.objectContaining({ code: "approval-incompatible" })]);
    const decided = decide(pool, { role: role("builder", { writerClass: "writer" }), ...lead(), constraints: { approvalMode: "auto" } });
    expect(decided.ok && decided.decision.constraints.approvalMode).toBe("auto");
    expect(decided.ok && decided.decision.policy.writerClass).toBe("writer");
  });

  it("verifier diversity: the builder run's vendor drops below the others when preferred, and is excluded only when required", () => {
    const pool = threeVendors();
    const related = [{ roleId: "builder", instanceId: "acct-b", model: "b-mid", vendor: "vendor-b" }];
    const preferred = candidates(pool, role("verifier", { diversity: [{ differentFrom: "builder", level: "vendor", required: false }] }), {}, { related });
    expect(preferred.candidates.slice(0, 3).map((candidate) => keyText(candidate.key))).toEqual(["acct-a/a-mid", "acct-c/c-mid", "acct-b/b-mid"]);
    expect(preferred.candidates[2]!.reasons).toContain("diversity-preferred: same vendor as the builder run");
    const required = candidates(pool, role("verifier", { diversity: [{ differentFrom: "builder", level: "vendor", required: true }] }), {}, { related });
    expect(required.candidates.map((candidate) => keyText(candidate.key))).toEqual(["acct-a/a-mid", "acct-c/c-mid"]);
    expect(required.excluded).toContainEqual(expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "diversity" }));
  });

  it("keeps the level's own order: not what was verified, what is left of a limit, what it costs, the requester's vendor or how the ids are spelled", () => {
    const entries = [entry("acct-c", "three", "vendor-c", "normal"), entry("acct-a", "one", "vendor-a", "normal"), entry("acct-b", "two", "vendor-b", "normal")];
    const order = (spec: Partial<WorldSpec>, constraints = {}) => candidates(world({ entries, ...spec }), role("builder"), {}, constraints).candidates.map((candidate) => candidate.key.instanceId);
    const own = ["acct-c", "acct-a", "acct-b"];
    expect(order({})).toEqual(own);
    expect(order({ verified: ["acct-b/two"] })).toEqual(own);
    expect(order({ headroom: { "acct-c": { usedPercent: 95, low: true, resetsAt: NOW + 3 * 3_600_000 } } })).toEqual(own);
    expect(order({ prices: { "acct-c/three": metered(30, 150), "acct-b/two": { basis: "free", source: "provider-listed" } } })).toEqual(own);
    expect(order({}, { requesterVendor: "vendor-c" })).toEqual(own);
  });
});

describe("router decision (P1-13)", () => {
  it("takes the top candidate by default", () => {
    const decided = decide(threeVendors(), { role: role("builder"), ...lead() });
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.decision).toMatchObject({ roleId: "builder", chosenBy: "router-top", reason: null, poolVersion: 7, quotaSnapshotAt: null, concerns: [] });
    expect(decided.decision.chosen).toEqual({ instanceId: "acct-a", model: "a-mid", variant: "", vendor: "vendor-a", level: "normal" });
    expect(decided.decision).toMatchObject({ level: "normal", why: "Nobody said how hard the work is, so it counts as normal." });
  });

  it("refuses a pick above the work's level without a failed check, whatever the reason; at its level or below it needs a reason", () => {
    const pick = { instanceId: "acct-a", model: "a-top", variant: "" };
    for (const reason of [undefined, "migration with a concurrency risk the brief cannot narrow"]) {
      const refused = decide(threeVendors(), { role: role("builder"), ...lead({ pick, ...(reason ? { reason } : {}) }) });
      expect(refused).toMatchObject({ ok: false, code: "evidence-required", error: expect.stringMatching(/a-top is in hard, above this work's level \(normal\).*failed a check/) });
      expect(!refused.ok && refused.alternatives.map((candidate) => keyText(candidate.key)).slice(0, 3)).toEqual(["acct-a/a-mid", "acct-b/b-mid", "acct-c/c-mid"]);
    }
    const lower = { instanceId: "acct-b", model: "b-low", variant: "" };
    const judged = { profile: { judged: true } };
    expect(decide(threeVendors(), { role: role("builder"), ...judged, ...lead({ pick: lower }) })).toMatchObject({ ok: false, code: "reason-required" });
    expect(decide(threeVendors(), { role: role("builder"), ...judged, ...lead({ pick: lower, reason: "a rename" }) })).toMatchObject({ ok: true, decision: { chosenBy: "lead-override", chosen: { level: "easy" }, concerns: ["override"], why: expect.stringContaining("The requester picked this one, from easy.") } });
    const evidence = { runId: "run-1", failed: { instanceId: "acct-b", model: "b-mid", variant: "" }, level: "normal" as const };
    expect(decide(threeVendors(), { role: role("builder"), constraints: { evidence }, ...lead({ pick }) })).toMatchObject({ ok: true, decision: { chosen: { model: "a-top" }, concerns: ["moved-up"] } });
  });

  it("asks for a reason when the lead picks its own vendor over another one that stands before it in the level, whatever either costs", () => {
    const pool = world({ entries: [entry("acct-b", "b-mid", "vendor-b", "normal"), entry("acct-a", "a-mid", "vendor-a", "normal")] });
    const pick = { instanceId: "acct-a", model: "a-mid", variant: "" };
    const refused = decide(pool, { role: role("builder"), ...lead({ pick }) });
    expect(refused).toMatchObject({ ok: false, code: "reason-required", error: expect.stringMatching(/your own vendor \(vendor-a\).*acct-b · b-mid.*same level/s) });
    const accepted = decide(pool, { role: role("builder"), ...lead({ pick, reason: "the slice extends code this model wrote an hour ago" }) });
    expect(accepted.ok && accepted.decision.concerns).toEqual(["override", "own-vendor"]);
  });

  it("refuses a pick that is not a candidate, naming why", () => {
    const excluded = decide(threeVendors(), { role: role("builder"), ...lead({ pick: { instanceId: "acct-d", model: "d-mid", variant: "" }, reason: "x" }) });
    expect(excluded.ok).toBe(false);
    if (excluded.ok) return;
    expect(excluded.code).toBe("not-a-candidate");
    expect(excluded.error).toMatch(/acct-d · d-mid is excluded \(not-ready/);
    const unknown = decide(threeVendors(), { role: role("builder"), ...lead({ pick: { instanceId: "acct-a", model: "nowhere", variant: "" }, reason: "x" }) });
    expect(!unknown.ok && unknown.error).toMatch(/nowhere is not in the model pool/);
  });

  it("refuses when no entry can serve the role", () => {
    const none = decide(world({ entries: [entry("acct-a", "gone", "vendor-a", "normal", { status: "removed_by_owner" })] }), { role: role("builder"), ...lead() });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.code).toBe("no-candidates");
    expect(none.excluded).toEqual([expect.objectContaining({ code: "removed" })]);
    expect(none.error).toContain("The owner can restore a model (Settings, AI, Model routing).");
  });

  it("an account limited until later is excluded with quota-limited", () => {
    const pool = world({ entries: [entry("acct-a", "a-mid", "vendor-a", "normal"), entry("acct-b", "b-mid", "vendor-b", "normal")],
      headroom: { "acct-b": { refusal: { reason: "limit", until: NOW + 3_600_000 } } } });
    const decided = decide(pool, { role: role("builder"), ...lead({ requesterVendor: null }) });
    expect(decided.ok && decided.decision.chosen.instanceId).toBe("acct-a");
    expect(decided.ok && decided.decision.excluded).toEqual([expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "quota-limited" })]);
    expect(decided.ok && decided.decision.quotaSnapshotAt).toBe(NOW - 1_000);
  });

  it("a limit with no known end, and the lead's reserve, exclude with quota-limited and say which", () => {
    const list = candidates(world({
      entries: [entry("acct-a", "a-mid", "vendor-a", "normal"), entry("acct-b", "b-mid", "vendor-b", "normal"), entry("acct-c", "c-mid", "vendor-c", "normal")],
      headroom: { "acct-a": { refusal: { reason: "limit", until: null } }, "acct-b": { usedPercent: 85, refusal: { reason: "lead-reserve", until: NOW + 3_600_000 } } },
    }), role("builder"));
    expect(list.candidates.map((candidate) => candidate.key.instanceId)).toEqual(["acct-c"]);
    expect(list.excluded).toEqual([
      expect.objectContaining({ key: { instanceId: "acct-a", model: "a-mid", variant: "" }, code: "quota-limited", detail: expect.stringContaining("no reset known") }),
      expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "quota-limited", detail: expect.stringContaining("kept for the lead") }),
    ]);
  });

});

describe("sign-in per model (S1 routing)", () => {
  // One engine whose models carry their own sign-in facts, beside an engine
  // whose own sign-in covers every model.
  const mixed = (verified: string[] = [], unknownAuth: Record<string, ModelAuth> = {}) => world({
    entries: [
      entry("mixed", "free-one", "vendor-a", "normal"),
      entry("mixed", "keyed-with-key", "vendor-b", "normal"),
      entry("mixed", "keyed-no-key", "vendor-c", "normal"),
      entry("signed-in", "covered", "vendor-d", "normal"),
    ],
    auth: {
      "mixed/free-one": { value: "none", source: "provider-listed" },
      "mixed/keyed-with-key": { value: "present", source: "probed" },
      "mixed/keyed-no-key": { value: "missing", source: "observed" },
      ...unknownAuth,
    },
    verified,
  });

  it("a model that needs a key the engine lacks is excluded with needs-auth; the engine's free and keyed-present models stay", () => {
    const list = candidates(mixed(), role("builder"));
    expect(list.excluded.map((excluded) => [keyText(excluded.key), excluded.code])).toEqual([["mixed/keyed-no-key", "needs-auth"]]);
    expect(list.excluded[0]!.detail).toContain("key or sign-in");
    expect(list.candidates.map((candidate) => keyText(candidate.key)).sort()).toEqual(["mixed/free-one", "mixed/keyed-with-key", "signed-in/covered"]);
  });

  it("reads only the per-model fact: an unknown sign-in excludes nothing, and an acknowledged run does not override a missing fact", () => {
    // Clearing a refusal is the fact's job (model-auth.ts), not `verified`.
    expect(candidates(mixed(["mixed/keyed-no-key"]), role("builder")).excluded.map((excluded) => excluded.code)).toEqual(["needs-auth"]);
    const unknown = candidates(mixed([], { "mixed/keyed-no-key": UNKNOWN_AUTH }), role("builder"));
    expect(unknown.excluded).toEqual([]);
  });

  it("after a sign-in failure, only that model is ruled out for the work, never the rest of its account", () => {
    const list = candidates(mixed([], { "mixed/keyed-no-key": UNKNOWN_AUTH }), role("builder"), {}, { avoid: { signInModels: [{ instanceId: "mixed", model: "keyed-with-key" }] } });
    expect(Object.fromEntries(list.excluded.map((excluded) => [keyText(excluded.key), excluded.code]))).toEqual({ "mixed/keyed-with-key": "needs-auth" });
    expect(list.candidates.map((candidate) => keyText(candidate.key)).sort()).toEqual(["mixed/free-one", "mixed/keyed-no-key", "signed-in/covered"]);
  });
});

describe("one-shot work (K-04)", () => {
  const free: ModelPrice = { basis: "free", source: "provider-listed" };
  const pool = () => world({
    entries: [entry("able", "a-low", "vendor-a", "easy"), entry("session", "s-low", "vendor-b", "easy"), entry("unsaid", "u-low", "vendor-c", "easy")],
    engines: [capability("able", { oneShot: "any-model" }), capability("session"), capability("unsaid", { oneShot: null })],
    prices: { "session/s-low": free, "unsaid/u-low": free },
  });

  it("a role that needs a one-shot call excludes an engine that declares none with no-one-shot, even a free one", () => {
    const list = candidates(pool(), role("knowledge", { required: { oneShot: true } }));
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["able/a-low"]);
    expect(list.excluded.map((excluded) => [excluded.key.instanceId, excluded.code])).toEqual([["session", "no-one-shot"], ["unsaid", "no-one-shot"]]);
  });

  it("a role that needs none keeps every engine, one-shot or not", () => {
    const list = candidates(pool(), role("general"));
    expect(list.excluded).toEqual([]);
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["able/a-low", "session/s-low", "unsaid/u-low"]);
  });
});

describe("catalog model facts (P1-13)", () => {
  it("reads price and context window from the catalog, unknown when it says nothing", () => {
    const facts = catalogModelFacts([{
      instanceId: "acct-a", driverKind: "acct-a-driver", snapshot: { state: "available", authenticated: true },
      models: { default: "one", options: [{ id: "one", label: "one", price: metered(1, 2), contextWindow: 64_000, auth: { value: "present", source: "probed" } }, { id: "two", label: "two" }] },
    }], (key) => key.model === "one");
    const unknown = { tools: null, reasoning: null, images: null };
    expect(facts({ instanceId: "acct-a", model: "one", variant: "" })).toEqual({ price: metered(1, 2), contextWindow: 64_000, verified: true, auth: { value: "present", source: "probed" }, ...unknown });
    expect(facts({ instanceId: "acct-a", model: "two", variant: "" })).toEqual({ price: UNKNOWN_PRICE, contextWindow: null, verified: false, auth: UNKNOWN_AUTH, ...unknown });
    expect(facts({ instanceId: "acct-b", model: "one", variant: "" })).toBeNull();
  });

  it("reads tools, reasoning and image input from the shared catalog by the entry's vendor, never by a guess (S1)", () => {
    const seen: string[] = [];
    const facts = catalogModelFacts([{
      instanceId: "acct-a", driverKind: "acct-a-driver", snapshot: { state: "available", authenticated: true },
      models: { default: "vendor-a/one", options: [{ id: "vendor-a/one", label: "one", vendor: "vendor-a" }, { id: "two", label: "two", vendor: "vendor-a" }, { id: "three", label: "three" }] },
    }], () => false, (vendor, model) => {
      seen.push(`${vendor}:${model}`);
      return model === "one" ? { tools: true, reasoning: true, images: false } : undefined;
    });
    expect(facts({ instanceId: "acct-a", model: "vendor-a/one", variant: "" })).toMatchObject({ tools: true, reasoning: true, images: false });
    expect(facts({ instanceId: "acct-a", model: "two", variant: "" })).toMatchObject({ tools: null, reasoning: null, images: null });
    expect(facts({ instanceId: "acct-a", model: "three", variant: "" })).toMatchObject({ tools: null });
    expect(seen).toEqual(["vendor-a:one", "vendor-a:two"]);
  });
});

describe("route decision record (P1-13)", () => {
  const opened: Hdb[] = [];
  afterEach(() => {
    for (const hdb of opened.splice(0)) hdb.close();
  });

  it("writes one immutable route_decisions row per decision and reads it back", () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-router-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const store = createRouteDecisionStore(hdb);
    const decided = decide(threeVendors(), { role: role("builder"), profile: { judged: true }, ...lead({ pick: { instanceId: "acct-b", model: "b-low", variant: "" }, reason: "a rename" }) });
    if (!decided.ok) throw new Error(decided.error);
    const recorded = store.record(decided.decision);
    expect(recorded.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(store.get(recorded.id)).toEqual(recorded);
    expect(recorded).toMatchObject({ chosenBy: "lead-override", reason: "a rename", poolVersion: 7, roleId: "builder", requestedBy: { kind: "lead", botId: "chief" } });
    // The entry above the work's level is no candidate.
    expect(recorded.candidates.length).toBe(4);
    expect(recorded.excluded.map((excluded) => excluded.code)).toEqual(["not-ready"]);
    // A decision from before levels keeps the tier it had, and no level.
    hdb.db.exec(`INSERT INTO route_decisions (id, decided_at, role_id, requested_by_json, profile_json, constraints_json, policy_json, pool_version, candidates_json, excluded_json,
      chosen_instance_id, chosen_model, chosen_variant, chosen_tier, chosen_by, concerns_json) VALUES ('old', 1, 'builder', '{"kind":"person"}', '{"complexity":"low","tier":"mid"}',
      '{"evidence":{"runId":"r","tier":"mid"}}', '{}', 1, '[{"key":{"instanceId":"a","model":"b","variant":""},"tier":"mid"}]', '[]', 'a', 'b', '', 'mid', 'router-top', '[]')`);
    expect(store.get("old")).toMatchObject({ level: null, why: null, chosen: { level: null, tier: "mid" }, candidates: [{ level: null, tier: "mid" }] });
    expect(() => hdb.db.prepare("UPDATE route_decisions SET reason = 'changed'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM route_decisions").run()).toThrow(/append-only/);
  });
});
