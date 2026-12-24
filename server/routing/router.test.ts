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
import type { EngineCapability, ModelAuth, ModelPrice, PoolEntry, PoolKey, RolePolicy } from "../../shared/routing.ts";
import { UNKNOWN_AUTH, UNKNOWN_PRICE } from "../../shared/routing.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { candidates, catalogModelFacts, decide, decideAll, UNKNOWN_HEADROOM, type DecideRequest, type Headroom, type ModelFacts, type QuotaHeadroom, type RouterWorld } from "./router.ts";

const NOW = 1_800_000_000_000;
const TIERS = ["economy", "standard", "premium"];

function entry(instanceId: string, model: string, vendor: string | null, tier: string, overrides: Partial<PoolEntry> = {}): PoolEntry {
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
    roleId, defaultTier: "standard", writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", allowedTiers: TIERS, highRiskTiers: [], diversity: [], required: {}, bots: [], botsSource: "none",
    source: "seed", updatedAt: 1, ...overrides,
  };
}

const subscription: ModelPrice = { basis: "subscription", source: "provider-listed" };
const metered = (input: number, output: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input, output }, source: "provider-listed" });
const keyText = (key: PoolKey) => `${key.instanceId}/${key.model}`;

interface WorldSpec {
  entries: PoolEntry[];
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
    pool: { version: 7, tiers: TIERS, entries: spec.entries },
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
    entry("acct-a", "a-mid", "vendor-a", "standard"),
    entry("acct-b", "b-mid", "vendor-b", "standard"),
    entry("acct-c", "c-mid", "vendor-c", "standard"),
    entry("acct-d", "d-mid", "vendor-d", "standard", { available: false, unavailableReason: "engine acct-d is not ready: sign in again" }),
    entry("acct-a", "a-top", "vendor-a", "premium"),
    entry("acct-b", "b-low", "vendor-b", "economy"),
  ],
  engines: [capability("acct-a"), capability("acct-b"), capability("acct-c"), capability("acct-d", { state: "signed-out", reason: "sign in again" })],
});

