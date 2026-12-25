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
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import type { ModelAuth, ModelPrice } from "../../shared/routing.ts";
import { makerIndex, MAKERS } from "../model-catalog/makers.ts";
import { identifyName, learnt } from "./model-identity.ts";
import { createPoolStore, PoolEditError, suggestTiers, type PoolStore } from "./pool.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function openPool(): { hdb: Hdb; pool: PoolStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, pool: createPoolStore(hdb, Date.now, { identify: (found, model) => identifyName({ listed: found.models, makers: makersNow, model }), learnt: (identity) => learnt(identity, makersNow) }) };
}

type Model = string | { id: string; price?: ModelPrice; provider?: string; vendor?: string; auth?: ModelAuth; listedAs?: string; resolvesTo?: string };

/** A maker's own provider, and a reseller, whichever the list names. */
const MAKER = [...MAKERS.keys()][0]!;
const catalogOf = (...models: { id: string; name: string; released?: string }[]) => makerIndex({ [MAKER]: { id: MAKER, name: MAKER, env: [], models: Object.fromEntries(models.map(({ id, name, released }) => [id, {
  id, name, tool_call: true as const, reasoning: false, attachment: false, modalities: { input: ["text"] }, ...(released ? { release_date: released } : {}),
}])) } });
const FULL = [{ id: "full-1", name: "Model 1", released: "2026-01-01" }, { id: "full-2", name: "Model 2", released: "2026-02-01" }];
/** What the catalog lists now; a test may teach it more. */
let makersNow = catalogOf(...FULL);
afterEach(() => { makersNow = catalogOf(...FULL); });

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

const free: ModelPrice = { basis: "free", source: "provider-listed" };
const signedOut = { snapshot: { state: "available" as const, authenticated: false, reason: "sign in again" } };

// The P1-05 fixture shape: an account engine with 2 models, another with 3,
// and a no-login engine with 2 free ones.
const fixture = () => [
  engine("account-a", ["a-one", "a-two"]),
  engine("account-b", ["b-one", "b-two", "b-three"]),
  engine("no-login", [{ id: "n-one", price: free }, { id: "n-two", price: free }]),
];

const key = (instanceId: string, model: string) => ({ instanceId, model, variant: "" });
/** A row from before migration 0036, as it reads after: every column kept,
 * the price-change columns at their defaults (no rule named, not yet seen
 * free, no notice), and 0041's model-change ones (nothing said of what the
 * id runs, no notice). */
const withPriceColumns = (rows: readonly object[]) => rows.map((row) => ({
  ...row, admitted_by_rule: null, listed_free: 0, price_change: null, price_change_at: null,
  listed_as: null, model_change_from: null, model_change_to: null, model_change_at: null,
  identity_json: null, resolves_to: null, owner_tier: null, refused_by: null, allowed_by_name: 0,
}));

