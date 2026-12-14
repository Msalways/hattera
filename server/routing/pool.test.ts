// P1-05 acceptance tests for the model pool store. Each test opens hattera.db
// in its own temporary data folder; engines are plain SelectableInstance
// records with neutral names (routing code and its tests name no engine).
// "pool.ts has no engine, vendor or model literal" is the P1-02 rule:
// pnpm check:model-literals guards all of server/routing/.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { ModelAuth, ModelPrice } from "../../shared/routing.ts";
import { createPoolStore, PoolEditError, suggestTiers, type PoolStore } from "./pool.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function openPool(): { hdb: Hdb; pool: PoolStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, pool: createPoolStore(hdb) };
}

type Model = string | { id: string; price?: ModelPrice; provider?: string; vendor?: string; auth?: ModelAuth };

function engine(instanceId: string, models: Model[], overrides: Partial<SelectableInstance> = {}): SelectableInstance {
  const options = models.map((model) => (typeof model === "string" ? { id: model, label: model } : { label: model.id, ...model }));
  return {
    instanceId,
    driverKind: `${instanceId}-driver`,
    snapshot: { state: "available", authenticated: true },
    models: { default: options[0]?.id ?? "", options },
    ...overrides,
  };
}

const free: ModelPrice = { basis: "free" };
const signedOut = { snapshot: { state: "available" as const, authenticated: false, reason: "sign in again" } };

// The P1-05 fixture shape: an account engine with 2 models, another with 3,
// and a no-login engine with 2 free ones.
const fixture = () => [
  engine("account-a", ["a-one", "a-two"]),
  engine("account-b", ["b-one", "b-two", "b-three"]),
  engine("no-login", [{ id: "n-one", price: free }, { id: "n-two", price: free }]),
];

const key = (instanceId: string, model: string) => ({ instanceId, model, variant: "" });

