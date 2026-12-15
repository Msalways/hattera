// The model pool (P1-05): every selection the owner can route to, listed from
// every ready engine's catalog (owner decision 16: signed-in accounts and
// engines that need no login), with an owner-editable cost tier.
//
// Rules:
// - A sync lists each model a ready engine offers that the pool has never
//   seen: `seed` for an engine with no entries yet, `catalog_new` for a new
//   model of a known engine. An entry the owner removed stays removed.
// - Admission (model facts): price never decides trust. Every new model is
//   `offered` until the owner admits it, one by one, every offered model of
//   an engine at once, or through an admission rule they wrote: a rule names
//   an engine instance, a tier, and generic facts (price basis, the price's
//   source, sign-in need) a model must match. On every sync an offered model
//   that matches a rule joins at the rule's tier. No rule is built in, and a
//   rule never names a model or a provider. Removing a rule takes nothing out
//   of the pool. Migrations 0030 and 0033 kept every entry an install had.
// - Nothing is ever deleted. A model that leaves its catalog, or whose
//   engine stops being ready, stays in the pool and reads as unavailable.
// - A suggested tier comes from catalog data only (ModelPrice), never from a
//   name: free is the lowest tier; metered models with a reported price are
//   spread over the tiers by price; a model with no known price gets no tier
//   (unknown stays unknown) until the owner gives one, and an admitted entry
//   keeps the tier it has when its price goes unknown. An owner's tier is
//   never re-suggested.
// - Tiers are the owner's labels, ordered cheapest first. Suggestions use
//   their positions, so renamed tiers keep working.
// - The version moves on every change to what the pool holds or how it is
//   tiered, so a routing decision can name the pool it saw.
// - An entry's vendor is what its engine's catalog reports for the model
//   (catalog option `vendor`), following the catalog on every sync, or the
//   owner's own value (A2), which a sync never touches. Null is unknown:
//   vendor neutrality and verifier diversity then do not apply to it.
import type { DatabaseSync } from "node:sqlite";

import { readyToRun, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { modelAuthOf } from "../../shared/routing.ts";
import { MODEL_AUTH, POOL_RULE_PRICE_SOURCES } from "../../shared/routing.ts";
import type {
  ModelPrice,
  PoolAddedReason,
  PoolAdmissionRule,
  PoolAdmissionRuleInput,
  PoolEntry,
  PoolEntryStatus,
  PoolKey,
  PoolPatch,
  PoolResponse,
  PoolRulePriceSource,
  PoolTierBasis,
  PoolTierSource,
  PoolVendorSource,
} from "../../shared/routing.ts";
import { inTransaction } from "./transaction.ts";
import { ulid } from "../hdb/ulid.ts";

/** Phase 1 has one place (phase-1-slices section 2). */
const HOST_PLACE = "host";
const MAX_TIER_LABEL = 40;
const MAX_TIERS = 12;
const MAX_VENDOR = 60;
const MAX_RULES = 100;
const PRICE_BASES: readonly ModelPrice["basis"][] = ["free", "subscription", "metered"];

export type PoolContext = Pick<DefaultSelectionContext, "refusal">;

export class PoolEditError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "PoolEditError";
    this.status = status;
  }
}

export interface PoolSyncResult {
  added: PoolKey[];
  retiered: PoolKey[];
  version: number;
}