describe("model pool (P1-05)", () => {
  it("lists every model of every ready engine as offered; price never admits one, a free model only gets the cheapest tier suggested (model facts)", () => {
    const { pool } = openPool();
    const engines = fixture();
    const result = pool.sync(engines);
    expect(result.added).toHaveLength(7);
    const { entries, tiers, version } = pool.list(engines);
    expect(tiers).toEqual(["economy", "standard", "premium"]);
    expect(version).toBe(1);
    expect(entries).toHaveLength(7);
    for (const entry of entries.filter((candidate) => candidate.instanceId === "no-login")) {
      expect(entry).toMatchObject({ tier: "economy", tierSource: "suggested", tierBasis: "free", check: false, status: "offered", addedReason: "seed", available: true, place: "host" });
    }
    // No price at all: offered to the owner, with no tier. An unknown price
    // is never placed in a tier by default.
    for (const entry of entries.filter((candidate) => candidate.instanceId !== "no-login")) {
      expect(entry).toMatchObject({ tier: null, tierSource: "suggested", tierBasis: "no_price", status: "offered", available: true });
    }
  });

  it("admits an offered model on the owner's word: a priced one at its suggested tier, one with no price only with a tier the owner picks", () => {
    const { pool } = openPool();
    const metered = (input: number, output: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input, output }, source: "provider-listed" });
    const engines = [engine("api", [{ id: "cheap", price: metered(0.1, 0.4) }, { id: "dear", price: metered(5, 25) }, "unpriced"])];
    pool.sync(engines);
    expect(pool.get(key("api", "cheap"))).toMatchObject({ status: "offered", tier: "economy", tierBasis: "price" });
    const before = pool.version();
    pool.patch({ entries: [{ instanceId: "api", model: "cheap", status: "in_pool" }] });
    expect(pool.get(key("api", "cheap"))).toMatchObject({ status: "in_pool", tier: "economy", tierSource: "suggested" });
    expect(pool.version()).toBe(before + 1);
    expect(() => pool.patch({ entries: [{ instanceId: "api", model: "unpriced", status: "in_pool" }] })).toThrow(/no known price.*pick a tier/);
    expect(pool.get(key("api", "unpriced"))).toMatchObject({ status: "offered", tier: null });
    pool.patch({ entries: [{ instanceId: "api", model: "unpriced", status: "in_pool", tier: "standard" }] });
    expect(pool.get(key("api", "unpriced"))).toMatchObject({ status: "in_pool", tier: "standard", tierSource: "owner" });
    // An admitted model the catalog later prices keeps the owner's tier.
    pool.sync([engine("api", [{ id: "cheap", price: metered(0.1, 0.4) }, { id: "dear", price: metered(5, 25) }, { id: "unpriced", price: metered(9, 9) }])]);
    expect(pool.get(key("api", "unpriced"))).toMatchObject({ status: "in_pool", tier: "standard" });
    expect(pool.get(key("api", "dear"))).toMatchObject({ status: "offered", tier: "premium" });
  });

  it("admits every offered model of one engine at once; those with no price take the tier the owner gives, and none is admitted without it", () => {
    const { pool } = openPool();
    const metered: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };
    const engines = [engine("api", [{ id: "priced", price: metered }, "unpriced-1", "unpriced-2", { id: "free-one", price: free }]), engine("other", ["o-one"])];
    pool.sync(engines);
    pool.patch({ entries: [{ instanceId: "api", model: "unpriced-2", status: "removed_by_owner" }] });
    expect(() => pool.patch({ admitAll: { instanceId: "api" } })).toThrow(/1 of them have no known price/);
    expect(pool.list(engines).entries.filter((entry) => entry.status === "in_pool").map((entry) => entry.model)).toEqual([]);
    expect(() => pool.patch({ admitAll: { instanceId: "api", tier: "gold" } })).toThrow(/gold is not a tier/);
    expect(() => pool.patch({ admitAll: { instanceId: "nobody", tier: "standard" } })).toThrow(/no model of nobody is waiting/);
    const before = pool.version();
    pool.patch({ admitAll: { instanceId: "api", tier: "premium" } });
    const status = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, [entry.status, entry.tier]]));
    expect(status).toEqual({
      priced: ["in_pool", "economy"], "unpriced-1": ["in_pool", "premium"], "unpriced-2": ["removed_by_owner", null], "free-one": ["in_pool", "economy"], "o-one": ["offered", null],
    });
    expect(pool.version()).toBe(before + 1);
  });

  it("stores the owner's target share of premium runs, from 0 to 1, and clears it with null (S1)", () => {
    const { pool } = openPool();
    expect(pool.premiumTargetShare()).toBeNull();
    const before = pool.version();
    pool.patch({ premiumTargetShare: 0.15 });
    expect(pool.list([]).premiumTargetShare).toBe(0.15);
    expect(pool.version()).toBe(before + 1);
    for (const share of [-0.1, 1.5, Number.NaN, "half" as unknown as number]) expect(() => pool.patch({ premiumTargetShare: share })).toThrow(/0 to 1/);
    pool.patch({ premiumTargetShare: null });
    expect(pool.premiumTargetShare()).toBeNull();
  });

  it("stores how many candidates the lead reads, 12 until the owner says, 1 to 50 (S1)", () => {
    const { pool } = openPool();
    expect(pool.list([]).leadListCap).toBe(12);
    pool.patch({ leadListCap: 20 });
    expect(pool.leadListCap()).toBe(20);
    for (const cap of [0, 51, 2.5]) expect(() => pool.patch({ leadListCap: cap })).toThrow(/1 to 50/);
  });

  it("keeps an offered model offered when its catalog later says it is free: price only suggests the tier", () => {
    const { pool } = openPool();
    pool.sync([engine("api", ["later-free"])]);
    expect(pool.get(key("api", "later-free"))).toMatchObject({ status: "offered", tier: null });
    pool.sync([engine("api", [{ id: "later-free", price: free }])]);
    expect(pool.get(key("api", "later-free"))).toMatchObject({ status: "offered", tier: "economy", tierBasis: "free" });
  });

  it("keeps every entry of an existing install as it was across the admission migration; models found later follow the rule", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-pool-migrate-"));
    const old = openHdb({ dataDir, appVersion: "9.9.8", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 30) });
    // What the seed-everything rule left: every model in the pool, the unpriced
    // ones at the middle tier, one removed by the owner.
    const insert = old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES (?, ?, '', NULL, ?, 'suggested', ?, ?, 'host', 1, 'seed', 1)`);
    insert.run("account-a", "a-one", "standard", "no_price", "in_pool");
    insert.run("account-a", "a-two", "standard", "no_price", "removed_by_owner");
    insert.run("no-login", "n-one", "economy", "free", "in_pool");
    const before = old.db.prepare("SELECT * FROM pool_entries ORDER BY model").all();
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    expect(hdb.db.prepare("SELECT * FROM pool_entries ORDER BY model").all()).toEqual(withPriceColumns(before));
    expect(hdb.db.prepare("SELECT model, status, tier FROM pool_entries ORDER BY model").all()).toEqual([
      { model: "a-one", status: "in_pool", tier: "standard" }, { model: "a-two", status: "removed_by_owner", tier: "standard" }, { model: "n-one", status: "in_pool", tier: "economy" },
    ]);
    const pool = createPoolStore(hdb);
    pool.sync([engine("account-a", ["a-one", "a-two", "a-three"]), engine("no-login", [{ id: "n-one", price: free }, { id: "n-two", price: free }])]);
    expect(pool.get(key("account-a", "a-one"))).toMatchObject({ status: "in_pool", tier: "standard" });
    expect(pool.get(key("account-a", "a-three"))).toMatchObject({ status: "offered", tier: null, addedReason: "catalog_new" });
    // A free model found later waits for the owner like any other.
    expect(pool.get(key("no-login", "n-two"))).toMatchObject({ status: "offered", tier: "economy" });
    expect(pool.get(key("no-login", "n-one"))).toMatchObject({ status: "in_pool", tier: "economy" });
  });

  it("says per entry whether its model needs a key or sign-in, with its source, as the engine's catalog does (S1 routing)", () => {
    const { pool } = openPool();
    const none = { value: "none", source: "provider-listed" } as const;
    const present = { value: "present", source: "probed" } as const;
    const engines = [engine("mixed", [{ id: "m-free", price: free, auth: none }, { id: "m-keyed", auth: present }]), engine("covered", ["c-one"])];
    pool.sync(engines);
    const auth = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, entry.auth]));
    // An engine that reports no per-model fact: unknown, its own sign-in covers it.
    expect(auth).toEqual({ "m-free": none, "m-keyed": present, "c-one": { value: "unknown", source: "unknown" } });
    // A model the catalog no longer lists says nothing about its sign-in.
    expect(pool.list([engine("mixed", [{ id: "m-free", price: free, auth: none }]), engine("covered", ["c-one"])]).entries.find((entry) => entry.model === "m-keyed")?.auth).toBeNull();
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
    expect(entries.find((entry) => entry.model === "b-four")).toMatchObject({ status: "offered", addedReason: "catalog_new" });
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
    expect(entries.find((entry) => entry.model === "a-two")).toMatchObject({ status: "offered", available: false, unavailableReason: "engine account-a no longer offers a-two" });
    expect(entries.find((entry) => entry.model === "b-one")).toMatchObject({ available: false, unavailableReason: "engine account-b is not ready: sign in again" });
    expect(entries.find((entry) => entry.model === "n-one")).toMatchObject({ available: false, unavailableReason: "engine no-login is no longer configured" });
    expect(entries.find((entry) => entry.model === "a-one")).toMatchObject({ available: true, unavailableReason: null });
  });

  it("spreads metered models with a reported price over the tiers by price, and follows the owner's labels", () => {
    const metered = (input: number, output: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input, output }, source: "provider-listed" });
    const { pool } = openPool();
    const engines = [engine("api", [
      { id: "m-cheap", price: metered(0.1, 0.4) }, { id: "m-mid", price: metered(1, 4) }, { id: "m-top", price: metered(5, 25) },
      { id: "m-unpriced", price: { basis: "metered", source: "provider-listed" } }, { id: "s-plan", price: { basis: "subscription", source: "provider-listed" } },
    ])];
    pool.sync(engines);
    const tierOf = (model: string) => pool.get(key("api", model))?.tier;
    expect([tierOf("m-cheap"), tierOf("m-mid"), tierOf("m-top")]).toEqual(["economy", "standard", "premium"]);
    expect(pool.get(key("api", "m-unpriced"))).toMatchObject({ tier: null, tierBasis: "no_price", status: "offered" });
    expect(pool.get(key("api", "s-plan"))).toMatchObject({ tier: null, tierBasis: "no_price", status: "offered" });

    // Tiers are the owner's labels: suggestions follow their positions.
    const options = engines[0]!.models.options.map((option) => ({ key: option.id, option }));
    const own = suggestTiers(options, ["low", "mid", "high"]);
    expect(["m-cheap", "m-mid", "m-top", "s-plan"].map((id) => own.get(id)?.tier)).toEqual(["low", "mid", "high", null]);
  });

  it("gives equal prices the same tier", () => {
    const price: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 1 }, source: "provider-listed" };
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
    pool.patch({ entries: [{ instanceId: "account-b", model: "b-one", tier: "standard", status: "in_pool" }] });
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
    expect(pool.version()).toBe(2);
  });
});

// Model facts, lane B: the pool needs the owner. Rules match generic facts
// only (engine instance, price basis, the price's source, sign-in need).
describe("pool admission rules (model facts)", () => {
  /** A price with the source a catalog gives it (lane A's field). */
  const sourced = (basis: ModelPrice["basis"], source?: string): ModelPrice => ({ basis, ...(source ? { source } : {}) }) as ModelPrice;

  it("admits nothing on its own: with no rule, a free model and one with an unknown price both wait as offered", () => {
    const { pool } = openPool();
    const engines = [engine("api", [{ id: "listed-free", price: sourced("free", "provider-listed") }, "unknown-price"])];
    pool.sync(engines);
    pool.sync(engines);
    expect(pool.list(engines).entries.map((entry) => [entry.model, entry.status])).toEqual([["listed-free", "offered"], ["unknown-price", "offered"]]);
    expect(pool.rules()).toEqual([]);
  });

  it("admits a new model at the rule's tier only when every fact the rule names matches; a missing source never matches one", () => {
    const { pool } = openPool();
    pool.patch({ rules: { add: [{ instanceId: "api", priceBasis: "free", priceSource: "provider-listed", tier: "economy" }] } });
    const engines = [
      engine("api", [
        { id: "listed-free", price: sourced("free", "provider-listed") },
        { id: "observed-free", price: sourced("free", "observed") },
        { id: "sourceless-free", price: sourced("free") },
        { id: "listed-metered", price: sourced("metered", "provider-listed") },
        "unknown-price",
      ]),
      engine("other", [{ id: "other-free", price: sourced("free", "provider-listed") }]),
    ];
    const before = pool.version();
    pool.sync(engines);
    const status = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, entry.status]));
    expect(status).toEqual({
      "listed-free": "in_pool", "observed-free": "offered", "sourceless-free": "offered", "listed-metered": "offered", "unknown-price": "offered", "other-free": "offered",
    });
    expect(pool.get(key("api", "listed-free"))).toMatchObject({ tier: "economy", tierSource: "owner", tierBasis: "owner", check: false });
    expect(pool.version()).toBe(before + 1);
  });

  it("admits a named engine's unpriced models only on the owner's price-unknown rule; a priced model or another engine's never", () => {
    const { pool } = openPool();
    expect(() => pool.patch({ rules: { add: [{ instanceId: "mine", priceBasis: "unknown", priceSource: "owner", tier: "economy" }] } })).toThrow(/has no source/);
    pool.patch({ rules: { add: [{ instanceId: "mine", priceBasis: "unknown", tier: "economy" }] } });
    const engines = [
      engine("mine", ["unpriced", { id: "owner-priced", price: { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "owner" } },
        { id: "sourceless-free", price: sourced("free") }]),
      engine("other", ["other-unpriced"]),
    ];
    pool.sync(engines);
    const status = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, entry.status]));
    expect(status).toEqual({ unpriced: "in_pool", "owner-priced": "offered", "sourceless-free": "offered", "other-unpriced": "offered" });
    expect(pool.rules()).toMatchObject([{ instanceId: "mine", priceBasis: "unknown", priceSource: null, tier: "economy" }]);
  });

  it("matches a rule's sign-in fact against the model's own, and a rule with no facts takes every model of its engine", () => {
    const { pool } = openPool();
    pool.patch({ rules: { add: [{ instanceId: "mixed", auth: "none", tier: "standard" }, { instanceId: "all", tier: "premium" }] } });
    const engines = [
      engine("mixed", [
        { id: "open", auth: { value: "none", source: "provider-listed" } },
        { id: "keyed", auth: { value: "missing", source: "observed" } },
        // A bare value stored before facts carried a source: never trusted to admit.
        { id: "legacy-open", auth: "none" as never },
        "covered",
      ]),
      engine("all", ["a-one", { id: "a-two", price: sourced("metered") }]),
    ];
    pool.sync(engines);
    const status = Object.fromEntries(pool.list(engines).entries.map((entry) => [entry.model, [entry.status, entry.tier]]));
    expect(status).toEqual({
      open: ["in_pool", "standard"], keyed: ["offered", null], "legacy-open": ["offered", null], covered: ["offered", null], "a-one": ["in_pool", "premium"], "a-two": ["in_pool", "premium"],
    });
  });

  it("admits already offered models that a new rule matches on the next sync, never a removed one; removing the rule takes nothing out", () => {
    const { pool } = openPool();
    const engines = [engine("api", [{ id: "f-one", price: sourced("free", "provider-listed") }, { id: "f-two", price: sourced("free", "provider-listed") }])];
    pool.sync(engines);
    pool.patch({ entries: [{ instanceId: "api", model: "f-two", status: "removed_by_owner" }] });
    pool.patch({ rules: { add: [{ instanceId: "api", priceBasis: "free", tier: "standard" }] } });
    // The rule waits for a sync, which knows the catalogs.
    expect(pool.get(key("api", "f-one"))).toMatchObject({ status: "offered" });
    pool.sync(engines);
    expect(pool.get(key("api", "f-one"))).toMatchObject({ status: "in_pool", tier: "standard", tierSource: "owner" });
    expect(pool.get(key("api", "f-two"))).toMatchObject({ status: "removed_by_owner" });
    const [rule] = pool.rules();
    pool.patch({ rules: { remove: [rule!.id] } });
    expect(pool.rules()).toEqual([]);
    pool.sync([engine("api", [{ id: "f-one", price: sourced("free", "provider-listed") }, { id: "f-three", price: sourced("free", "provider-listed") }])]);
    expect(pool.get(key("api", "f-one"))).toMatchObject({ status: "in_pool" });
    expect(pool.get(key("api", "f-three"))).toMatchObject({ status: "offered" });
  });

  it("remembers Admit all as a rule for the same engine at the given tier; remembering it again replaces the tier", () => {
    const { pool } = openPool();
    pool.sync([engine("api", [{ id: "f-one", price: sourced("free", "provider-listed") }])]);
    expect(() => pool.patch({ admitAll: { instanceId: "api", remember: {} } })).toThrow(/give the tier the remembered rule admits/);
    expect(pool.rules()).toEqual([]);
    pool.patch({ admitAll: { instanceId: "api", tier: "economy", remember: { priceBasis: "free", priceSource: "provider-listed" } } });
    expect(pool.get(key("api", "f-one"))).toMatchObject({ status: "in_pool" });
    expect(pool.rules()).toEqual([expect.objectContaining({ instanceId: "api", priceBasis: "free", priceSource: "provider-listed", auth: null, tier: "economy" })]);
    pool.sync([engine("api", [{ id: "f-one", price: sourced("free", "provider-listed") }, { id: "f-two", price: sourced("free", "provider-listed") }])]);
    expect(pool.get(key("api", "f-two"))).toMatchObject({ status: "in_pool", tier: "economy" });
    // A metered model the rule does not match waits; admitting it with the
    // same remembered rule replaces that rule's tier instead of adding one.
    pool.sync([engine("api", [{ id: "m-one", price: sourced("metered", "provider-listed") }])]);
    expect(pool.get(key("api", "m-one"))).toMatchObject({ status: "offered" });
    pool.patch({ admitAll: { instanceId: "api", tier: "standard", remember: { priceBasis: "free", priceSource: "provider-listed" } } });
    expect(pool.rules()).toEqual([expect.objectContaining({ tier: "standard" })]);
  });

  it("checks a rule's engine, tier and facts, refuses an unknown rule id, and keeps a tier a rule names", () => {
    const { pool } = openPool();
    const status = (run: () => unknown) => {
      try {
        run();
      } catch (cause) {
        if (cause instanceof PoolEditError) return cause.status;
        throw cause;
      }
      return 200;
    };
    expect(status(() => pool.patch({ rules: { add: [{ instanceId: " ", tier: "economy" }] } }))).toBe(400);
    expect(status(() => pool.patch({ rules: { add: [{ instanceId: "api", tier: "gold" }] } }))).toBe(400);
    expect(status(() => pool.patch({ rules: { add: [{ instanceId: "api", tier: "economy", priceBasis: "cheap" as never }] } }))).toBe(400);
    expect(status(() => pool.patch({ rules: { add: [{ instanceId: "api", tier: "economy", priceSource: "guessed" as never }] } }))).toBe(400);
    expect(status(() => pool.patch({ rules: { add: [{ instanceId: "api", tier: "economy", auth: "maybe" as never }] } }))).toBe(400);
    expect(status(() => pool.patch({ rules: { remove: ["no-such-rule"] } }))).toBe(404);
    expect(pool.rules()).toEqual([]);
    pool.patch({ rules: { add: [{ instanceId: "api", tier: "premium" }] } });
    expect(() => pool.patch({ tiers: ["economy", "standard"] })).toThrow(/admission rules still name premium/);
    expect(pool.tiers()).toEqual(["economy", "standard", "premium"]);
  });

  it("starts an existing install with no rules and its pool as it was", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-pool-rules-migrate-"));
    const old = openHdb({ dataDir, appVersion: "9.9.8", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 33) });
    old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES ('no-login', 'n-one', '', NULL, 'economy', 'suggested', 'free', 'in_pool', 'host', 1, 'seed', 1)`).run();
    const before = old.db.prepare("SELECT * FROM pool_entries").all();
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    expect(hdb.db.prepare("SELECT * FROM pool_entries").all()).toEqual(withPriceColumns(before));
    const pool = createPoolStore(hdb);
    expect(pool.rules()).toEqual([]);
    pool.sync([engine("no-login", [{ id: "n-one", price: free }])]);
    expect(pool.get(key("no-login", "n-one"))).toMatchObject({ status: "in_pool", tier: "economy" });
  });
});

