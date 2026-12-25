// Sign-in is per model and from evidence (model-facts rule 3): a run that
// fails on sign-in blocks only its own model, a later run that gets through
// clears it, and the router's needs-auth reads that per-model fact.
import { describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, UNKNOWN_PRICE, modelAuthOf, modelPriceOf, type ModelAuth, type ModelIdentity, type PoolEntry, type PoolResponse } from "../../shared/routing.ts";
import { effectiveModelAuth, observedAuth, withObservedAuth } from "./model-auth.ts";
import { catalogModelFacts } from "./router.ts";
import { notKnown } from "./model-identity.ts";
import type { Run } from "./runs.ts";

type Seen = Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "modelIdentity" | "requested" | "updatedAt">;
const run = (instanceId: string, model: string, at: number, status: Run["status"], failureClass: string | null = null, variant?: string): Seen => ({
  status, failureClass, actualSource: "unknown", actualModel: null, modelIdentity: notKnown("not-reported"), updatedAt: at,
  requested: { instanceId, model, frozen: true, ...(variant ? { variant } : {}) },
});
const model = (id: string, maker = "maker-a"): ModelIdentity => ({ known: true, maker, id, name: null, base: null, released: null, source: "engine-listing" });
const missing: ModelAuth = { value: "missing", source: "observed" };

describe("observed sign-in per model", () => {
  it("marks only the model whose run failed on sign-in, any variant, not the rest of its account", () => {
    const seen = observedAuth([run("acct", "a", 1, "failed", "auth", "high")]);
    expect(effectiveModelAuth(UNKNOWN_AUTH, seen({ instanceId: "acct", model: "a" }))).toEqual(missing);
    expect(effectiveModelAuth(UNKNOWN_AUTH, seen({ instanceId: "acct", model: "b" }))).toEqual(UNKNOWN_AUTH);
    expect(effectiveModelAuth({ value: "present", source: "probed" }, seen({ instanceId: "acct", model: "b" }))).toEqual({ value: "present", source: "probed" });
  });

  it("a later run that gets through clears the refusal; a later refusal marks it again", () => {
    const cleared = observedAuth([run("acct", "a", 1, "failed", "auth"), run("acct", "a", 2, "succeeded")]);
    expect(effectiveModelAuth(UNKNOWN_AUTH, cleared({ instanceId: "acct", model: "a" }))).toEqual(UNKNOWN_AUTH);
    expect(effectiveModelAuth({ value: "present", source: "probed" }, cleared({ instanceId: "acct", model: "a" }))).toEqual({ value: "present", source: "observed" });
    // A catalog `missing` is cleared by a run that got through.
    expect(effectiveModelAuth({ value: "missing", source: "provider-listed" }, cleared({ instanceId: "acct", model: "a" }))).toEqual(UNKNOWN_AUTH);
    const again = observedAuth([run("acct", "a", 2, "succeeded"), run("acct", "a", 3, "failed", "auth")]);
    expect(effectiveModelAuth(UNKNOWN_AUTH, again({ instanceId: "acct", model: "a" }))).toEqual(missing);
  });

  it("an engine-reported run on the model gets through; other failures say nothing about sign-in", () => {
    const reported: Seen = { ...run("acct", "a", 2, "failed", "worker_reported"), actualSource: "engine_reported", actualModel: "a" };
    expect(observedAuth([run("acct", "a", 1, "failed", "auth"), reported])({ instanceId: "acct", model: "a" })).toEqual({ outcome: "signed-in", at: 2, by: "run" });
    expect(observedAuth([run("acct", "a", 1, "failed", "quota"), run("acct", "a", 2, "cancelled")])({ instanceId: "acct", model: "a" })).toBeNull();
  });

  it("belongs to the model that ran, on that account, by any of its names", () => {
    const of: Record<string, ModelIdentity> = { alias: model("full-1"), "full-1": model("full-1"), "full-2": model("full-2") };
    const identityOf = (ref: { model: string }) => of[ref.model] ?? notKnown("not-listed");
    const refused = run("acct", "alias", 1, "failed", "auth");
    const ranOther: Seen = { ...run("acct", "alias", 2, "succeeded"), actualSource: "engine_reported", actualModel: "full-2", modelIdentity: model("full-2") };
    // Asked for one model, ran another: the one asked for is still refused.
    const seen = observedAuth([refused, ranOther], [], identityOf);
    expect(seen({ instanceId: "acct", model: "alias" })?.outcome).toBe("refused");
    expect(seen({ instanceId: "acct", model: "full-1" })?.outcome).toBe("refused");
    expect(seen({ instanceId: "acct", model: "full-2" })?.outcome).toBe("signed-in");
    expect(seen({ instanceId: "other", model: "full-1" })).toBeNull();
    // Its own full id is the same model: that gets through.
    const ranIt: Seen = { ...ranOther, updatedAt: 3, actualModel: "full-1", modelIdentity: model("full-1") };
    expect(observedAuth([refused, ranIt], [], identityOf)({ instanceId: "acct", model: "alias" })?.outcome).toBe("signed-in");
    // Which model ran is not known: nothing is said of the one asked for.
    const ranUnknown: Seen = { ...ranOther, modelIdentity: notKnown("maker-unknown") };
    expect(observedAuth([refused, ranUnknown], [], identityOf)({ instanceId: "acct", model: "alias" })?.outcome).toBe("refused");
  });

  it("the router's facts and the pool's entries carry the observed fact, so needs-auth reads it", () => {
    const seen = observedAuth([run("acct", "a", 1, "failed", "auth")]);
    const engines = [{ instanceId: "acct", driverKind: "d", snapshot: { state: "available" as const, authenticated: true },
      models: { default: "a", options: [{ id: "a", label: "a" }, { id: "b", label: "b" }] } }];
    const facts = catalogModelFacts(engines, () => false, undefined, seen);
    expect(facts({ instanceId: "acct", model: "a", variant: "" })?.auth).toEqual(missing);
    expect(facts({ instanceId: "acct", model: "b", variant: "" })?.auth).toEqual(UNKNOWN_AUTH);
    const entry = (model: string): PoolEntry => ({ instanceId: "acct", model, variant: "", vendor: null, vendorSource: "engine", tier: "standard", tierSource: "owner",
      tierBasis: "owner", check: false, status: "in_pool", place: "host", addedAt: 0, addedReason: "seed", updatedAt: 0, available: true, unavailableReason: null, auth: UNKNOWN_AUTH, admittedByRule: null, priceChange: null, modelChange: null });
    const pool: PoolResponse = { version: 1, tiers: ["standard"], entries: [entry("a"), entry("b"), { ...entry("c"), auth: null }] };
    expect(withObservedAuth(pool, seen).entries.map((listed) => listed.auth)).toEqual([missing, UNKNOWN_AUTH, null]);
  });
});