describe("model pool (P1-05)", () => {
  it("seeds every model of every ready engine; free models are the cheapest tier, suggested", () => {
    const { pool } = openPool();
    const engines = fixture();
    const result = pool.sync(engines);
    expect(result.added).toHaveLength(7);
    const { entries, tiers, version } = pool.list(engines);
    expect(tiers).toEqual(["economy", "standard", "premium"]);
    expect(version).toBe(1);
    expect(entries).toHaveLength(7);
    for (const entry of entries.filter((candidate) => candidate.instanceId === "no-login")) {
      expect(entry).toMatchObject({ tier: "economy", tierSource: "suggested", tierBasis: "free", check: false, status: "in_pool", addedReason: "seed", available: true, place: "host" });
    }
    // No price at all: the middle tier, flagged for the owner to check.
    for (const entry of entries.filter((candidate) => candidate.instanceId !== "no-login")) {
      expect(entry).toMatchObject({ tier: "standard", tierSource: "suggested", tierBasis: "no_price", check: true });
    }
  });

  it("says per entry whether its model needs a key or sign-in, as the engine's catalog does (S1 routing)", () => {
    const { pool } = openPool();
    const engines = [engine("mixed", [{ id: "m-free", price: free, auth: "none" }, { id: "m-keyed", auth: "missing" }]), engine("covered", ["c-one"])];
    pool.sync(engines);
    const auth = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, entry.auth]));
    expect(auth).toEqual({ "m-free": "none", "m-keyed": "missing", "c-one": null });
    // A model the catalog no longer lists says nothing about its sign-in.
    expect(pool.list([engine("mixed", [{ id: "m-free", price: free, auth: "none" }]), engine("covered", ["c-one"])]).entries.find((entry) => entry.model === "m-keyed")?.auth).toBeNull();
  });

  it("does not seed an engine that is not ready, and seeds it once it is", () => {
    const { pool } = openPool();
    pool.sync([engine("account-a", ["a-one"], signedOut)]);
    expect(pool.list([]).entries).toEqual([]);
    pool.sync([engine("account-a", ["a-one"])]);
    expect(pool.list([engine("account-a", ["a-one"])]).entries).toMatchObject([{ model: "a-one", addedReason: "seed" }]);
  });

  it("keeps an owner's removal through a catalog refresh, and adds a new model as catalog_new", () => {
    const { pool } = openPool();
    const engines = fixture();
    pool.sync(engines);
    pool.patch({ entries: [{ instanceId: "account-b", model: "b-two", status: "removed_by_owner" }] });
    const refreshed = [...engines.slice(0, 1), engine("account-b", ["b-one", "b-two", "b-three", "b-four"]), engines[2]!];
    const result = pool.sync(refreshed);
    expect(result.added).toEqual([key("account-b", "b-four")]);
    const entries = pool.list(refreshed).entries;
    expect(entries.find((entry) => entry.model === "b-two")).toMatchObject({ status: "removed_by_owner" });
    expect(entries.find((entry) => entry.model === "b-four")).toMatchObject({ status: "in_pool", addedReason: "catalog_new" });
    expect(entries).toHaveLength(8);
  });

  it("an owner's tier sets tier_source owner, bumps the version and survives a reseed", () => {
    const { pool } = openPool();
    const engines = fixture();
    pool.sync(engines);
    const before = pool.version();
    expect(pool.patch({ entries: [{ instanceId: "account-a", model: "a-one", tier: "premium" }] })).toBe(before + 1);
    expect(pool.get(key("account-a", "a-one"))).toMatchObject({ tier: "premium", tierSource: "owner", tierBasis: "owner", check: false });
    pool.sync(engines);
    pool.sync(engines);
    expect(pool.get(key("account-a", "a-one"))).toMatchObject({ tier: "premium", tierSource: "owner" });
    expect(pool.version()).toBe(before + 1);
  });

  it("keeps a model that left its catalog, marked unavailable, and an engine that went away too", () => {
    const { pool } = openPool();
    pool.sync(fixture());
    const later = [engine("account-a", ["a-one"]), engine("account-b", ["b-one", "b-two", "b-three"], signedOut)];
    pool.sync(later);
    const entries = pool.list(later).entries;
    expect(entries).toHaveLength(7);
    expect(entries.find((entry) => entry.model === "a-two")).toMatchObject({ status: "in_pool", available: false, unavailableReason: "engine account-a no longer offers a-two" });
    expect(entries.find((entry) => entry.model === "b-one")).toMatchObject({ available: false, unavailableReason: "engine account-b is not ready: sign in again" });
    expect(entries.find((entry) => entry.model === "n-one")).toMatchObject({ available: false, unavailableReason: "engine no-login is no longer configured" });
    expect(entries.find((entry) => entry.model === "a-one")).toMatchObject({ available: true, unavailableReason: null });
  });

  it("spreads metered models with a reported price over the tiers by price, and follows the owner's labels", () => {
    const metered = (input: number, output: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input, output } });
    const { pool } = openPool();
    const engines = [engine("api", [
      { id: "m-cheap", price: metered(0.1, 0.4) }, { id: "m-mid", price: metered(1, 4) }, { id: "m-top", price: metered(5, 25) },
      { id: "m-unpriced", price: { basis: "metered" } }, { id: "s-plan", price: { basis: "subscription" } },
    ])];
    pool.sync(engines);
    const tierOf = (model: string) => pool.get(key("api", model))?.tier;
    expect([tierOf("m-cheap"), tierOf("m-mid"), tierOf("m-top")]).toEqual(["economy", "standard", "premium"]);
    expect(pool.get(key("api", "m-unpriced"))).toMatchObject({ tier: "standard", tierBasis: "no_price", check: true });
    expect(pool.get(key("api", "s-plan"))).toMatchObject({ tier: "standard", tierBasis: "no_price", check: true });

    // Tiers are the owner's labels: suggestions follow their positions.
    const options = engines[0]!.models.options.map((option) => ({ key: option.id, option }));
    const own = suggestTiers(options, ["low", "mid", "high"]);
    expect(["m-cheap", "m-mid", "m-top", "s-plan"].map((id) => own.get(id)?.tier)).toEqual(["low", "mid", "high", "mid"]);
  });

  it("gives equal prices the same tier", () => {
    const price: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 1 } };
    const options = ["x", "y", "z"].map((id) => ({ key: id, option: { id, label: id, price } }));
    expect(new Set([...suggestTiers(options, ["low", "mid", "high"]).values()].map((s) => s.tier))).toEqual(new Set(["low"]));
  });

  // A2: the vendor follows the engine's catalog until the owner sets it.
  it("takes the vendor the engine reports, follows it, and never a picker badge", () => {
    const { pool } = openPool();
    pool.sync([engine("api", [{ id: "m-one", vendor: "vendor-a" }, { id: "m-two", provider: "route-b" }])]);
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: "vendor-a", vendorSource: "engine" });
    expect(pool.get(key("api", "m-two"))).toMatchObject({ vendor: null, vendorSource: "engine" });
    const before = pool.version();
    // The engine changes what it reports: the entry follows, also back to unknown.
    pool.sync([engine("api", [{ id: "m-one" }, { id: "m-two", vendor: "vendor-c" }])]);
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: null, vendorSource: "engine" });
    expect(pool.get(key("api", "m-two"))).toMatchObject({ vendor: "vendor-c", vendorSource: "engine" });
    expect(pool.version()).toBe(before + 1);
  });

  it("keeps an owner's vendor across engine refreshes, and hands it back to the engine on null", () => {
    const { pool } = openPool();
    const reports = (vendor?: string) => [engine("api", [vendor ? { id: "m-one", vendor } : "m-one", "m-two"])];
    pool.sync(reports("vendor-a"));
    const before = pool.version();
    expect(pool.patch({ entries: [{ instanceId: "api", model: "m-one", vendor: "  vendor-own  " }, { instanceId: "api", model: "m-two", vendor: "vendor-own" }] })).toBe(before + 1);
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: "vendor-own", vendorSource: "owner" });
    expect(pool.get(key("api", "m-two"))).toMatchObject({ vendor: "vendor-own", vendorSource: "owner" });
    // Refreshes that report another vendor, or none, change nothing.
    pool.sync(reports("vendor-b"));
    pool.sync(reports());
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: "vendor-own", vendorSource: "owner" });
    expect(pool.version()).toBe(before + 1);
    // The same value again is no edit.
    expect(pool.patch({ entries: [{ instanceId: "api", model: "m-one", vendor: "vendor-own" }] })).toBe(before + 1);
    // Null hands the entry back: the next sync fills in the engine's vendor.
    pool.patch({ entries: [{ instanceId: "api", model: "m-one", vendor: null }] });
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: null, vendorSource: "engine" });
    pool.sync(reports("vendor-b"));
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: "vendor-b", vendorSource: "engine" });
  });

  it("refuses a vendor that is blank, multi-line, too long or not text", () => {
    const { pool } = openPool();
    pool.sync([engine("api", ["m-one"])]);
    for (const vendor of ["", "   ", "two\nlines", "x".repeat(61), 7]) {
      expect(() => pool.patch({ entries: [{ instanceId: "api", model: "m-one", vendor: vendor as string }] })).toThrow(PoolEditError);
    }
    expect(pool.get(key("api", "m-one"))).toMatchObject({ vendor: null, vendorSource: "engine" });
  });

  it("refuses unknown entries, unknown tiers and removing a tier still in use", () => {
    const { pool } = openPool();
    pool.sync(fixture());
    const error = (work: () => unknown) => {
      try {
        work();
      } catch (caught) {
        return caught as PoolEditError;
      }
      throw new Error("expected a refusal");
    };
    expect(error(() => pool.patch({ entries: [{ instanceId: "account-a", model: "nope" }] })).status).toBe(404);
    expect(error(() => pool.patch({ entries: [{ instanceId: "account-a", model: "a-one", tier: "gold" }] })).status).toBe(400);
    expect(error(() => pool.patch({ tiers: ["economy", "premium"] })).message).toContain("standard");
    expect(error(() => pool.patch({ tiers: [] })).status).toBe(400);
    expect(error(() => pool.patch({ tiers: ["a", "a"] })).status).toBe(400);
    expect(pool.version()).toBe(1);
  });
});