// Prices over time (migration 0036): a beta offered free for a while turns
// paid or leaves its catalog. A rule's admission lasts while the rule
// matches; the owner's own admission stays, and says what changed.
describe("pool entries follow price changes (model facts)", () => {
  const HOUR = 60 * 60 * 1000;
  let clock = Date.UTC(2026, 11, 15);
  const openPoolAt = () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-prices-")), appVersion: "9.9.9" });
    opened.push(hdb);
    return createPoolStore(hdb, () => clock);
  };
  const listedFree = (asOf?: number): ModelPrice => ({ basis: "free", source: "provider-listed", ...(asOf === undefined ? {} : { asOf }) });
  const metered: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };
  const freeRule = { instanceId: "api", priceBasis: "free" as const, priceSource: "provider-listed" as const, tier: "economy" };

  it("admits a free model by rule, and sends it back to offered when it turns paid; free again, the rule admits it again", () => {
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    const [rule] = pool.rules();
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }])]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", tier: "economy", admittedByRule: rule!.id, priceChange: null });
    const before = pool.version();
    const paid = pool.sync([engine("api", [{ id: "beta", price: metered }])]);
    expect(paid.demoted).toEqual([key("api", "beta")]);
    expect(pool.version()).toBe(before + 1);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "offered", admittedByRule: null, tierSource: "suggested", tierBasis: "price", priceChange: null });
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }])]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", tier: "economy", admittedByRule: rule!.id });
  });

  it("keeps a model the owner admitted by hand when it turns paid, and marks the change until the owner acts on it", () => {
    const pool = openPoolAt();
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }, { id: "kept", price: listedFree() }])]);
    pool.patch({ entries: [{ instanceId: "api", model: "beta", status: "in_pool" }, { instanceId: "api", model: "kept", status: "in_pool" }] });
    clock += HOUR;
    const paid = pool.sync([engine("api", [{ id: "beta", price: metered }, { id: "kept", price: { basis: "subscription", source: "provider-listed" } }])]);
    expect(paid.demoted).toEqual([]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", admittedByRule: null, priceChange: { from: "free", to: "metered", at: clock } });
    expect(pool.get(key("api", "kept"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "subscription", at: clock } });
    // A later sync keeps the notice; the owner's tier edit clears it.
    pool.sync([engine("api", [{ id: "beta", price: metered }, { id: "kept", price: { basis: "subscription", source: "provider-listed" } }])]);
    expect(pool.get(key("api", "beta"))?.priceChange).toMatchObject({ to: "metered" });
    pool.patch({ entries: [{ instanceId: "api", model: "beta", tier: "standard" }] });
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", tier: "standard", priceChange: null });
    // Free again: the notice goes, nothing was lost.
    pool.sync([engine("api", [{ id: "beta", price: metered }, { id: "kept", price: listedFree() }])]);
    expect(pool.get(key("api", "kept"))).toMatchObject({ status: "in_pool", priceChange: null });
  });

  it("treats a free price older than a day as unknown: a rule's entry goes back to offered, a hand-admitted one is marked", () => {
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    const catalogAt = clock;
    const engines = () => [engine("api", [{ id: "by-rule", price: listedFree(catalogAt) }, { id: "by-hand", price: listedFree(catalogAt) }])];
    pool.sync([engine("api", [{ id: "by-hand", price: listedFree(catalogAt) }])]);
    pool.patch({ entries: [{ instanceId: "api", model: "by-hand", status: "in_pool" }] });
    pool.sync(engines());
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "in_pool" });
    clock = catalogAt + 23 * HOUR;
    expect(pool.sync(engines()).demoted).toEqual([]);
    clock = catalogAt + 25 * HOUR;
    expect(pool.sync(engines()).demoted).toEqual([key("api", "by-rule")]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "offered", tier: null, tierBasis: "no_price" });
    expect(pool.get(key("api", "by-hand"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "unknown", at: clock } });
  });

  it("never keeps an id in the pool on another model: when its engine says the id now runs another, a rule's entry waits for the owner and a hand-admitted one says so", () => {
    // An alias keeps its id while what it runs moves on (an engine update).
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    const listing = (byRule: string, byHand: string, silent?: string) => engine("api", [
      { id: "alias-rule", price: listedFree(), listedAs: byRule },
      { id: "alias-hand", price: listedFree(), listedAs: byHand },
      { id: "plain", price: listedFree(), ...(silent ? { listedAs: silent } : {}) },
    ]);
    pool.sync([listing("Model 1", "Model 1")]);
    pool.patch({ entries: [{ instanceId: "api", model: "alias-hand", status: "in_pool" }] });
    // First sight records what each id runs, with no notice.
    expect(pool.get(key("api", "alias-rule"))).toMatchObject({ status: "in_pool", modelChange: null });
    expect(pool.get(key("api", "alias-hand"))).toMatchObject({ status: "in_pool", modelChange: null });
    // The same words again change nothing.
    expect(pool.sync([listing("Model 1", "Model 1")]).demoted).toEqual([]);

    const moved = pool.sync([listing("Model 2", "Model 2")]);
    expect(moved.demoted).toEqual([key("api", "alias-rule")]);
    expect(pool.get(key("api", "alias-rule"))).toMatchObject({ status: "offered", admittedByRule: null, modelChange: { from: "Model 1", to: "Model 2" } });
    expect(pool.get(key("api", "alias-hand"))).toMatchObject({ status: "in_pool", modelChange: { from: "Model 1", to: "Model 2" } });
    // The rule still matches the facts, but does not put it back on its own.
    pool.sync([listing("Model 2", "Model 2")]);
    expect(pool.get(key("api", "alias-rule"))).toMatchObject({ status: "offered" });
    // An engine that says nothing of what an id runs moves nothing.
    expect(pool.get(key("api", "plain"))).toMatchObject({ status: "in_pool", modelChange: null });

    // The owner's word clears the notice.
    pool.patch({ entries: [{ instanceId: "api", model: "alias-hand", status: "in_pool" }, { instanceId: "api", model: "alias-rule", status: "in_pool" }] });
    expect(pool.get(key("api", "alias-hand"))).toMatchObject({ status: "in_pool", modelChange: null });
    expect(pool.get(key("api", "alias-rule"))).toMatchObject({ status: "in_pool", modelChange: null });
  });

  it("treats ids a shipped fallback list had, and the engine's own list does not, as models that left the catalog", () => {
    // An engine first served the list Hattera ships (source fallback), then
    // listed its own models with other ids: the shipped ids leave the
    // catalog the usual way, never kept as if listed.
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    const fallback = engine("api", [{ id: "shipped-a", price: listedFree() }, { id: "shipped-b", price: listedFree() }]);
    pool.sync([{ ...fallback, models: { ...fallback.models, source: "fallback" } }]);
    pool.patch({ entries: [{ instanceId: "api", model: "shipped-b", status: "in_pool" }] });
    pool.sync([{ ...fallback, models: { ...fallback.models, source: "fallback" } }]);
    expect(pool.get(key("api", "shipped-a"))).toMatchObject({ status: "in_pool", admittedByRule: expect.any(String) });

    const listed = engine("api", [{ id: "listed-one", price: listedFree() }]);
    const result = pool.sync([{ ...listed, models: { ...listed.models, source: "provider-listed" } }]);
    expect(result.demoted).toEqual([key("api", "shipped-a")]);
    expect(pool.get(key("api", "shipped-a"))).toMatchObject({ status: "offered", admittedByRule: null });
    expect(pool.get(key("api", "shipped-b"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "gone" } });
    // Kept, visible, and not offered by the engine as if listed.
    const entries = pool.list([listed]).entries;
    expect(entries.find((entry) => entry.model === "shipped-b")).toMatchObject({ status: "in_pool", available: false });
    expect(entries.find((entry) => entry.model === "listed-one")).toMatchObject({ available: true });
  });

  it("sends a rule's entry back to offered when its catalog drops the model, marks a hand-admitted one gone, and leaves both alone while the engine lists nothing", () => {
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    pool.sync([engine("api", [{ id: "by-hand", price: listedFree() }])]);
    pool.patch({ entries: [{ instanceId: "api", model: "by-hand", status: "in_pool" }] });
    pool.sync([engine("api", [{ id: "by-rule", price: listedFree() }, { id: "by-hand", price: listedFree() }])]);
    // An engine that has not listed its catalog (or is not ready) says nothing.
    expect(pool.sync([engine("api", [])]).demoted).toEqual([]);
    expect(pool.sync([engine("api", [{ id: "other" }], signedOut)]).demoted).toEqual([]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "in_pool" });
    expect(pool.get(key("api", "by-hand"))).toMatchObject({ priceChange: null });
    const gone = pool.sync([engine("api", [{ id: "other" }])]);
    expect(gone.demoted).toEqual([key("api", "by-rule")]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "offered", admittedByRule: null });
    expect(pool.get(key("api", "by-hand"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "gone" } });
  });

  it("admits a new free model on the next refresh through the owner's rule", () => {
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    pool.sync([engine("api", [{ id: "old", price: metered }])]);
    const later = pool.sync([engine("api", [{ id: "old", price: metered }, { id: "new-beta", price: listedFree(clock) }])]);
    expect(later.added).toEqual([key("api", "new-beta")]);
    expect(pool.get(key("api", "new-beta"))).toMatchObject({ status: "in_pool", tier: "economy", addedReason: "catalog_new", admittedByRule: pool.rules()[0]!.id });
    expect(pool.get(key("api", "old"))).toMatchObject({ status: "offered" });
  });

  it("keeps an entry whose rule the owner removed, as their own: a price change marks it instead", () => {
    const pool = openPoolAt();
    pool.patch({ rules: { add: [freeRule] } });
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }])]);
    pool.patch({ rules: { remove: [pool.rules()[0]!.id] } });
    expect(pool.sync([engine("api", [{ id: "beta", price: metered }])]).demoted).toEqual([]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "metered" } });
  });
});

