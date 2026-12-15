// P1-14: the Chief's model choices read the pool, not "some bot already uses
// it". validateModelProposal's pool check and the team-setup catalog, pure;
// the end-to-end acceptance is in delegate.e2e.test.ts.
import { describe, expect, it } from "vitest";

import type { PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { poolCatalogInstance, poolProposalRefusal } from "./pool-gate.ts";

function entry(instanceId: string, model: string, overrides: Partial<PoolEntry> = {}): PoolEntry {
  return {
    instanceId, model, variant: "", vendor: null, vendorSource: "engine", tier: "standard", tierSource: "suggested", tierBasis: "no_price", check: true, status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null, ...overrides,
  };
}

const pool: PoolResponse = {
  version: 2,
  tiers: ["economy", "standard", "premium"],
  entries: [entry("no-login", "small"), entry("no-login", "large"), entry("no-login", "dropped", { status: "removed_by_owner" }), entry("other", "only")],
};

describe("a proposed model must be in the pool (P1-14)", () => {
  it("accepts an in-pool entry no bot uses", () => {
    expect(poolProposalRefusal(pool, { instanceId: "no-login", model: "small" })).toBeNull();
  });

  it("refuses an entry the owner removed, and one the pool never had", () => {
    expect(poolProposalRefusal(pool, { instanceId: "no-login", model: "dropped" })).toBe('model "dropped" on instance "no-login" was removed from the model pool by the owner');
    expect(poolProposalRefusal(pool, { instanceId: "no-login", model: "unknown" })).toBe('model "unknown" on instance "no-login" is not in the model pool');
  });
});

describe("the team-setup catalog offers every in-pool model (P1-14)", () => {
  const instance = (instanceId: string, ids: string[], defaultModel: string) => ({
    instanceId, models: { default: defaultModel, options: ids.map((id) => ({ id, label: id })) },
  });

  it("keeps the engine's in-pool models; modelsChosen is true whenever it has any", () => {
    expect(poolCatalogInstance(instance("no-login", ["small", "large", "dropped", "new"], "large"), pool)).toEqual({
      instanceId: "no-login", models: { default: "large", options: [{ id: "small", label: "small" }, { id: "large", label: "large" }] }, modelsChosen: true,
    });
  });

  it("falls back to the first in-pool model when the engine's default is not in the pool", () => {
    expect(poolCatalogInstance(instance("no-login", ["dropped", "large"], "dropped"), pool).models.default).toBe("large");
  });

  it("an engine with no in-pool model offers none", () => {
    expect(poolCatalogInstance(instance("elsewhere", ["a"], "a"), pool)).toEqual({ instanceId: "elsewhere", models: { default: "", options: [] }, modelsChosen: false });
  });
});
