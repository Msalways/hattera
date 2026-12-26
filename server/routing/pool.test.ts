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
import { identifyName } from "./model-identity.ts";
import { createPoolStore, PoolEditError, type PoolStore } from "./pool.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function openPool(): { hdb: Hdb; pool: PoolStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, pool: createPoolStore(hdb) };
}

type Model = string | { id: string; price?: ModelPrice; provider?: string; vendor?: string; auth?: ModelAuth; listedAs?: string; resolvesTo?: string };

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
  identity_json: null, resolves_to: null,
}));

/** The rows without where levels put them (0103, 0104), which levels.test.ts,
 * pool-levels.test.ts and level-upkeep.test.ts are about. */
const withoutLevels = (rows: readonly object[]) => rows.map((row) => {
  const { level: _level, position: _position, placed_by: _by, is_new: _new, older_than: _older, same_as: _same, own_choice: _own, owner_level: _hand, resolves_at: _at, removed_as: _no, ...rest } = row as Record<string, unknown>;
  return rest;
});

describe("model pool (P1-05)", () => {
  it("lists every model of every ready engine; free or not, none has to be admitted (model facts)", () => {
    const { pool } = openPool();
    const engines = fixture();
    const result = pool.sync(engines);
    expect(result.added).toHaveLength(7);
    const { entries, version } = pool.list(engines);
    expect(version).toBe(1);
    expect(entries).toHaveLength(7);
    for (const entry of entries) expect(entry).toMatchObject({ status: "offered", addedReason: "seed", available: true, place: "host" });
    expect(entries.filter((entry) => entry.instanceId === "no-login").map((entry) => entry.whyNot)).toEqual([null, null]);
  });

  it("stores how many candidates the lead reads, 12 until the owner says, 1 to 50 (S1)", () => {
    const { pool } = openPool();
    expect(pool.list([]).leadListCap).toBe(12);
    pool.patch({ leadListCap: 20 });
    expect(pool.leadListCap()).toBe(20);
    for (const cap of [0, 51, 2.5]) expect(() => pool.patch({ leadListCap: cap })).toThrow(/1 to 50/);
  });

  it("keeps every entry of an existing install as it was across the admission migration; models found later are offered", () => {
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
    expect(withoutLevels(hdb.db.prepare("SELECT * FROM pool_entries ORDER BY model").all())).toEqual(withPriceColumns(before));
    expect(hdb.db.prepare("SELECT model, status, tier FROM pool_entries ORDER BY model").all()).toEqual([
      { model: "a-one", status: "in_pool", tier: "standard" }, { model: "a-two", status: "removed_by_owner", tier: "standard" }, { model: "n-one", status: "in_pool", tier: "economy" },
    ]);
    const pool = createPoolStore(hdb);
    pool.sync([engine("account-a", ["a-one", "a-two", "a-three"]), engine("no-login", [{ id: "n-one", price: free }, { id: "n-two", price: free }])]);
    expect(pool.get(key("account-a", "a-one"))).toMatchObject({ status: "in_pool" });
    expect(pool.get(key("account-a", "a-three"))).toMatchObject({ status: "offered", addedReason: "catalog_new" });
    expect(pool.get(key("no-login", "n-two"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("no-login", "n-one"))).toMatchObject({ status: "in_pool" });
    // What was stored of the tiers stays, and nothing writes it any more.
    expect(hdb.db.prepare("SELECT model, tier FROM pool_entries ORDER BY model").all()).toEqual([
      { model: "a-one", tier: "standard" }, { model: "a-three", tier: null }, { model: "a-two", tier: "standard" }, { model: "n-one", tier: "economy" }, { model: "n-two", tier: null },
    ]);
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

  it("refuses an entry it does not have and a level that is none", () => {
    const { pool } = openPool();
    pool.sync(fixture());
    const status = (work: () => unknown) => {
      try {
        work();
      } catch (caught) {
        return (caught as PoolEditError).status;
      }
      throw new Error("expected a refusal");
    };
    expect(status(() => pool.patch({ entries: [{ instanceId: "account-a", model: "nope" }] }))).toBe(404);
    expect(status(() => pool.patch({ entries: [{ instanceId: "account-a", model: "a-one", level: "gold" as never }] }))).toBe(400);
    expect(pool.version()).toBe(1);
  });

  it("starts an existing install with its pool as it was", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-pool-rules-migrate-"));
    const old = openHdb({ dataDir, appVersion: "9.9.8", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 33) });
    old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES ('no-login', 'n-one', '', NULL, 'economy', 'suggested', 'free', 'in_pool', 'host', 1, 'seed', 1)`).run();
    const before = old.db.prepare("SELECT * FROM pool_entries").all();
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    expect(withoutLevels(hdb.db.prepare("SELECT * FROM pool_entries").all())).toEqual(withPriceColumns(before));
    const pool = createPoolStore(hdb);
    pool.sync([engine("no-login", [{ id: "n-one", price: free }])]);
    expect(pool.get(key("no-login", "n-one"))).toMatchObject({ status: "in_pool" });
  });
});

// Prices over time (migration 0036): a beta offered free for a while turns
// paid or leaves its catalog. What a rule from before levels had let in
// counts as admitted while that rule matches; a model in use says what
// changed.
describe("pool entries follow price changes (model facts)", () => {
  const HOUR = 60 * 60 * 1000;
  let clock = Date.UTC(2026, 11, 15);
  const openPoolAt = () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-prices-")), appVersion: "9.9.9" });
    opened.push(hdb);
    return { hdb, pool: createPoolStore(hdb, () => clock) };
  };
  /** What an install from before levels holds: a rule for free models, and the
   * models it had let in. */
  const admitted = (hdb: Hdb, ...models: string[]) => {
    hdb.db.prepare("INSERT OR IGNORE INTO pool_admission_rules (id, instance_id, price_basis, price_source, tier, created_at) VALUES ('r', 'api', 'free', 'provider-listed', 'economy', 1)").run();
    for (const model of models) hdb.db.prepare("UPDATE pool_entries SET status = 'in_pool', tier = 'economy', tier_source = 'owner', tier_basis = 'owner', admitted_by_rule = 'r' WHERE instance_id = 'api' AND model = ?").run(model);
  };
  const place = (pool: PoolStore, model: string) => pool.patch({ entries: [{ instanceId: "api", model, level: "normal" }] });
  const byRule = (hdb: Hdb, model: string) => (hdb.db.prepare("SELECT admitted_by_rule AS rule FROM pool_entries WHERE model = ?").get(model) as { rule: string | null }).rule;
  const listedFree = (asOf?: number): ModelPrice => ({ basis: "free", source: "provider-listed", ...(asOf === undefined ? {} : { asOf }) });
  const metered: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };

  it("what a stored rule had let in stops counting as admitted when it turns paid, and says so when it is in use; no rule admits anything again", () => {
    const { hdb, pool } = openPoolAt();
    const at = (price: ModelPrice) => [engine("api", [{ id: "beta", price }, { id: "placed", price }])];
    pool.sync(at(listedFree()));
    admitted(hdb, "beta", "placed");
    place(pool, "placed");
    expect(pool.sync(at(listedFree())).demoted).toEqual([]);
    const before = pool.version();
    clock += HOUR;
    const paid = pool.sync(at(metered));
    expect(paid.demoted).toEqual([key("api", "beta"), key("api", "placed")]);
    expect(pool.version()).toBe(before + 1);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "offered", priceChange: null });
    expect(pool.get(key("api", "placed"))).toMatchObject({ status: "offered", priceChange: { from: "free", to: "metered", at: clock } });
    expect(byRule(hdb, "beta")).toBeNull();
    pool.sync(at(listedFree()));
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("api", "placed"))).toMatchObject({ priceChange: null });
    expect(pool.sync([engine("api", [{ id: "beta", price: listedFree() }, { id: "new-beta", price: listedFree() }])]).added).toEqual([key("api", "new-beta")]);
    expect(pool.get(key("api", "new-beta"))).toMatchObject({ status: "offered", addedReason: "catalog_new" });
  });

  it("a model in use that turns paid keeps its place, and is marked until the owner acts on it", () => {
    const { pool } = openPoolAt();
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }, { id: "kept", price: listedFree() }, { id: "unused", price: listedFree() }])]);
    for (const model of ["beta", "kept"]) place(pool, model);
    clock += HOUR;
    const paid = [engine("api", [{ id: "beta", price: metered }, { id: "kept", price: { basis: "subscription", source: "provider-listed" } }, { id: "unused", price: metered }])];
    expect(pool.sync(paid).demoted).toEqual([]);
    expect(pool.list(paid).groups.normal.map(({ model }) => model)).toEqual(["beta", "kept"]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ priceChange: { from: "free", to: "metered", at: clock } });
    expect(pool.get(key("api", "kept"))).toMatchObject({ priceChange: { from: "free", to: "subscription", at: clock } });
    expect(pool.get(key("api", "unused"))).toMatchObject({ priceChange: null });
    // A later sync keeps the notice; the owner's word clears it.
    pool.sync(paid);
    expect(pool.get(key("api", "beta"))?.priceChange).toMatchObject({ to: "metered" });
    pool.patch({ entries: [{ instanceId: "api", model: "beta", status: "in_pool" }] });
    expect(pool.get(key("api", "beta"))).toMatchObject({ priceChange: null });
    // Free again: the notice goes, nothing was lost.
    pool.sync([engine("api", [{ id: "beta", price: metered }, { id: "kept", price: listedFree() }])]);
    expect(pool.get(key("api", "kept"))).toMatchObject({ priceChange: null });
  });

  it("treats a free price older than a day as unknown", () => {
    const { hdb, pool } = openPoolAt();
    const catalogAt = clock;
    const engines = [engine("api", [{ id: "by-rule", price: listedFree(catalogAt) }, { id: "placed", price: listedFree(catalogAt) }])];
    pool.sync(engines);
    admitted(hdb, "by-rule");
    place(pool, "placed");
    clock = catalogAt + 23 * HOUR;
    expect(pool.sync(engines).demoted).toEqual([]);
    clock = catalogAt + 25 * HOUR;
    expect(pool.sync(engines).demoted).toEqual([key("api", "by-rule")]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("api", "placed"))).toMatchObject({ priceChange: { from: "free", to: "unknown", at: clock } });
  });

  it("an id in use is never silently on another model: when its engine says the id now runs another, the entry says so", () => {
    // An alias keeps its id while what it runs moves on (an engine update).
    const { hdb, pool } = openPoolAt();
    const listing = (words: string) => [engine("api", [
      { id: "alias-rule", price: listedFree(), listedAs: words }, { id: "alias-placed", price: listedFree(), listedAs: words },
      { id: "alias-unused", price: listedFree(), listedAs: words }, { id: "plain", price: listedFree() },
    ])];
    pool.sync(listing("Model 1"));
    admitted(hdb, "alias-rule");
    for (const model of ["alias-placed", "plain"]) place(pool, model);
    // First sight records what each id runs, with no notice; the same words
    // again change nothing.
    expect(pool.sync(listing("Model 1")).demoted).toEqual([]);
    expect(pool.get(key("api", "alias-placed"))).toMatchObject({ modelChange: null });
    const change = { from: "Model 1", to: "Model 2" };
    expect(pool.sync(listing("Model 2")).demoted).toEqual([key("api", "alias-rule")]);
    expect(pool.get(key("api", "alias-rule"))).toMatchObject({ status: "offered", modelChange: change });
    expect(pool.get(key("api", "alias-placed"))).toMatchObject({ modelChange: change });
    expect(pool.get(key("api", "alias-unused"))).toMatchObject({ modelChange: null });
    // An engine that says nothing of what an id runs moves nothing.
    expect(pool.get(key("api", "plain"))).toMatchObject({ modelChange: null });
    // The owner's word clears the notice.
    pool.patch({ entries: [{ instanceId: "api", model: "alias-placed", status: "in_pool" }] });
    expect(pool.get(key("api", "alias-placed"))).toMatchObject({ modelChange: null });
  });

  it("treats ids a shipped fallback list had, and the engine's own list does not, as models that left the catalog", () => {
    // An engine first served the list Hattera ships (source fallback), then
    // listed its own models with other ids: the shipped ids leave the
    // catalog the usual way, never kept as if listed.
    const { hdb, pool } = openPoolAt();
    const shipped = engine("api", [{ id: "shipped-a", price: listedFree() }, { id: "shipped-b", price: listedFree() }]);
    const fallback = { ...shipped, models: { ...shipped.models, source: "fallback" as const } };
    pool.sync([fallback]);
    admitted(hdb, "shipped-a");
    place(pool, "shipped-b");
    expect(pool.sync([fallback]).demoted).toEqual([]);

    const listed = engine("api", [{ id: "listed-one", price: listedFree() }]);
    const result = pool.sync([{ ...listed, models: { ...listed.models, source: "provider-listed" } }]);
    expect(result.demoted).toEqual([key("api", "shipped-a")]);
    expect(pool.get(key("api", "shipped-a"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("api", "shipped-b"))).toMatchObject({ priceChange: { from: "free", to: "gone" } });
    // Kept, visible, and not offered by the engine as if listed.
    const entries = pool.list([listed]).entries;
    expect(entries.find((entry) => entry.model === "shipped-b")).toMatchObject({ available: false });
    expect(entries.find((entry) => entry.model === "listed-one")).toMatchObject({ available: true });
  });

  it("a catalog that drops a model marks one in use as gone, and an engine that lists nothing says nothing", () => {
    const { hdb, pool } = openPoolAt();
    pool.sync([engine("api", [{ id: "by-rule", price: listedFree() }, { id: "placed", price: listedFree() }])]);
    admitted(hdb, "by-rule");
    place(pool, "placed");
    // An engine that has not listed its catalog (or is not ready) says nothing.
    expect(pool.sync([engine("api", [])]).demoted).toEqual([]);
    expect(pool.sync([engine("api", [{ id: "other" }], signedOut)]).demoted).toEqual([]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "in_pool" });
    expect(pool.get(key("api", "placed"))).toMatchObject({ priceChange: null });
    expect(pool.sync([engine("api", [{ id: "other" }])]).demoted).toEqual([key("api", "by-rule")]);
    expect(pool.get(key("api", "by-rule"))).toMatchObject({ status: "offered" });
    expect(pool.get(key("api", "placed"))).toMatchObject({ priceChange: { from: "free", to: "gone" } });
  });

  it("an admitted entry whose rule is gone is the owner's own: a price change marks it", () => {
    const { hdb, pool } = openPoolAt();
    pool.sync([engine("api", [{ id: "beta", price: listedFree() }])]);
    admitted(hdb, "beta");
    hdb.db.prepare("DELETE FROM pool_admission_rules").run();
    expect(pool.sync([engine("api", [{ id: "beta", price: metered }])]).demoted).toEqual([]);
    expect(pool.get(key("api", "beta"))).toMatchObject({ status: "in_pool", priceChange: { from: "free", to: "metered" } });
  });
});

// Which model an entry is decides which name it is listed by and where it
// may stand in the levels (pool-names.test.ts, level-upkeep.test.ts), and
// nothing else. A pool that says it and one that does not go through the same
// owner's edits and syncs, and have to agree on what is stored of every
// name at every step: its status, price and model changes.
describe("which model an entry is changes nothing about the entry", () => {
  const MAKER = [...MAKERS.keys()][0]!;
  const catalogOf = (names: Record<string, [name: string, released: string]>) => makerIndex({ [MAKER]: { id: MAKER, name: MAKER, env: [], models: Object.fromEntries(Object.entries(names).map(([id, [name, released]]) => [id, {
    id, name, tool_call: true as const, reasoning: false, attachment: false, modalities: { input: ["text"] }, release_date: released,
  }])) } });
  const listed = catalogOf({ "full-1": ["Model 1", "2026-01-01"], "full-2": ["Model 2", "2026-02-01"] });
  /** A refresh that corrects a name and a date. */
  const corrected = catalogOf({ "full-1": ["Model One", "2026-01-02"], "full-2": ["Model 2", "2026-02-03"] });
  const at = (id: string, more: Partial<Exclude<Model, string>> = {}): Model => ({ id, vendor: MAKER, ...more });
  const paid: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };
  /** Every stored fact of every name but the information itself. */
  const facts = (pool: PoolStore, engines: SelectableInstance[]) => {
    const { groups, groupsBy } = pool.list(engines);
    const entries = engines.flatMap((found) => found.models.options.map((option) => pool.get(key(found.instanceId, option.id))!));
    return { groups, groupsBy, entries: entries.map(({ identity: _identity, resolvesTo: _resolvesTo, addedAt: _addedAt, updatedAt: _updatedAt, ...entry }) => entry) };
  };

  it("statuses, levels, notices and versions are those of a pool that knows no model, through removals, a moved alias and a corrected catalog", () => {
    let clock = 1_000;
    let makers = listed;
    const databases: Hdb[] = [];
    const made = [true, false].map((says) => {
      const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-")), appVersion: "9.9.9" });
      opened.push(hdb);
      databases.push(hdb);
      return createPoolStore(hdb, () => clock, says ? { identify: (found, model) => identifyName({ listed: found.models, makers, model }) } : {});
    });
    const [says, plain] = made as [PoolStore, PoolStore];
    const steps: string[] = [];
    const step = (name: string, act: (pool: PoolStore) => unknown, engines: SelectableInstance[]) => {
      clock += 1_000;
      // The version moves when a name's listing does.
      const [left, right] = made.map((pool) => JSON.stringify(act(pool), (name_, value: unknown) => (name_ === "version" || typeof value === "number" ? undefined : value)));
      expect(left, name).toBe(right);
      expect(facts(says, engines), name).toEqual(facts(plain, engines));
      steps.push(name);
    };
    const sync = (name: string, engines: SelectableInstance[]) => step(name, (pool) => pool.sync(engines), engines);
    const engines = (alias: Partial<Exclude<Model, string>>, price: ModelPrice = free, aliasByRule = alias) => [
      engine("acct-a", [at("full-1"), at("full-2"), at("alias", { price: paid, ...alias })]),
      // Admitted by a rule of before: the same two models, one also behind an alias.
      engine("acct-b", [at("full-1", { price }), at("alias", { price: free, ...aliasByRule })]),
      engine("reseller", [{ id: "full-1", vendor: "a-reseller", price: paid }]),
    ];
    // The owner acts on the alias before anybody knows what it runs: a name
    // known to be a listed model is that model's entry (pool-names.test.ts).
    const first = engines({ listedAs: "One" }, free, { listedAs: "One", resolvesTo: "full-1" });
    const said = engines({ listedAs: "One", resolvesTo: "full-1" });
    sync("first sync", first);
    step("the owner's edits", (pool) => pool.patch({
      entries: [{ ...key("acct-a", "full-1"), status: "removed_by_owner" }, { ...key("acct-a", "full-2"), level: "hard" }, { ...key("acct-a", "alias"), level: "normal" }, { ...key("reseller", "full-1"), level: "normal" }],
    }), first);
    for (const { db } of databases) {
      db.exec("INSERT INTO pool_admission_rules (id, instance_id, price_basis, tier, created_at) VALUES ('r', 'acct-b', 'free', 'economy', 1)");
      db.exec("UPDATE pool_entries SET status = 'in_pool', tier = 'economy', tier_source = 'owner', tier_basis = 'owner', admitted_by_rule = 'r' WHERE instance_id = 'acct-b'");
      // And one the owner had admitted by hand.
      db.exec("UPDATE pool_entries SET status = 'in_pool', tier = 'premium', tier_source = 'owner', tier_basis = 'owner' WHERE instance_id = 'acct-a' AND model = 'alias'");
    }
    sync("a rule of before holds", said);
    // The case of the re-check: only the catalog changes.
    makers = corrected;
    sync("a corrected name and date", said);
    sync("again", said);
    expect(says.get(key("acct-b", "full-1"))).toMatchObject({ status: "in_pool", modelChange: null, identity: { known: true, name: "model one", released: "2026-01-02" } });
    // Another model behind the alias, worded the same: main says nothing.
    const moved = engines({ listedAs: "One", resolvesTo: "full-2" });
    sync("an alias moves in silence", moved);
    expect(says.get(key("acct-b", "alias"))).toMatchObject({ status: "in_pool", modelChange: null, resolvesTo: "full-2", identity: { id: "full-2" } });
    sync("a listing that says nothing", engines({}));
    expect(says.get(key("acct-b", "alias"))).toMatchObject({ resolvesTo: "full-2", identity: { id: "full-2" } });
    sync("an alias moves in words", engines({ listedAs: "Two", resolvesTo: "full-2" }));
    expect(says.get(key("acct-b", "alias"))).toMatchObject({ status: "offered", modelChange: { from: "One", to: "Two" } });
    sync("words that say no model", engines({ listedAs: "Three" }));
    expect(says.get(key("acct-a", "alias"))).toMatchObject({ modelChange: { to: "Three" }, identity: { known: false } });
    step("Keep", (pool) => pool.patch({ entries: [{ ...key("acct-a", "alias"), status: "in_pool" }] }), moved);
    sync("a price leaves the rule", engines({ listedAs: "Three" }, paid));
    sync("and comes back", engines({ listedAs: "Three" }));
    step("the owner restores", (pool) => pool.patch({ entries: [{ ...key("acct-a", "full-1"), status: "in_pool", level: "easy" }] }), moved);
    expect(steps).toHaveLength(13);
  });

  it("an existing pool is as it was after the upgrade and the syncs that follow", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-pool-"));
    const engines = [engine("acct-a", [at("full-1", { price: free }), at("alias", { price: paid, listedAs: "One", resolvesTo: "full-1" })]), engine("acct-b", [at("full-1", { price: free }), at("full-2")])];
    const old = openHdb({ dataDir, appVersion: "1.0.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 100) });
    // The rows main's store writes: a removal, a hand-admitted alias, one a
    // rule admitted and one offered.
    old.db.prepare("INSERT INTO pool_admission_rules (id, instance_id, price_basis, tier, created_at) VALUES ('r', 'acct-b', 'free', 'economy', 1)").run();
    const add = old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at, admitted_by_rule, listed_free, listed_as)
      VALUES (?, ?, '', ?, ?, ?, ?, ?, 'host', 1, 'seed', 1, ?, ?, ?)`);
    add.run("acct-a", "alias", MAKER, "premium", "owner", "owner", "in_pool", null, 0, "One");
    add.run("acct-a", "full-1", MAKER, "economy", "suggested", "free", "removed_by_owner", null, 1, null);
    add.run("acct-b", "full-1", MAKER, "economy", "owner", "owner", "in_pool", "r", 1, null);
    add.run("acct-b", "full-2", MAKER, null, "suggested", "no_price", "offered", null, 0, null);
    const before = old.db.prepare("SELECT * FROM pool_entries ORDER BY instance_id, model").all().map((row) => ({ ...row }));
    // Moved once, by the removal that takes the alias of the same model with it, and then no more.
    const version = { version: Number((old.db.prepare("SELECT version FROM pool_meta").get() as { version: number }).version) + 1 };
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "2.0.0" });
    opened.push(hdb);
    for (const makers of [listed, listed, corrected, corrected]) {
      createPoolStore(hdb, Date.now, { identify: (found, model) => identifyName({ listed: found.models, makers, model }) }).sync(engines);
      const now = withoutLevels(hdb.db.prepare("SELECT * FROM pool_entries ORDER BY instance_id, model").all()).map(({ identity_json: _identity, resolves_to: _runs, ...row }) => row);
      expect(now).toEqual(before);
      expect(hdb.db.prepare("SELECT version FROM pool_meta").get()).toEqual(version);
    }
  });
});