export interface PoolStore {
  /** Lists new models from every ready engine as offered, admits the
   * offered ones an owner's rule matches, and refreshes suggested tiers.
   * Call it whenever catalogs may have changed. */
  sync(engines: readonly SelectableInstance[], context?: PoolContext): PoolSyncResult;
  /** Every entry, with whether it can run now on `engines`. */
  list(engines: readonly SelectableInstance[], context?: PoolContext): PoolResponse;
  /** The stored entry for a key, or null. */
  get(key: PoolKey): Omit<PoolEntry, "available" | "unavailableReason" | "auth"> | null;
  /** A selection v1 already used (P1-09's import): added with
   * `added_reason = migration` and the unchecked middle tier when the pool
   * has no entry for it. Returns whether it was added. */
  addMigrated(key: PoolKey): boolean;
  /** Owner edits: tier labels, an entry's tier or vendor, removing or
   * restoring one, admitting an engine's offered models, and admission
   * rules. A vendor of null hands the entry back to its engine's catalog;
   * the next sync fills it in. A new rule admits on the next sync. */
  patch(patch: PoolPatch): PoolResponse["version"];
  version(): number;
  tiers(): string[];
  /** The owner's admission rules, oldest first. */
  rules(): PoolAdmissionRule[];
  /** The owner's target share of premium runs (0 to 1), or null. */
  premiumTargetShare(): number | null;
  /** How many candidates the lead reads in route_preview. */
  leadListCap(): number;
  /** A run found that the account does not know this model (P1-16): the
   * entry reads unavailable for that account from now on. Kept in process;
   * the owner clears it by setting the entry's status again (PATCH), and a
   * restart forgets it. */
  markUnavailableForAccount(key: PoolKey, reason: string): void;
}

interface EntryRow {
  instance_id: string;
  model: string;
  variant: string;
  vendor: string | null;
  vendor_source: PoolVendorSource;
  tier: string | null;
  tier_source: PoolTierSource;
  tier_basis: PoolTierBasis;
  status: PoolEntryStatus;
  place: string;
  added_at: number;
  added_reason: PoolAddedReason;
  updated_at: number;
}

interface RuleRow {
  id: string;
  instance_id: string;
  price_basis: ModelPrice["basis"] | null;
  price_source: PoolRulePriceSource | null;
  auth: PoolAdmissionRule["auth"];
  tier: string;
  created_at: number;
}

type CatalogOption = SelectableInstance["models"]["options"][number];

interface Suggestion {
  /** Null when the price is unknown. */
  tier: string | null;
  basis: Exclude<PoolTierBasis, "owner">;
}

const keyOf = (instanceId: string, model: string, variant = ""): string => `${instanceId}\u0000${model}\u0000${variant}`;

function toEntry(row: EntryRow): Omit<PoolEntry, "available" | "unavailableReason" | "auth"> {
  return {
    instanceId: row.instance_id,
    model: row.model,
    variant: row.variant,
    vendor: row.vendor,
    vendorSource: row.vendor_source,
    tier: row.tier,
    tierSource: row.tier_source,
    tierBasis: row.tier_basis,
    check: row.status === "in_pool" && row.tier_source === "suggested" && row.tier_basis === "no_price",
    status: row.status,
    place: "host",
    addedAt: Number(row.added_at),
    addedReason: row.added_reason,
    updatedAt: Number(row.updated_at),
  };
}

/** Suggested tiers for every option ready engines offer, from catalog data
 * only. Metered models with a price are ranked by input plus output price
 * and spread evenly over the tiers (thirds with three tiers); a model with
 * no known price gets none. */
