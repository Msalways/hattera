// A2: vendor neutrality (invariant 16) and verifier diversity (P1-13) fire
// once the engines' catalogs report vendors, and stay off for entries whose
// vendor is unknown until the owner sets one. End to end over the real pool
// store in a temporary hattera.db: fixture catalogs (neutral names) are
// synced into the pool, and the router reads the pool as listed.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { ModelPrice, RolePolicy } from "../../shared/routing.ts";
import { engineCapability } from "./capabilities.ts";
import { requesterVendorOf } from "./lead-routing.ts";
import { saveLevels } from "../testing/pool-admission.ts";
import { createPoolStore, type PoolStore } from "./pool.ts";
import { candidates, catalogModelFacts, decide, UNKNOWN_HEADROOM, type RelatedRun, type RouterWorld } from "./router.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const metered = (cost: number): ModelPrice => ({ basis: "metered", usdPerMTok: { input: cost, output: cost }, source: "provider-listed" });

/** One engine per account; `vendor` is what its catalog reports, if anything. */
function engine(instanceId: string, model: string, cost: number, vendor?: string): SelectableInstance {
  return {
    instanceId,
    driverKind: `${instanceId}-driver`,
    snapshot: { state: "available", authenticated: true, billing: "subscription" },
    models: { default: model, options: [{ id: model, label: model, price: metered(cost), ...(vendor ? { vendor } : {}) }] },
  };
}

/** The lead runs on `lead-acct`; `same-acct` is another account of the lead's
 * vendor, dearer than `other-acct` of another vendor. */
const catalogs = (reportVendors: boolean) => [
  engine("lead-acct", "lead-model", 3, reportVendors ? "vendor-lead" : undefined),
  engine("same-acct", "same-model", 2, reportVendors ? "vendor-lead" : undefined),
  engine("other-acct", "other-model", 1, reportVendors ? "vendor-other" : undefined),
];

function openPool(engines: SelectableInstance[]): PoolStore {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-vendor-routing-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const pool = createPoolStore(hdb);
  pool.sync(engines);
  // One level for all, the other vendor first.
  saveLevels(pool, engines, { normal: ["other-acct", "lead-acct", "same-acct"].map((id) => [id, engines.find((one) => one.instanceId === id)!.models.default] as const) });
  return pool;
}

function worldOf(pool: PoolStore, engines: SelectableInstance[]): RouterWorld {
  pool.sync(engines);
  return {
    pool: pool.list(engines),
    engines: engines.map((candidate) => engineCapability(candidate, { sessionModelSwitch: "in-session" })),
    models: catalogModelFacts(engines),
    quota: UNKNOWN_HEADROOM,
    now: 1_800_000_000_000,
  };
}

const role = (roleId: string, overrides: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId, defaultTier: "standard", writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], required: {},
  bots: [], botsSource: "none", source: "seed", updatedAt: 1, ...overrides,
});

const LEAD_SELECTION = { instanceId: "lead-acct", model: "lead-model" };
const SAME_VENDOR_PICK = { instanceId: "same-acct", model: "same-model", variant: "" };

/** The lead picks another account of its own vendor over an entry of another
 * vendor that stands before it. */
function leadPicksOwnVendor(world: RouterWorld, reason = "") {
  return decide(world, {
    role: role("builder"),
    requestedBy: { kind: "lead", botId: "chief" },
    requesterVendor: requesterVendorOf(world.pool, LEAD_SELECTION),
    pick: SAME_VENDOR_PICK,
    reason,
  });
}

/** The builder ran on the lead's vendor; the verifier must differ by vendor. */
function verifierAfterBuilder(world: RouterWorld) {
  const builder: RelatedRun = { roleId: "builder", ...LEAD_SELECTION, vendor: requesterVendorOf(world.pool, LEAD_SELECTION) };
  const verifier = role("verifier", { diversity: [{ differentFrom: "builder", level: "vendor", required: true }] });
  return candidates(world, verifier, {}, { related: [builder] });
}

describe("vendor neutrality and verifier diversity with engine-reported vendors (A2)", () => {
  it("vendor neutrality asks the lead for a reason once catalogs report vendors", () => {
    const engines = catalogs(true);
    const world = worldOf(openPool(engines), engines);
    expect(world.pool.entries.map((entry) => [entry.instanceId, entry.vendor, entry.vendorSource])).toEqual([
      ["lead-acct", "vendor-lead", "engine"], ["same-acct", "vendor-lead", "engine"], ["other-acct", "vendor-other", "engine"],
    ]);
    const decided = leadPicksOwnVendor(world);
    expect(decided).toMatchObject({ ok: false, code: "reason-required" });
    expect(!decided.ok && decided.error).toContain("own vendor");
    // With a reason the pick stands, and the decision records why it needed one.
    expect(leadPicksOwnVendor(world, "this account holds the slice's cache")).toMatchObject({ ok: true, decision: { concerns: ["override", "own-vendor"] } });
  });

  it("verifier diversity excludes the builder's vendor once catalogs report vendors", () => {
    const engines = catalogs(true);
    const list = verifierAfterBuilder(worldOf(openPool(engines), engines));
    expect(list.candidates.map((candidate) => candidate.key.instanceId)).toEqual(["other-acct"]);
    expect(list.excluded.map((excluded) => [excluded.key.instanceId, excluded.code]).sort()).toEqual([["lead-acct", "diversity"], ["same-acct", "diversity"]]);
  });

  it("neither rule applies while every vendor is unknown", () => {
    const engines = catalogs(false);
    const world = worldOf(openPool(engines), engines);
    expect(world.pool.entries.every((entry) => entry.vendor === null)).toBe(true);
    // Still an override that needs a reason, but no own-vendor concern.
    const unreasoned = leadPicksOwnVendor(world);
    expect(!unreasoned.ok && unreasoned.error).not.toContain("own vendor");
    expect(leadPicksOwnVendor(world, "this account holds the slice's cache")).toMatchObject({ ok: true, decision: { concerns: ["override"] } });
    expect(verifierAfterBuilder(world).excluded).toEqual([]);
  });

  it("the owner's vendors make both rules fire for engines that report none, and survive a refresh", () => {
    const engines = catalogs(false);
    const pool = openPool(engines);
    pool.patch({ entries: [
      { ...LEAD_SELECTION, vendor: "vendor-lead" },
      { instanceId: "same-acct", model: "same-model", vendor: "vendor-lead" },
      { instanceId: "other-acct", model: "other-model", vendor: "vendor-other" },
    ] });
    const world = worldOf(pool, engines);
    expect(world.pool.entries.every((entry) => entry.vendorSource === "owner")).toBe(true);
    expect(leadPicksOwnVendor(world)).toMatchObject({ ok: false, code: "reason-required" });
    expect(verifierAfterBuilder(world).candidates.map((candidate) => candidate.key.instanceId)).toEqual(["other-acct"]);
  });
});