describe("which model an entry is (one identity)", () => {
  const at = (id: string, more: Partial<Exclude<Model, string>> = {}): Model => ({ id, vendor: MAKER, ...more });
  const alias = (runs: string) => at("alias", { resolvesTo: runs });
  const remove = (key: { instanceId: string; model: string }, scope?: "name" | "model") => ({ entries: [{ ...key, status: "removed_by_owner" as const, ...(scope ? { scope } : {}) }] });
  const admit = (key: { instanceId: string; model: string }, scope?: "name" | "model") => ({ entries: [{ ...key, status: "in_pool" as const, tier: "standard", ...(scope ? { scope } : {}) }] });

  it("a removal from before models were known stays one of a name on an account, for good", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-pool-"));
    const old = openHdb({ dataDir, appVersion: "1.0.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 100) });
    // As the pool store before this change wrote them.
    const add = old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES (?, 'full-1', '', ?, 'premium', 'owner', 'owner', ?, 'host', 1, 'seed', 1)`);
    add.run("acct-a", MAKER, "removed_by_owner");
    add.run("acct-b", MAKER, "in_pool");
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "2.0.0" });
    opened.push(hdb);
    const pool = createPoolStore(hdb, Date.now, { identify: (found, model) => identifyName({ listed: found.models, makers: makersNow, model }) });
    const engines = [engine("acct-a", [at("full-1")]), engine("acct-b", [at("full-1"), alias("full-1")])];
    pool.sync(engines);
    pool.sync(engines);
    expect(pool.get(key("acct-b", "full-1"))).toMatchObject({ status: "in_pool", tier: "premium", identity: { known: true, id: "full-1" } });
    expect(pool.get(key("acct-b", "alias"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("acct-a", "full-1"))).toMatchObject({ status: "removed_by_owner", removal: "name" });
    // The owner may widen it.
    pool.patch(remove(key("acct-a", "full-1"), "model"));
    expect(pool.get(key("acct-b", "full-1"))).toMatchObject({ status: "removed_by_owner", removal: "model", removedAs: key("acct-a", "full-1") });
  });

  it("asks what is meant while the same model is in the pool under another name, and does as told", () => {
    const { pool } = openPool();
    pool.sync([engine("acct-a", [at("full-1")]), engine("acct-b", [alias("full-1"), at("full-2")])]);
    pool.patch({ entries: [key("acct-a", "full-1"), key("acct-b", "alias"), key("acct-b", "full-2")].map((name) => ({ ...name, status: "in_pool" as const, tier: "standard" })) });
    expect(pool.get(key("acct-a", "full-1"))!.sameInPool).toEqual([key("acct-b", "alias")]);
    expect(pool.get(key("acct-b", "full-2"))!.sameInPool).toBeUndefined();
    expect(() => pool.patch(remove(key("acct-a", "full-1")))).toThrow(/also in the pool as alias on acct-b.*scope name.*scope model/);
    pool.patch(remove(key("acct-a", "full-1"), "name"));
    expect(pool.get(key("acct-a", "full-1"))).toMatchObject({ status: "removed_by_owner", removal: "name" });
    expect(pool.get(key("acct-b", "alias"))).toMatchObject({ status: "in_pool" });
    pool.patch(remove(key("acct-a", "full-1"), "model"));
    expect(pool.get(key("acct-b", "alias"))).toMatchObject({ status: "removed_by_owner", removal: "model" });
    expect(pool.get(key("acct-b", "full-2"))).toMatchObject({ status: "in_pool" });
  });

  it("a removed model is out under names that come later too, and neither a rule nor Admit all lets it in", () => {
    const { pool } = openPool();
    const first = [engine("acct-a", [at("full-1")])];
    pool.sync(first);
    pool.patch({ ...remove(key("acct-a", "full-1")), rules: { add: [{ instanceId: "acct-b", tier: "standard" }] } });
    const engines = [...first, engine("acct-b", [alias("full-1"), at("full-2")]), engine("acct-c", [at("full-1"), at("full-2")])];
    pool.sync(engines);
    pool.sync(engines);
    pool.patch({ admitAll: { instanceId: "acct-c", tier: "economy" } });
    for (const name of [key("acct-b", "alias"), key("acct-c", "full-1")]) expect(pool.get(name)).toMatchObject({ status: "removed_by_owner", removedAs: key("acct-a", "full-1") });
    for (const name of [key("acct-b", "full-2"), key("acct-c", "full-2")]) expect(pool.get(name)).toMatchObject({ status: "in_pool" });
  });

  it("letting a name in lets in that name; the model comes back only when the owner says so", () => {
    const { pool } = openPool();
    const engines = [engine("acct-a", [at("full-1")]), engine("acct-b", [at("full-1")]), engine("acct-c", [at("full-1")])];
    pool.sync(engines);
    pool.patch(remove(key("acct-a", "full-1")));
    pool.patch(admit(key("acct-b", "full-1")));
    pool.sync(engines);
    expect(["acct-a", "acct-b", "acct-c"].map((instanceId) => pool.get(key(instanceId, "full-1"))!.status)).toEqual(["removed_by_owner", "in_pool", "removed_by_owner"]);
    pool.patch(admit(key("acct-c", "full-1"), "model"));
    expect(["acct-a", "acct-b", "acct-c"].map((instanceId) => pool.get(key(instanceId, "full-1"))!.status)).toEqual(["offered", "in_pool", "in_pool"]);
  });

  it("restoring an alias that has moved does not take back the no to the model it was given for", () => {
    const { pool } = openPool();
    const engines = (runs: string) => [engine("acct-a", [alias(runs)]), engine("acct-b", [at("full-1"), at("full-2")])];
    pool.sync(engines("full-1"));
    pool.patch(remove(key("acct-a", "alias")));
    pool.sync(engines("full-2"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "removed_by_owner", removal: "name" });
    pool.patch(admit(key("acct-a", "alias")));
    pool.sync(engines("full-2"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "in_pool" });
    expect(pool.get(key("acct-b", "full-1"))).toMatchObject({ status: "removed_by_owner" });
    expect(pool.get(key("acct-b", "full-2"))).toMatchObject({ status: "offered" });
    // A name let in for one model is not let in for the next refused one.
    pool.sync(engines("full-1"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "removed_by_owner", removal: "model" });
  });

  it("a no given before the catalog lists the model holds once it lists it under a dated id, and while it cannot tell", () => {
    const { pool } = openPool();
    const engines = [engine("acct-a", [alias("new-3")]), engine("acct-b", [alias("new-3")])];
    pool.sync(engines);
    pool.patch(remove(key("acct-a", "alias")));
    expect(pool.get(key("acct-b", "alias"))).toMatchObject({ status: "removed_by_owner" });
    makersNow = catalogOf(...FULL, { id: "new-3", name: "Model 3 (latest)", released: "2026-03-01" }, { id: "new-3-20260301", name: "Model 3", released: "2026-03-01" });
    pool.sync([...engines, engine("acct-c", [at("new-3-20260301")])]);
    for (const name of [key("acct-b", "alias"), key("acct-c", "new-3-20260301")]) expect(pool.get(name)).toMatchObject({ status: "removed_by_owner", removal: "model", identity: { id: "new-3-20260301" } });
    // The engine stops saying what the alias runs, in other words.
    pool.sync([engine("acct-b", [at("alias", { listedAs: "One" })])]);
    pool.sync([engine("acct-b", [at("alias", { listedAs: "Two" })])]);
    expect(pool.get(key("acct-b", "alias"))).toMatchObject({ status: "removed_by_owner", identity: { known: false } });
  });

  it("a removal where the model is not known is of the name", () => {
    const { pool } = openPool();
    pool.sync([engine("acct-a", [{ id: "full-1", vendor: "a-reseller" }]), engine("acct-b", [at("full-1")])]);
    pool.patch(remove(key("acct-a", "full-1")));
    expect(pool.get(key("acct-a", "full-1"))).toMatchObject({ status: "removed_by_owner", removal: "name", identity: { known: false, why: "maker-unknown" } });
    expect(pool.get(key("acct-b", "full-1"))).toMatchObject({ status: "offered" });
    expect(() => pool.patch(remove(key("acct-a", "full-1"), "model"))).toThrow(/not known which model/);
  });

  it("asks the owner when the engine's listing gives another id for a name, also one nobody lists yet and worded the same", () => {
    const { pool } = openPool();
    const listing = (runs: string | undefined, listedAs = "Default") => [engine("acct-a", [at("alias", { listedAs, ...(runs ? { resolvesTo: runs } : {}) })])];
    pool.patch({ rules: { add: [{ instanceId: "acct-a", tier: "standard" }] } });
    pool.sync(listing("full-1"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "in_pool", modelChange: null });
    // A listing that does not say changes nothing.
    pool.sync(listing(undefined));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "in_pool", modelChange: null, identity: { id: "full-1" } });
    pool.sync(listing("new-3"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "offered", modelChange: { from: "full-1", to: "new-3" } });
    pool.patch({ entries: [{ ...key("acct-a", "alias"), status: "in_pool", tier: "premium" }] });
    // The catalog learns the id: the name has not moved.
    makersNow = catalogOf(...FULL, { id: "new-3", name: "Model 3", released: "2026-03-01" });
    pool.sync(listing("new-3"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "in_pool", tier: "premium", modelChange: null });
    // The maker gives the id to a newer model.
    makersNow = catalogOf(...FULL, { id: "new-3", name: "Model 3.1", released: "2026-05-01" });
    pool.sync(listing("new-3"));
    expect(pool.get(key("acct-a", "alias"))).toMatchObject({ status: "in_pool", modelChange: { from: "model 3 (2026-03-01)", to: "model 3.1 (2026-05-01)" } });
  });

  it("keeps the tier the owner set on an entry a rule admitted, when its price changes and when it leaves and comes back", () => {
    const { pool } = openPool();
    pool.patch({ rules: { add: [{ instanceId: "acct-a", tier: "economy", priceBasis: "free" }] } });
    const listed = (price?: ModelPrice) => [engine("acct-a", [{ id: "m", ...(price ? { price } : {}) }, "other"])];
    pool.sync(listed(free));
    pool.patch({ entries: [{ ...key("acct-a", "m"), tier: "premium" }] });
    pool.sync(listed({ basis: "metered", usdPerMTok: { input: 1, output: 1 }, source: "provider-listed" }));
    expect(pool.get(key("acct-a", "m"))).toMatchObject({ status: "offered", tier: "premium", tierSource: "owner" });
    pool.sync([engine("acct-a", ["other"])]);
    pool.sync(listed(free));
    expect(pool.get(key("acct-a", "m"))).toMatchObject({ status: "in_pool", tier: "premium" });
  });
});