describe("router candidates (P1-13)", () => {
  it("builder on three vendors' standard entries: those three first, the not-ready one excluded with not-ready", () => {
    const list = candidates(threeVendors(), role("builder"));
    expect(list.candidates.filter((candidate) => candidate.tier === "standard").map((candidate) => keyText(candidate.key)).sort())
      .toEqual(["acct-a/a-mid", "acct-b/b-mid", "acct-c/c-mid"]);
    expect(list.candidates.slice(0, 3).every((candidate) => candidate.tier === "standard")).toBe(true);
    expect(list.excluded).toEqual([expect.objectContaining({ key: { instanceId: "acct-d", model: "d-mid", variant: "" }, code: "not-ready" })]);
    expect(list.poolVersion).toBe(7);
    // Tier fit: the default tier, then the cheaper neighbour, then the dearer one.
    expect(list.candidates.map((candidate) => candidate.tier)).toEqual(["standard", "standard", "standard", "economy", "premium"]);
    expect(list.candidates.map((candidate) => candidate.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it("starts from the role's allowed tiers, and adds high-risk tiers only for a high-risk brief", () => {
    const verifier = role("verifier", { allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"] });
    expect(candidates(threeVendors(), verifier).candidates.some((candidate) => candidate.tier === "premium")).toBe(false);
    expect(candidates(threeVendors(), verifier, { highRisk: true }).candidates.some((candidate) => candidate.tier === "premium")).toBe(true);
  });

  it("excludes each entry it cannot use, with a reason code", () => {
    const list = candidates(world({
      entries: [
        entry("gone", "removed", "vendor-a", "standard", { status: "removed_by_owner" }),
        entry("empty", "left", "vendor-a", "standard", { available: false, unavailableReason: "engine empty no longer offers left" }),
        entry("blind", "no-images", "vendor-a", "standard"),
        entry("small", "short", "vendor-a", "standard"),
        entry("bare", "no-tools", "vendor-a", "standard"),
        entry("strict", "no-full", "vendor-a", "standard"),
        entry("limited", "out", "vendor-a", "standard"),
        entry("fine", "ok", "vendor-a", "standard"),
      ],
      engines: [
        capability("gone"), capability("empty"), capability("blind", { images: null }), capability("small"), capability("bare", { toolScopeSupport: null }),
        capability("strict", { approvalModes: ["ask"] }), capability("limited"), capability("fine"),
      ],
      contextWindows: { "small/short": 8_000, "fine/ok": 200_000, "blind/no-images": 200_000, "bare/no-tools": 200_000, "strict/no-full": 200_000, "limited/out": 200_000 },
      headroom: { limited: { refusal: { reason: "limit", until: NOW + 60_000 } }, fine: { refusal: { reason: "limit", until: NOW - 60_000 } } },
    }), role("builder", { required: { images: true, minContext: 100_000, toolScope: "mcp" } }), {}, { approvalMode: "full" });
    expect(Object.fromEntries(list.excluded.map((excluded) => [excluded.key.instanceId, excluded.code]))).toEqual({
      gone: "removed", empty: "no-models", blind: "capability", small: "capability", bare: "tool-scope", strict: "approval-incompatible", limited: "quota-limited",
    });
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["fine/ok"]);
  });

  it("a writer role goes only to engines that enforce permissions per call; unknown is not yes; readers and non-code roles may use any (P2-23)", () => {
    const pool = world({
      entries: [entry("enforcing", "e", "vendor-a", "standard"), entry("open", "o", "vendor-b", "standard"), entry("unknown", "u", "vendor-c", "standard")],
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
    const strict = world({ entries: [entry("enforcing", "e", "vendor-a", "standard")], engines: [capability("enforcing", { approvalModes: ["ask"] })] });
    expect(candidates(strict, role("builder", { writerClass: "writer" }), {}, { approvalMode: "auto" }).excluded)
      .toEqual([expect.objectContaining({ code: "approval-incompatible" })]);
    const decided = decide(pool, { role: role("builder", { writerClass: "writer" }), ...lead(), constraints: { approvalMode: "auto" } });
    expect(decided.ok && decided.decision.constraints.approvalMode).toBe("auto");
    expect(decided.ok && decided.decision.policy.writerClass).toBe("writer");
  });

  it("verifier diversity: the builder run's vendor drops below the others when preferred, and is excluded only when required", () => {
    const pool = threeVendors();
    const related = [{ roleId: "builder", instanceId: "acct-b", model: "b-mid", vendor: "vendor-b" }];
    const preferred = candidates(pool, role("verifier", { allowedTiers: ["standard"], diversity: [{ differentFrom: "builder", level: "vendor", required: false }] }), {}, { related });
    expect(preferred.candidates.map((candidate) => keyText(candidate.key))).toEqual(["acct-a/a-mid", "acct-c/c-mid", "acct-b/b-mid"]);
    expect(preferred.candidates[2]!.reasons).toContain("diversity-preferred: same vendor as the builder run");
    const required = candidates(pool, role("verifier", { allowedTiers: ["standard"], diversity: [{ differentFrom: "builder", level: "vendor", required: true }] }), {}, { related });
    expect(required.candidates.map((candidate) => keyText(candidate.key))).toEqual(["acct-a/a-mid", "acct-c/c-mid"]);
    expect(required.excluded).toContainEqual(expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "diversity" }));
  });

  it("ranks verified before unverified, then headroom against time to reset, then price basis", () => {
    const entries = [entry("acct-a", "one", "vendor-a", "standard"), entry("acct-b", "two", "vendor-b", "standard"), entry("acct-c", "three", "vendor-c", "standard")];
    const order = (spec: Partial<WorldSpec>) => candidates(world({ entries, ...spec }), role("builder")).candidates.map((candidate) => candidate.key.instanceId);
    expect(order({ verified: ["acct-c/three"] })).toEqual(["acct-c", "acct-a", "acct-b"]);
    // Little left and a reset far away ranks below unknown; a reset within
    // the wait window counts as headroom.
    expect(order({ headroom: { "acct-a": { usedPercent: 95, low: true, resetsAt: NOW + 3 * 3_600_000 }, "acct-b": { usedPercent: 95, low: true, resetsAt: NOW + 5 * 60_000 } } }))
      .toEqual(["acct-b", "acct-c", "acct-a"]);
    expect(order({ prices: { "acct-a/one": metered(3, 15), "acct-b/two": { basis: "free", source: "provider-listed" } } })).toEqual(["acct-b", "acct-c", "acct-a"]);
    expect(order({ prices: { "acct-a/one": metered(3, 15), "acct-b/two": metered(1, 5), "acct-c/three": metered(3, 15) } })).toEqual(["acct-b", "acct-a", "acct-c"]);
  });

  it("breaks a full tie away from the requester's own vendor", () => {
    const pool = world({ entries: [entry("acct-a", "one", "vendor-a", "standard"), entry("acct-b", "two", "vendor-b", "standard")] });
    expect(candidates(pool, role("builder"), {}, { requesterVendor: "vendor-a" }).candidates.map((candidate) => candidate.key.instanceId)).toEqual(["acct-b", "acct-a"]);
    expect(candidates(pool, role("builder"), {}, { requesterVendor: "vendor-b" }).candidates.map((candidate) => candidate.key.instanceId)).toEqual(["acct-a", "acct-b"]);
  });

  it("gives the same order for the same inputs, whatever order they arrive in", () => {
    const base = threeVendors();
    const shuffled: RouterWorld = { ...base, pool: { ...base.pool, entries: [...base.pool.entries].reverse() }, engines: [...base.engines].reverse() };
    const strip = (list: ReturnType<typeof candidates>) => JSON.stringify(list);
    expect(strip(candidates(shuffled, role("builder")))).toBe(strip(candidates(base, role("builder"))));
    for (let run = 0; run < 5; run += 1) expect(strip(candidates(base, role("builder")))).toBe(strip(candidates(base, role("builder"))));
  });
});

describe("router decision (P1-13)", () => {
  it("takes the top candidate by default", () => {
    const decided = decide(threeVendors(), { role: role("builder"), ...lead() });
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.decision).toMatchObject({ roleId: "builder", chosenBy: "router-top", reason: null, poolVersion: 7, quotaSnapshotAt: null, concerns: [] });
    expect(decided.decision.chosen.tier).toBe("standard");
    // The requester's own vendor loses the three-way tie.
    expect(decided.decision.chosen.vendor).not.toBe("vendor-a");
  });

  it("refuses a lead override to a premium entry without a reason, with alternatives; accepts it with one", () => {
    const pick = { instanceId: "acct-a", model: "a-top", variant: "" };
    const refused = decide(threeVendors(), { role: role("builder"), ...lead({ pick }) });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe("reason-required");
    expect(refused.error).toMatch(/above the builder role's default tier \(standard\)/);
    expect(refused.alternatives.map((candidate) => keyText(candidate.key)).slice(0, 3).sort()).toEqual(["acct-a/a-mid", "acct-b/b-mid", "acct-c/c-mid"]);
    const accepted = decide(threeVendors(), { role: role("builder"), ...lead({ pick, reason: "migration with a concurrency risk the brief cannot narrow" }) });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.decision).toMatchObject({ chosenBy: "lead-override", chosen: { instanceId: "acct-a", model: "a-top", tier: "premium" },
      reason: "migration with a concurrency risk the brief cannot narrow", concerns: ["override", "above-default-tier"] });
  });

  it("refuses a lead's pick of its own vendor when another vendor's equal-tier entry is cheaper, unless it gives a reason", () => {
    const pool = world({
      entries: [entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-mid", "vendor-b", "standard")],
      prices: { "acct-a/a-mid": metered(3, 15), "acct-b/b-mid": metered(1, 5) },
    });
    const pick = { instanceId: "acct-a", model: "a-mid", variant: "" };
    const refused = decide(pool, { role: role("builder"), ...lead({ pick }) });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.code).toBe("reason-required");
    expect(refused.error).toMatch(/your own vendor \(vendor-a\).*acct-b · b-mid.*same tier.*cheaper or equal/s);
    const accepted = decide(pool, { role: role("builder"), ...lead({ pick, reason: "the slice extends code this model wrote an hour ago" }) });
    expect(accepted.ok && accepted.decision.concerns).toEqual(["override", "own-vendor"]);
  });

  it("refuses a pick that is not a candidate, naming why", () => {
    const excluded = decide(threeVendors(), { role: role("builder"), ...lead({ pick: { instanceId: "acct-d", model: "d-mid", variant: "" }, reason: "x" }) });
    expect(excluded.ok).toBe(false);
    if (excluded.ok) return;
    expect(excluded.code).toBe("not-a-candidate");
    expect(excluded.error).toMatch(/acct-d · d-mid is excluded \(not-ready/);
    const unknown = decide(threeVendors(), { role: role("builder", { allowedTiers: ["standard"] }), ...lead({ pick: { instanceId: "acct-a", model: "a-top", variant: "" }, reason: "x" }) });
    expect(!unknown.ok && unknown.error).toMatch(/not in the pool for the builder role's tiers \(standard\)/);
  });

  it("refuses when no entry can serve the role", () => {
    const none = decide(world({ entries: [entry("acct-a", "gone", "vendor-a", "standard", { status: "removed_by_owner" })] }), { role: role("builder"), ...lead() });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.code).toBe("no-candidates");
    expect(none.excluded).toEqual([expect.objectContaining({ code: "removed" })]);
  });

  it("an account limited until later is excluded with quota-limited", () => {
    const pool = world({ entries: [entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-mid", "vendor-b", "standard")],
      headroom: { "acct-b": { refusal: { reason: "limit", until: NOW + 3_600_000 } } } });
    const decided = decide(pool, { role: role("builder"), ...lead({ requesterVendor: null }) });
    expect(decided.ok && decided.decision.chosen.instanceId).toBe("acct-a");
    expect(decided.ok && decided.decision.excluded).toEqual([expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "quota-limited" })]);
    expect(decided.ok && decided.decision.quotaSnapshotAt).toBe(NOW - 1_000);
  });

  it("a limit with no known end, and the lead's reserve, exclude with quota-limited and say which", () => {
    const list = candidates(world({
      entries: [entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-mid", "vendor-b", "standard"), entry("acct-c", "c-mid", "vendor-c", "standard")],
      headroom: { "acct-a": { refusal: { reason: "limit", until: null } }, "acct-b": { usedPercent: 85, refusal: { reason: "lead-reserve", until: NOW + 3_600_000 } } },
    }), role("builder"));
    expect(list.candidates.map((candidate) => candidate.key.instanceId)).toEqual(["acct-c"]);
    expect(list.excluded).toEqual([
      expect.objectContaining({ key: { instanceId: "acct-a", model: "a-mid", variant: "" }, code: "quota-limited", detail: expect.stringContaining("no reset known") }),
      expect.objectContaining({ key: { instanceId: "acct-b", model: "b-mid", variant: "" }, code: "quota-limited", detail: expect.stringContaining("kept for the lead") }),
    ]);
  });

  it("spreads two parallel builder decisions across two accounts when headroom is equal", () => {
    const pool = world({ entries: [entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-mid", "vendor-a", "standard")] });
    const [first, second] = decideAll(pool, [{ role: role("builder"), ...lead() }, { role: role("builder"), ...lead() }]);
    expect(first!.ok && second!.ok).toBe(true);
    if (!first!.ok || !second!.ok) return;
    expect(new Set([first!.decision.chosen.instanceId, second!.decision.chosen.instanceId])).toEqual(new Set(["acct-a", "acct-b"]));
    // Unequal headroom wins over the spread.
    const uneven = world({ entries: pool.pool.entries, headroom: { "acct-a": { usedPercent: 10, resetsAt: NOW + 3_600_000 }, "acct-b": { usedPercent: 60, resetsAt: NOW + 3_600_000 } } });
    const both = decideAll(uneven, [{ role: role("builder"), ...lead() }, { role: role("builder"), ...lead() }]);
    expect(both.map((decided) => decided.ok && decided.decision.chosen.instanceId)).toEqual(["acct-a", "acct-a"]);
  });
});

describe("routing by tier (P1-14)", () => {
  it("a requested tier narrows the candidates to that tier", () => {
    const decided = decide(threeVendors(), { role: role("builder"), profile: { tier: "economy" }, ...lead() });
    expect(decided.ok && decided.decision.chosen).toMatchObject({ instanceId: "acct-b", model: "b-low", tier: "economy" });
    expect(candidates(threeVendors(), role("builder"), { tier: "economy" }).candidates.map((candidate) => keyText(candidate.key))).toEqual(["acct-b/b-low"]);
  });

  it("a requested tier above the role's default needs a reason, even for the top candidate", () => {
    const refused = decide(threeVendors(), { role: role("builder"), profile: { tier: "premium" }, ...lead() });
    expect(refused).toMatchObject({ ok: false, code: "reason-required" });
    expect(!refused.ok && refused.error).toContain("above the builder role's default tier (standard)");
    const accepted = decide(threeVendors(), { role: role("builder"), profile: { tier: "premium" }, ...lead({ reason: "the migration touches every table" }) });
    expect(accepted.ok && [accepted.decision.chosenBy, accepted.decision.concerns, accepted.decision.chosen.tier]).toEqual(["router-top", ["above-default-tier"], "premium"]);
  });

  it("refuses a tier the role may not run on, and names the high-risk rule", () => {
    const verifier = role("verifier", { allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"] });
    const refused = decide(threeVendors(), { role: verifier, profile: { tier: "premium" }, ...lead({ reason: "x" }) });
    expect(refused).toMatchObject({ ok: false, code: "tier-not-allowed" });
    expect(!refused.ok && refused.error).toBe("The verifier role does not run on tier premium unless the brief is marked high-risk; it runs on economy, standard.");
    expect(decide(threeVendors(), { role: verifier, profile: { tier: "premium", highRisk: true }, ...lead({ reason: "auth change" }) }).ok).toBe(true);
  });
});

describe("sign-in per model (S1 routing)", () => {
  // One engine whose models carry their own sign-in facts, beside an engine
  // whose own sign-in covers every model.
  const mixed = (verified: string[] = [], unknownAuth: Record<string, ModelAuth> = {}) => world({
    entries: [
      entry("mixed", "free-one", "vendor-a", "standard"),
      entry("mixed", "keyed-with-key", "vendor-b", "standard"),
      entry("mixed", "keyed-no-key", "vendor-c", "standard"),
      entry("signed-in", "covered", "vendor-d", "standard"),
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

describe("complexity to tier (S1 routing)", () => {
  // Every tier holds a free and a paid entry; premium is high-risk only for
  // the verifier.
  const ladder = () => world({
    entries: [
      entry("acct-a", "eco-paid", "vendor-a", "economy"), entry("acct-f", "eco-free", "vendor-f", "economy"),
      entry("acct-a", "std-paid", "vendor-a", "standard"), entry("acct-f", "std-free", "vendor-f", "standard"),
      entry("acct-a", "top-paid", "vendor-a", "premium"),
    ],
    prices: { "acct-a/eco-paid": metered(1, 2), "acct-a/std-paid": metered(3, 15), "acct-a/top-paid": metered(15, 75), "acct-f/eco-free": { basis: "free", source: "provider-listed" }, "acct-f/std-free": { basis: "free", source: "provider-listed" } },
  });
  const order = (profile: Parameters<typeof candidates>[2], policy = role("builder")) => candidates(ladder(), policy, profile).candidates.map((candidate) => keyText(candidate.key));

  it("low prefers free models first, then the cheapest tier", () => {
    expect(order({ complexity: "low" })).toEqual(["acct-f/eco-free", "acct-f/std-free", "acct-a/eco-paid", "acct-a/std-paid", "acct-a/top-paid"]);
  });

  it("medium, and a brief that says nothing, rank the role's default tier first", () => {
    const medium = order({ complexity: "medium" });
    expect(medium).toEqual(order({}));
    expect(medium.slice(0, 2)).toEqual(["acct-f/std-free", "acct-a/std-paid"]);
  });

  it("high ranks the highest allowed tier first, and never opens the role's high-risk tiers on its own", () => {
    expect(order({ complexity: "high" })[0]).toBe("acct-a/top-paid");
    const verifier = role("verifier", { allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"] });
    expect(order({}, verifier)).not.toContain("acct-a/top-paid");
    // Hard work alone stays in the allowed tiers: their top, standard, first.
    const hard = order({ complexity: "high" }, verifier);
    expect(hard).not.toContain("acct-a/top-paid");
    expect(hard.slice(0, 2)).toEqual(["acct-f/std-free", "acct-a/std-paid"]);
  });

  it("high-risk opens the high-risk tiers without moving the first tier; with high complexity the highest open tier ranks first", () => {
    const verifier = role("verifier", { allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"] });
    const risky = order({ highRisk: true }, verifier);
    expect(risky).toContain("acct-a/top-paid");
    expect(risky.slice(0, 2)).toEqual(["acct-f/std-free", "acct-a/std-paid"]);
    expect(order({ highRisk: true, complexity: "medium" }, verifier)).toEqual(risky);
    expect(order({ highRisk: true, complexity: "high" }, verifier)[0]).toBe("acct-a/top-paid");
  });

  it("the router's own top pick on a high brief needs no reason; it is recorded with the profile", () => {
    const decided = decide(ladder(), { role: role("builder"), profile: { complexity: "high" }, ...lead() });
    expect(decided).toMatchObject({ ok: true, decision: { chosen: { model: "top-paid", tier: "premium" }, chosenBy: "router-top", profile: { complexity: "high" }, concerns: [] } });
  });
});

describe("one-shot work (K-04)", () => {
  const free: ModelPrice = { basis: "free", source: "provider-listed" };
  const pool = () => world({
    entries: [entry("able", "a-low", "vendor-a", "economy"), entry("session", "s-low", "vendor-b", "economy"), entry("unsaid", "u-low", "vendor-c", "economy")],
    engines: [capability("able", { oneShot: "any-model" }), capability("session"), capability("unsaid", { oneShot: null })],
    prices: { "session/s-low": free, "unsaid/u-low": free },
  });

  it("a role that needs a one-shot call excludes an engine that declares none with no-one-shot, even a free one", () => {
    const list = candidates(pool(), role("knowledge", { required: { oneShot: true } }), { complexity: "low" });
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["able/a-low"]);
    expect(list.excluded.map((excluded) => [excluded.key.instanceId, excluded.code])).toEqual([["session", "no-one-shot"], ["unsaid", "no-one-shot"]]);
  });

  it("a role that needs none keeps every engine, one-shot or not", () => {
    const list = candidates(pool(), role("general"), { complexity: "low" });
    expect(list.excluded).toEqual([]);
    expect(list.candidates.map((candidate) => keyText(candidate.key))).toEqual(["session/s-low", "unsaid/u-low", "able/a-low"]);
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
    const decided = decide(threeVendors(), { role: role("builder"), ...lead({ pick: { instanceId: "acct-a", model: "a-top", variant: "" }, reason: "risky" }) });
    if (!decided.ok) throw new Error(decided.error);
    const recorded = store.record(decided.decision);
    expect(recorded.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(store.get(recorded.id)).toEqual(recorded);
    expect(recorded).toMatchObject({ chosenBy: "lead-override", reason: "risky", poolVersion: 7, roleId: "builder", requestedBy: { kind: "lead", botId: "chief" } });
    expect(recorded.candidates.length).toBe(5);
    expect(recorded.excluded.map((excluded) => excluded.code)).toEqual(["not-ready"]);
    expect(() => hdb.db.prepare("UPDATE route_decisions SET reason = 'changed'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM route_decisions").run()).toThrow(/append-only/);
  });
});