export function suggestTiers(options: readonly { key: string; option: CatalogOption }[], tiers: readonly string[]): Map<string, Suggestion> {
  if (!tiers.length) throw new Error("The pool needs at least one tier.");
  const lowest = tiers[0]!;
  const suggestions = new Map<string, Suggestion>();
  const priced: { key: string; cost: number }[] = [];
  for (const { key, option } of options) {
    const price = option.price;
    if (price?.basis === "free") suggestions.set(key, { tier: lowest, basis: "free" });
    else if (price?.basis === "metered" && price.usdPerMTok) priced.push({ key, cost: price.usdPerMTok.input + price.usdPerMTok.output });
    else suggestions.set(key, { tier: null, basis: "no_price" });
  }
  priced.sort((a, b) => a.cost - b.cost || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Equal prices share a tier: each price takes the band of its first rank.
  const bandOf = new Map<number, number>();
  priced.forEach(({ cost }, rank) => {
    if (!bandOf.has(cost)) bandOf.set(cost, Math.min(tiers.length - 1, Math.floor((rank * tiers.length) / priced.length)));
  });
  for (const { key, cost } of priced) suggestions.set(key, { tier: tiers[bandOf.get(cost)!]!, basis: "price" });
  return suggestions;
}

function toRule(row: RuleRow): PoolAdmissionRule {
  return {
    id: row.id,
    instanceId: row.instance_id,
    priceBasis: row.price_basis,
    priceSource: row.price_source,
    auth: row.auth,
    tier: row.tier,
    createdAt: Number(row.created_at),
  };
}

/** Where the catalog says a model's price came from, or null when it does
 * not say: a price with no source is unknown. */
function priceSourceOf(price: CatalogOption["price"]): PoolRulePriceSource | null {
  const source = (price as { source?: unknown } | undefined)?.source;
  return POOL_RULE_PRICE_SOURCES.includes(source as PoolRulePriceSource) ? source as PoolRulePriceSource : null;
}

/** Whether a rule admits a model one engine offers: same engine, and every
 * fact the rule names is what the catalog reports. A fact the catalog does
 * not report never matches. Only generic facts are read, never the model's
 * id or a provider's name. */
export function ruleMatches(rule: PoolAdmissionRule, instanceId: string, option: Pick<CatalogOption, "price" | "auth">): boolean {
  if (rule.instanceId !== instanceId) return false;
  if (rule.priceBasis !== null && option.price?.basis !== rule.priceBasis) return false;
  if (rule.priceSource !== null && priceSourceOf(option.price) !== rule.priceSource) return false;
  if (rule.auth !== null && modelAuthOf(option.auth) !== rule.auth) return false;
  return true;
}

/** A rule the owner wrote, checked: one engine instance, a tier that
 * exists, and only facts the pool knows. */
function checkRule(value: unknown, labels: readonly string[]): Omit<PoolAdmissionRule, "id" | "createdAt"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PoolEditError(400, "a rule is { instanceId, tier, priceBasis?, priceSource?, auth? }");
  const raw = value as Partial<Record<keyof PoolAdmissionRuleInput, unknown>>;
  const instanceId = typeof raw.instanceId === "string" ? raw.instanceId.trim() : "";
  if (!instanceId) throw new PoolEditError(400, "a rule names the engine instance it admits from");
  const tier = typeof raw.tier === "string" ? raw.tier : "";
  if (!labels.includes(tier)) throw new PoolEditError(400, `a rule admits at a tier; the tiers are ${labels.join(", ")}`);
  const fact = <T extends string>(name: string, given: unknown, allowed: readonly T[]): T | null => {
    if (given === undefined || given === null) return null;
    if (!allowed.includes(given as T)) throw new PoolEditError(400, `${name} is one of ${allowed.join(", ")}, or null for any`);
    return given as T;
  };
  return {
    instanceId,
    tier,
    priceBasis: fact("priceBasis", raw.priceBasis, PRICE_BASES),
    priceSource: fact("priceSource", raw.priceSource, POOL_RULE_PRICE_SOURCES),
    auth: fact("auth", raw.auth, MODEL_AUTH),
  };
}

/** An owner's vendor: a one-line label, kept as typed apart from the
 * surrounding space; null hands the entry back to its engine. */
function checkVendor(value: unknown): string | null {
  if (value === null) return null;
  const vendor = typeof value === "string" ? value.trim() : "";
  if (!vendor || vendor.length > MAX_VENDOR || /[\r\n]/.test(vendor)) {
    throw new PoolEditError(400, `vendor is a one-line label of 1 to ${MAX_VENDOR} characters, or null to take the engine's again`);
  }
  return vendor;
}

function checkTiers(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_TIERS) throw new PoolEditError(400, `tiers must be a list of 1 to ${MAX_TIERS} labels, cheapest first`);
  const tiers = value.map((tier) => (typeof tier === "string" ? tier.trim() : ""));
  if (tiers.some((tier) => !tier || tier.length > MAX_TIER_LABEL || /[\r\n]/.test(tier))) {
    throw new PoolEditError(400, `each tier is a one-line label of 1 to ${MAX_TIER_LABEL} characters`);
  }
  if (new Set(tiers).size !== tiers.length) throw new PoolEditError(400, "tier labels must be unique");
  return tiers;
}