describe("stored facts from before sources", () => {
  it("read back unknown-sourced, never trusted", () => {
    expect(modelPriceOf({ basis: "free" })).toEqual({ basis: "free", source: "unknown" });
    expect(modelPriceOf({ basis: "free", source: "made-up" })).toEqual({ basis: "free", source: "unknown" });
    expect(modelPriceOf({ basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" }))
      .toEqual({ basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" });
    expect(modelPriceOf(undefined)).toEqual({ basis: "unknown", source: "unknown" });
    expect(modelPriceOf({ basis: "unknown", source: "owner" })).toEqual({ basis: "unknown", source: "unknown" });
  });

  it("a dated free price older than a day reads unknown; other bases and undated prices keep", () => {
    const now = Date.UTC(2026, 11, 15);
    const hours = (n: number) => n * 60 * 60 * 1000;
    expect(modelPriceOf({ basis: "free", source: "provider-listed", asOf: now - hours(23) }, now))
      .toEqual({ basis: "free", source: "provider-listed", asOf: now - hours(23) });
    expect(modelPriceOf({ basis: "free", source: "provider-listed", asOf: now - hours(25) }, now)).toEqual(UNKNOWN_PRICE);
    expect(modelPriceOf({ basis: "free", source: "provider-listed", asOf: now + hours(25) }, now)).toEqual(UNKNOWN_PRICE);
    expect(modelPriceOf({ basis: "metered", source: "provider-listed", asOf: now - hours(100) }, now))
      .toEqual({ basis: "metered", source: "provider-listed", asOf: now - hours(100) });
    expect(modelPriceOf({ basis: "free", source: "provider-listed" }, now)).toEqual({ basis: "free", source: "provider-listed" });
    expect(modelAuthOf("none")).toEqual({ value: "none", source: "unknown" });
    expect(modelAuthOf({ value: "present", source: "probed" })).toEqual({ value: "present", source: "probed" });
    expect(modelAuthOf({ value: "unknown", source: "owner" })).toEqual(UNKNOWN_AUTH);
    expect(modelAuthOf(null)).toEqual(UNKNOWN_AUTH);
  });
});