export interface PoolStoreOptions {
  /** Tiers other records name (role policies, P1-11): a tier edit may not
   * drop one, as it may not drop one an entry uses. */
  tiersNamedElsewhere?: () => readonly string[];
}

export function createPoolStore(hdb: { db: DatabaseSync }, now: () => number = Date.now, options: PoolStoreOptions = {}): PoolStore {
  const { db } = hdb;
  const refusedByAccount = new Map<string, string>();

  const meta = () => db.prepare("SELECT version, tiers_json, premium_target_share, lead_list_cap FROM pool_meta WHERE id = 1").get() as { version: number; tiers_json: string; premium_target_share: number | null; lead_list_cap: number };
  const leadListCap = () => Number(meta().lead_list_cap);
  const premiumTargetShare = () => meta().premium_target_share ?? null;
  const version = () => Number(meta().version);
  const tiers = () => JSON.parse(meta().tiers_json) as string[];
  const bump = (at: number) => db.prepare("UPDATE pool_meta SET version = version + 1, seeded_at = coalesce(seeded_at, ?) WHERE id = 1").run(at);
  const rows = () => db.prepare("SELECT * FROM pool_entries ORDER BY instance_id, model, variant").all() as unknown as EntryRow[];
  // ULIDs sort by creation, so the oldest matching rule wins.
  const rules = () => (db.prepare("SELECT * FROM pool_admission_rules ORDER BY id").all() as unknown as RuleRow[]).map(toRule);
  const addRule = (input: unknown, labels: readonly string[], at: number): boolean => {
    const rule = checkRule(input, labels);
    const same = db.prepare(`SELECT id, tier FROM pool_admission_rules WHERE instance_id = ? AND price_basis IS ? AND price_source IS ? AND auth IS ?`)
      .get(rule.instanceId, rule.priceBasis, rule.priceSource, rule.auth) as { id: string; tier: string } | undefined;
    if (same) {
      if (same.tier === rule.tier) return false;
      db.prepare("UPDATE pool_admission_rules SET tier = ? WHERE id = ?").run(rule.tier, same.id);
      return true;
    }
    const count = Number((db.prepare("SELECT count(*) AS n FROM pool_admission_rules").get() as { n: number }).n);
    if (count >= MAX_RULES) throw new PoolEditError(409, `the pool keeps at most ${MAX_RULES} rules; remove one first`);
    db.prepare(`INSERT INTO pool_admission_rules (id, instance_id, price_basis, price_source, auth, tier, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(ulid(at), rule.instanceId, rule.priceBasis, rule.priceSource, rule.auth, rule.tier, at);
    return true;
  };
  const row = (key: PoolKey) => db.prepare("SELECT * FROM pool_entries WHERE instance_id = ? AND model = ? AND variant = ?")
    .get(key.instanceId, key.model, key.variant) as EntryRow | undefined;

  function offered(engines: readonly SelectableInstance[], context: PoolContext) {
    return engines.filter((engine) => readyToRun(engine, context))
      .flatMap((engine) => engine.models.options.filter((option) => option.id.trim())
        .map((option) => ({ key: keyOf(engine.instanceId, option.id), instanceId: engine.instanceId, option })));
  }

  /** The model's sign-in fact, as its engine's catalog lists it now; null
   * when the catalog no longer lists the model. */
  function authOf(entry: EntryRow, engines: ReadonlyMap<string, SelectableInstance>): PoolEntry["auth"] {
    const option = engines.get(entry.instance_id)?.models.options.find((candidate) => candidate.id === entry.model);
    return option ? modelAuthOf(option.auth) : null;
  }

  function availability(entry: EntryRow, engines: ReadonlyMap<string, SelectableInstance>, context: PoolContext): { available: boolean; unavailableReason: string | null } {
    const engine = engines.get(entry.instance_id);
    if (!engine) return { available: false, unavailableReason: `engine ${entry.instance_id} is no longer configured` };
    if (!readyToRun(engine, context)) {
      const why = context.refusal?.(engine) ?? engine.snapshot.authenticationUnavailableReason ?? engine.snapshot.reason;
      return { available: false, unavailableReason: `engine ${entry.instance_id} is not ready${why ? `: ${why}` : ""}` };
    }
    if (!engine.models.options.some((option) => option.id === entry.model)) {
      return { available: false, unavailableReason: `engine ${entry.instance_id} no longer offers ${entry.model}` };
    }
    const refused = refusedByAccount.get(keyOf(entry.instance_id, entry.model, entry.variant));
    if (refused) return { available: false, unavailableReason: `unavailable for this account: ${refused}` };
    return { available: true, unavailableReason: null };
  }

  return {
    sync(engines, context = {}) {
      return inTransaction(db, () => {
        const at = now();
        const current = tiers();
        const found = offered(engines, context);
        const suggested = suggestTiers(found, current);
        const admissionRules = rules();
        const ruleFor = (instanceId: string, option: CatalogOption) => admissionRules.find((rule) => ruleMatches(rule, instanceId, option)) ?? null;
        const known = new Map(rows().map((entry) => [keyOf(entry.instance_id, entry.model, entry.variant), entry]));
        // An entry the v1 import added does not count as the engine's seed.
        const seededInstances = new Set([...known.values()].filter((entry) => entry.added_reason !== "migration").map((entry) => entry.instance_id));
        const added: PoolKey[] = [];
        const retiered: PoolKey[] = [];
        let revendored = false;
        for (const { key, instanceId, option } of found) {
          const suggestion = suggested.get(key)!;
          const entry = known.get(key);
          const vendor = option.vendor?.trim() || null;
          if (!entry) {
            // Every new model is offered; only the owner, by hand or by a
            // rule they wrote, puts it in the pool. Price only suggests a tier.
            const rule = ruleFor(instanceId, option);
            db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place,
              added_at, added_reason, updated_at) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              instanceId, option.id, vendor, rule ? rule.tier : suggestion.tier, rule ? "owner" : "suggested", rule ? "owner" : suggestion.basis,
              rule ? "in_pool" : "offered", HOST_PLACE, at, seededInstances.has(instanceId) ? "catalog_new" : "seed", at,
            );
            known.set(key, row({ instanceId, model: option.id, variant: "" })!);
            added.push({ instanceId, model: option.id, variant: "" });
            continue;
          }
          // An entry in the pool keeps its tier when its price goes unknown:
          // only a price moves it.
          const tier = suggestion.tier ?? (entry.status === "in_pool" ? entry.tier : null);
          const retier = entry.tier_source === "suggested" && (entry.tier !== tier || entry.tier_basis !== suggestion.basis);
          // An offered model that an owner's rule matches joins the pool at
          // the rule's tier, unless the owner already gave it one.
          const rule = entry.status === "offered" ? ruleFor(instanceId, option) : null;
          if (retier || rule) retiered.push({ instanceId, model: option.id, variant: "" });
          // The engine's vendor follows its catalog, also back to unknown;
          // the owner's is never touched.
          const revendor = entry.vendor_source === "engine" && vendor !== entry.vendor;
          if (revendor) revendored = true;
          if (retier || revendor) {
            db.prepare(`UPDATE pool_entries SET tier = CASE WHEN tier_source = 'suggested' THEN ? ELSE tier END,
              tier_basis = CASE WHEN tier_source = 'suggested' THEN ? ELSE tier_basis END,
              vendor = CASE WHEN vendor_source = 'engine' THEN ? ELSE vendor END, updated_at = ?
              WHERE instance_id = ? AND model = ? AND variant = ''`).run(tier, suggestion.basis, vendor, at, instanceId, option.id);
          }
          if (rule) {
            db.prepare(`UPDATE pool_entries SET status = 'in_pool',
              tier = CASE WHEN tier_source = 'owner' THEN tier ELSE ? END, tier_source = 'owner', tier_basis = 'owner', updated_at = ?
              WHERE instance_id = ? AND model = ? AND variant = ''`).run(rule.tier, at, instanceId, option.id);
          }
        }
        if (added.length || retiered.length || revendored) bump(at);
        return { added, retiered, version: version() };
      });
    },
    list(engines, context = {}) {
      const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
      return {
        version: version(),
        tiers: tiers(),
        premiumTargetShare: premiumTargetShare(),
        leadListCap: leadListCap(),
        rules: rules(),
        entries: rows().map((entry) => ({ ...toEntry(entry), ...availability(entry, byId, context), auth: authOf(entry, byId) })),
      };
    },
    get(key) {
      const found = row(key);
      return found ? toEntry(found) : null;
    },
    addMigrated(key) {
      if (!key.instanceId || !key.model) return false;
      return inTransaction(db, () => {
        if (row(key)) return false;
        const at = now();
        const labels = tiers();
        // No catalog data here, so the tier is the unchecked middle one, as
        // for a catalog model with no price.
        const middle = labels[Math.floor((labels.length - 1) / 2)]!;
        db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place,
          added_at, added_reason, updated_at) VALUES (?, ?, ?, NULL, ?, 'suggested', 'no_price', 'in_pool', ?, ?, 'migration', ?)`)
          .run(key.instanceId, key.model, key.variant, middle, HOST_PLACE, at, at);
        // The pool's contents changed, but no catalog was seeded.
        db.prepare("UPDATE pool_meta SET version = version + 1 WHERE id = 1").run();
        return true;
      });
    },
    patch(patch) {
      return inTransaction(db, () => {
        const at = now();
        let changed = false;
        let labels = tiers();
        if (patch.tiers !== undefined) {
          const next = checkTiers(patch.tiers);
          const orphaned = [...new Set(rows().flatMap((entry) => (entry.tier === null ? [] : [entry.tier])))].filter((tier) => !next.includes(tier));
          if (orphaned.length) throw new PoolEditError(409, `entries still use ${orphaned.join(", ")}; move them to another tier first`);
          const named = (options.tiersNamedElsewhere?.() ?? []).filter((tier) => !next.includes(tier));
          if (named.length) throw new PoolEditError(409, `roles still name ${named.join(", ")}; change those roles first`);
          const ruled = [...new Set(rules().map((rule) => rule.tier))].filter((tier) => !next.includes(tier));
          if (ruled.length) throw new PoolEditError(409, `admission rules still name ${ruled.join(", ")}; change or remove those rules first`);
          if (JSON.stringify(next) !== JSON.stringify(labels)) {
            db.prepare("UPDATE pool_meta SET tiers_json = ? WHERE id = 1").run(JSON.stringify(next));
            labels = next;
            changed = true;
          }
        }
        for (const edit of patch.entries ?? []) {
          const key = { instanceId: String(edit.instanceId ?? ""), model: String(edit.model ?? ""), variant: String(edit.variant ?? "") };
          const entry = row(key);
          if (!entry) throw new PoolEditError(404, `the pool has no entry ${key.instanceId} ${key.model}${key.variant ? ` (${key.variant})` : ""}`);
          if (edit.tier !== undefined) {
            if (!labels.includes(edit.tier)) throw new PoolEditError(400, `${edit.tier} is not a tier; the tiers are ${labels.join(", ")}`);
            db.prepare("UPDATE pool_entries SET tier = ?, tier_source = 'owner', tier_basis = 'owner', updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?")
              .run(edit.tier, at, key.instanceId, key.model, key.variant);
            changed = true;
          }
          if (edit.vendor !== undefined) {
            const vendor = checkVendor(edit.vendor);
            const source: PoolVendorSource = vendor === null ? "engine" : "owner";
            if (vendor !== entry.vendor || source !== entry.vendor_source) {
              db.prepare("UPDATE pool_entries SET vendor = ?, vendor_source = ?, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?")
                .run(vendor, source, at, key.instanceId, key.model, key.variant);
              changed = true;
            }
          }
          if (edit.status !== undefined) {
            if (edit.status !== "in_pool" && edit.status !== "removed_by_owner") throw new PoolEditError(400, "status is in_pool or removed_by_owner");
            if (edit.status === "in_pool" && row(key)!.tier === null) {
              throw new PoolEditError(400, `${key.model} has no known price, so it has no tier yet: pick a tier to admit it`);
            }
            refusedByAccount.delete(keyOf(key.instanceId, key.model, key.variant));
            if (edit.status !== entry.status) {
              db.prepare("UPDATE pool_entries SET status = ?, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?")
                .run(edit.status, at, key.instanceId, key.model, key.variant);
              changed = true;
            }
          }
        }
        if (patch.premiumTargetShare !== undefined) {
          const share = patch.premiumTargetShare;
          if (share !== null && (typeof share !== "number" || !Number.isFinite(share) || share < 0 || share > 1)) {
            throw new PoolEditError(400, "premiumTargetShare is a share from 0 to 1, or null to clear it");
          }
          if (share !== premiumTargetShare()) {
            db.prepare("UPDATE pool_meta SET premium_target_share = ? WHERE id = 1").run(share);
            changed = true;
          }
        }
        if (patch.leadListCap !== undefined) {
          const cap = patch.leadListCap;
          if (!Number.isInteger(cap) || cap < 1 || cap > 50) throw new PoolEditError(400, "leadListCap is a whole number from 1 to 50");
          if (cap !== leadListCap()) {
            db.prepare("UPDATE pool_meta SET lead_list_cap = ? WHERE id = 1").run(cap);
            changed = true;
          }
        }
        if (patch.admitAll !== undefined) {
          const instanceId = String(patch.admitAll?.instanceId ?? "");
          const waiting = rows().filter((entry) => entry.instance_id === instanceId && entry.status === "offered");
          if (!waiting.length) throw new PoolEditError(404, `no model of ${instanceId} is waiting to be admitted`);
          const tier = patch.admitAll.tier;
          if (tier !== undefined && !labels.includes(tier)) throw new PoolEditError(400, `${tier} is not a tier; the tiers are ${labels.join(", ")}`);
          if (patch.admitAll.remember !== undefined) {
            if (tier === undefined) throw new PoolEditError(400, "give the tier the remembered rule admits new models at");
            addRule({ ...patch.admitAll.remember, instanceId, tier }, labels, at);
          }
          const untiered = waiting.filter((entry) => entry.tier === null).length;
          if (untiered && tier === undefined) {
            throw new PoolEditError(400, `${untiered} of them have no known price, so they have no tier yet: give the tier to admit them at`);
          }
          db.prepare(`UPDATE pool_entries SET tier = ?, tier_source = 'owner', tier_basis = 'owner', updated_at = ?
            WHERE instance_id = ? AND status = 'offered' AND tier IS NULL`).run(tier ?? null, at, instanceId);
          db.prepare("UPDATE pool_entries SET status = 'in_pool', updated_at = ? WHERE instance_id = ? AND status = 'offered'").run(at, instanceId);
          changed = true;
        }
        if (patch.rules !== undefined) {
          const { add = [], remove = [] } = patch.rules ?? {};
          if (!Array.isArray(add) || !Array.isArray(remove)) throw new PoolEditError(400, "rules is { add?: rule[], remove?: id[] }");
          for (const id of remove) {
            if (!db.prepare("DELETE FROM pool_admission_rules WHERE id = ?").run(String(id)).changes) throw new PoolEditError(404, `the pool has no rule ${String(id)}`);
          }
          for (const rule of add) addRule(rule, labels, at);
        }
        if (changed) bump(at);
        return version();
      });
    },
    version,
    tiers,
    rules,
    premiumTargetShare,
    leadListCap,
    markUnavailableForAccount(key, reason) {
      if (row(key)) refusedByAccount.set(keyOf(key.instanceId, key.model, key.variant), reason.slice(0, 200));
    },
  };
}
