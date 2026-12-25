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
// - Prices change: a model offered free for a while (a beta) may turn paid
//   or leave its catalog. An entry an admission rule admitted remembers the
//   rule (migration 0036); once that rule no longer matches the model, or
//   its ready engine's catalog no longer lists it, the entry goes back to
//   `offered`, and any rule that matches it then admits it again. An entry
//   the owner admitted by hand stays; if its price leaves free, the entry
//   says what it became (`priceChange`) until the owner acts on it or it is
//   listed free again.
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
// - Every entry says which model its name stands for, or that this is not
//   known (model-identity.ts). When a sync finds another model behind a name,
//   the owner is asked, as when its engine says so in words.
// - A removal is of a name on an account, or of the model everywhere, as the
//   owner says (PoolPatch `scope`). A removed name stays removed whatever it
//   runs later. A removed model (`model_refusals`) holds out every entry known
//   to be it, and one it held out stays out while nobody can tell any more:
//   only the owner, or knowing that it is another model, lets it in. Letting
//   a name in lets in that name. A removal from before models were known is
//   of the name.
// - A tier the owner set by hand is kept (`owner_tier`), whatever a rule or a
//   price does to the entry.
// - An entry's vendor is what its engine's catalog reports for the model
//   (catalog option `vendor`), following the catalog on every sync, or the
//   owner's own value (A2), which a sync never touches. Null is unknown:
//   vendor neutrality and verifier diversity then do not apply to it.
import type { DatabaseSync } from "node:sqlite";

import { readyToRun, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { modelAuthOf, modelPriceOf } from "../../shared/routing.ts";
import { POOL_RULE_AUTH, POOL_RULE_PRICE_BASES, POOL_RULE_PRICE_SOURCES } from "../../shared/routing.ts";
import type {
  PoolAddedReason,
  PoolAdmissionRule,
  PoolAdmissionRuleInput,
  PoolEntry,
  PoolEntryStatus,
  PoolKey,
  PoolPatch,
  PoolPriceChange,
  PoolResponse,
  PoolRulePriceSource,
  PoolTierBasis,
  PoolTierSource,
  PoolVendorSource,
  ModelIdentity,
} from "../../shared/routing.ts";
import { notKnown, readIdentity, sameModel } from "./model-identity.ts";
import { inTransaction } from "./transaction.ts";
import { ulid } from "../hdb/ulid.ts";

/** Phase 1 has one place (phase-1-slices section 2). */
const HOST_PLACE = "host";
const MAX_TIER_LABEL = 40;
const MAX_TIERS = 12;
const MAX_VENDOR = 60;
const MAX_RULES = 100;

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
  /** Entries a rule had admitted that went back to `offered`. */
  demoted: PoolKey[];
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
  admitted_by_rule: string | null;
  listed_free: number;
  price_change: PoolPriceChange["to"] | null;
  price_change_at: number | null;
  listed_as: string | null;
  model_change_from: string | null;
  model_change_to: string | null;
  model_change_at: number | null;
  identity_json: string | null;
  resolves_to: string | null;
  refused_by: string | null;
  allowed_by_name: number;
  owner_tier: string | null;
}

interface RuleRow {
  id: string;
  instance_id: string;
  price_basis: PoolAdmissionRule["priceBasis"];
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

/** A model the owner said no to, and the name they said it under. */
interface Refusal {
  id: string;
  key: PoolKey;
  model: ModelIdentity;
}

/** The refusal that holds an entry out now, or null. */
function refusalOf(row: EntryRow, refusals: readonly Refusal[]): Refusal | null {
  if (row.allowed_by_name) return null;
  const identity = readIdentity(row.identity_json);
  return refusals.find((refusal) => sameModel(identity, refusal.model) === "yes")
    ?? refusals.find((refusal) => refusal.id === row.refused_by && sameModel(identity, refusal.model) === "not-known") ?? null;
}

const keyOfRow = (row: EntryRow): PoolKey => ({ instanceId: row.instance_id, model: row.model, variant: row.variant });
const sameKey = (a: PoolKey, b: PoolKey) => a.instanceId === b.instanceId && a.model === b.model && a.variant === b.variant;
const usable = (row: EntryRow) => row.status === "in_pool" && row.refused_by === null;

/** The other entries in the pool that are this one's model. */
function sameInPool(row: EntryRow, all: readonly EntryRow[]): PoolKey[] {
  const identity = readIdentity(row.identity_json);
  if (!identity.known) return [];
  return all.filter((other) => usable(other) && !sameKey(keyOfRow(other), keyOfRow(row)) && sameModel(readIdentity(other.identity_json), identity) === "yes").map(keyOfRow);
}

function toEntry(row: EntryRow, all: readonly EntryRow[], refusals: readonly Refusal[]): Omit<PoolEntry, "available" | "unavailableReason" | "auth"> {
  const removed = row.status === "removed_by_owner" || row.refused_by !== null;
  const by = refusals.find((refusal) => refusal.id === row.refused_by);
  const same = usable(row) ? sameInPool(row, all) : [];
  return {
    identity: readIdentity(row.identity_json),
    ...(row.resolves_to !== null ? { resolvesTo: row.resolves_to } : {}),
    ...(removed ? { removal: by ? "model" as const : "name" as const } : {}),
    ...(by && !sameKey(by.key, keyOfRow(row)) ? { removedAs: by.key } : {}),
    ...(same.length ? { sameInPool: same } : {}),
    instanceId: row.instance_id,
    model: row.model,
    variant: row.variant,
    vendor: row.vendor,
    vendorSource: row.vendor_source,
    tier: row.tier,
    tierSource: row.tier_source,
    tierBasis: row.tier_basis,
    check: usable(row) && row.tier_source === "suggested" && row.tier_basis === "no_price",
    status: removed ? "removed_by_owner" : row.status,
    place: "host",
    addedAt: Number(row.added_at),
    addedReason: row.added_reason,
    updatedAt: Number(row.updated_at),
    admittedByRule: row.admitted_by_rule,
    priceChange: row.price_change === null ? null : { from: "free", to: row.price_change, at: Number(row.price_change_at) },
    modelChange: row.model_change_to === null || row.model_change_from === null ? null
      : { from: row.model_change_from, to: row.model_change_to, at: Number(row.model_change_at) },
  };
}

/** Whether a catalog lists the model free now: a current, sourced free
 * price (modelPriceOf expires a dated one). */
function listedFree(option: CatalogOption, now: number): boolean {
  const price = modelPriceOf(option.price, now);
  return price.basis === "free" && price.source !== "unknown";
}

/** What a price that is no longer free reads as now. */
function priceNow(option: CatalogOption | undefined, now: number): PoolPriceChange["to"] {
  if (!option) return "gone";
  const price = modelPriceOf(option.price, now);
  return price.basis === "metered" || price.basis === "subscription" ? price.basis : "unknown";
}

/** Suggested tiers for every option ready engines offer, from catalog data
 * only. Metered models with a price are ranked by input plus output price
 * and spread evenly over the tiers (thirds with three tiers); a model with
 * no known price gets none. */
export function suggestTiers(options: readonly { key: string; option: CatalogOption }[], tiers: readonly string[], now: number = Date.now()): Map<string, Suggestion> {
  if (!tiers.length) throw new Error("The pool needs at least one tier.");
  const lowest = tiers[0]!;
  const suggestions = new Map<string, Suggestion>();
  const priced: { key: string; cost: number }[] = [];
  for (const { key, option } of options) {
    const price = modelPriceOf(option.price, now);
    if (price.basis === "free") suggestions.set(key, { tier: lowest, basis: "free" });
    else if (price.basis === "metered" && price.usdPerMTok) priced.push({ key, cost: price.usdPerMTok.input + price.usdPerMTok.output });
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

/** Whether a rule admits a model one engine offers: same engine, and every
 * fact the rule names is what the catalog reports. A fact the catalog does
 * not report never matches, and neither does one whose source is unknown
 * (a stored fact from before sources): it is never trusted to admit. Only
 * generic facts are read, never the model's id or a provider's name. */
export function ruleMatches(rule: PoolAdmissionRule, instanceId: string, option: Pick<CatalogOption, "price" | "auth">, now: number = Date.now()): boolean {
  if (rule.instanceId !== instanceId) return false;
  const price = modelPriceOf(option.price, now);
  // The owner's opt-in for unpriced models matches only a price nobody stated.
  if (rule.priceBasis === "unknown") {
    if (price.basis !== "unknown") return false;
  } else if ((rule.priceBasis !== null || rule.priceSource !== null) && price.source === "unknown") return false;
  if (rule.priceBasis !== null && price.basis !== rule.priceBasis) return false;
  if (rule.priceSource !== null && price.source !== rule.priceSource) return false;
  const auth = modelAuthOf(option.auth);
  if (rule.auth !== null && (auth.source === "unknown" || auth.value !== rule.auth)) return false;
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
  const priceBasis = fact("priceBasis", raw.priceBasis, POOL_RULE_PRICE_BASES);
  const priceSource = fact("priceSource", raw.priceSource, POOL_RULE_PRICE_SOURCES);
  if (priceBasis === "unknown" && priceSource !== null) throw new PoolEditError(400, "a price nobody stated has no source; leave priceSource out of an unknown-price rule");
  return {
    instanceId,
    tier,
    priceBasis,
    priceSource,
    auth: fact("auth", raw.auth, POOL_RULE_AUTH),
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
  /** A sync or an owner's edit ran: what the pool holds, its entries'
   * prices or their price changes may have moved. */
  written?(): void;
  /** Which model one of an engine's names stands for now (identifyName).
   * Without it, no entry's model is known. */
  identify?(engine: SelectableInstance, model: string): ModelIdentity;
  /** A stored identity with what the catalog has learnt since. */
  learnt?(identity: ModelIdentity): ModelIdentity;
}

export function createPoolStore(hdb: { db: DatabaseSync }, now: () => number = Date.now, options: PoolStoreOptions = {}): PoolStore {
  const { db } = hdb;
  const refusedByAccount = new Map<string, string>();
  const written = <T>(result: T): T => {
    options.written?.();
    return result;
  };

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

  const refusals = (): Refusal[] => (db.prepare("SELECT * FROM model_refusals ORDER BY created_at, id").all() as unknown as { id: string; identity_json: string; instance_id: string; model: string; variant: string }[])
    .map((found) => ({ id: found.id, key: { instanceId: found.instance_id, model: found.model, variant: found.variant }, model: readIdentity(found.identity_json) }));
  /** Notes which refusal holds the entry out; whether that changed. */
  const holdOut = (entry: EntryRow, found: readonly Refusal[]): boolean => {
    const by = refusalOf(entry, found)?.id ?? null;
    if (by === entry.refused_by) return false;
    entry.refused_by = by;
    db.prepare("UPDATE pool_entries SET refused_by = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(by, entry.instance_id, entry.model, entry.variant);
    return true;
  };

  /** What an owner's removal or admission by one name says of the model. */
  function settleRefusals(entry: EntryRow, status: "in_pool" | "removed_by_owner", scope: "name" | "model" | undefined, at: number): void {
    const name = `${entry.model} on ${entry.instance_id}`;
    const all = rows();
    const now = all.find((candidate) => sameKey(keyOfRow(candidate), keyOfRow(entry)))!;
    const identity = readIdentity(now.identity_json);
    const same = refusals().filter((refusal) => refusal.id === now.refused_by || sameModel(identity, refusal.model) === "yes");
    const where = [entry.instance_id, entry.model, entry.variant] as const;
    if (scope === "model" && !identity.known && !same.length) throw new PoolEditError(409, `it is not known which model ${name} is, so only the name can be removed or admitted`);
    if (status === "removed_by_owner") {
      const others = sameInPool(now, all);
      if (scope === undefined && others.length) {
        throw new PoolEditError(409, `the same model is also in the pool as ${others.map((other) => `${other.model} on ${other.instanceId}`).join(", ")}: say whether to remove this name only (scope name) or the model everywhere (scope model)`);
      }
      if (scope !== "name" && identity.known) {
        if (!same.length) db.prepare("INSERT INTO model_refusals (id, identity_json, instance_id, model, variant, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(ulid(at), JSON.stringify(identity), ...where, at);
        // The latest word is about every name, also one let in before.
        for (const other of all) {
          if (other.allowed_by_name && sameModel(readIdentity(other.identity_json), identity) === "yes") db.prepare("UPDATE pool_entries SET allowed_by_name = 0 WHERE instance_id = ? AND model = ? AND variant = ?").run(other.instance_id, other.model, other.variant);
        }
      }
    } else if (scope === "model") {
      for (const refusal of same) {
        db.prepare("DELETE FROM model_refusals WHERE id = ?").run(refusal.id);
        // The name it was given under waits to be admitted again.
        if (!sameKey(refusal.key, keyOfRow(entry))) {
          db.prepare("UPDATE pool_entries SET status = 'offered' WHERE status = 'removed_by_owner' AND refused_by = ? AND instance_id = ? AND model = ? AND variant = ?")
            .run(refusal.id, refusal.key.instanceId, refusal.key.model, refusal.key.variant);
        }
      }
    } else {
      db.prepare("UPDATE pool_entries SET allowed_by_name = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(same.length ? 1 : 0, ...where);
    }
    const left = refusals();
    for (const candidate of rows()) holdOut(candidate, left);
  }

  function offered(engines: readonly SelectableInstance[], context: PoolContext) {
    return engines.filter((engine) => readyToRun(engine, context))
      .flatMap((engine) => engine.models.options.filter((option) => option.id.trim())
        .map((option) => ({ engine, key: keyOf(engine.instanceId, option.id), instanceId: engine.instanceId, option })));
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
      return written(inTransaction(db, () => {
        const at = now();
        const current = tiers();
        const found = offered(engines, context);
        const suggested = suggestTiers(found, current, at);
        const admissionRules = rules();
        const ruleFor = (instanceId: string, option: CatalogOption) => admissionRules.find((rule) => ruleMatches(rule, instanceId, option, at)) ?? null;
        const known = new Map(rows().map((entry) => [keyOf(entry.instance_id, entry.model, entry.variant), entry]));
        // An entry the v1 import added does not count as the engine's seed.
        const seededInstances = new Set([...known.values()].filter((entry) => entry.added_reason !== "migration").map((entry) => entry.instance_id));
        const added: PoolKey[] = [];
        const retiered: PoolKey[] = [];
        const demoted: PoolKey[] = [];
        let revendored = false;
        const ruleIds = new Set(admissionRules.map((rule) => rule.id));
        /** Prices over time (migration 0036), for an entry whose model its
         * ready engine offers (`option`) or no longer lists (undefined). A
         * rule's entry goes back to offered once its rule no longer matches;
         * a hand-admitted one that was free says what its price became. */
        const followPrice = (entry: EntryRow, option: CatalogOption | undefined, suggestion: Suggestion): void => {
          const free = option ? listedFree(option, at) : false;
          const where = [entry.instance_id, entry.model, entry.variant] as const;
          const byRule = entry.status === "in_pool" && entry.admitted_by_rule !== null && ruleIds.has(entry.admitted_by_rule);
          if (byRule) {
            const rule = admissionRules.find((candidate) => candidate.id === entry.admitted_by_rule)!;
            if (!option || !ruleMatches(rule, entry.instance_id, option, at)) {
              // Never the owner's own tier: only the rule's.
              const own = entry.owner_tier;
              db.prepare(`UPDATE pool_entries SET status = 'offered', admitted_by_rule = NULL, tier = ?, tier_source = ?, tier_basis = ?,
                listed_free = ?, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?`)
                .run(own ?? suggestion.tier, own === null ? "suggested" : "owner", own === null ? suggestion.basis : "owner", Number(free), at, ...where);
              demoted.push({ instanceId: entry.instance_id, model: entry.model, variant: entry.variant });
              entry.status = "offered";
              entry.admitted_by_rule = null;
              entry.tier = own ?? suggestion.tier;
              entry.tier_source = own === null ? "suggested" : "owner";
              entry.tier_basis = own === null ? suggestion.basis : "owner";
              return;
            }
          } else if (entry.status === "in_pool" && entry.listed_free && !free) {
            db.prepare("UPDATE pool_entries SET price_change = ?, price_change_at = ? WHERE instance_id = ? AND model = ? AND variant = ?")
              .run(priceNow(option, at), at, ...where);
          }
          if (free && entry.price_change !== null) {
            db.prepare("UPDATE pool_entries SET price_change = NULL, price_change_at = NULL WHERE instance_id = ? AND model = ? AND variant = ?").run(...where);
          }
          if (Boolean(entry.listed_free) !== free) {
            db.prepare("UPDATE pool_entries SET listed_free = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(Number(free), ...where);
          }
        };
        /** What an id runs (migrations 0041 and 0100). A change
         * under the same id is another model: a rule's entry goes back to
         * offered and waits for the owner, a hand-admitted one stays and
         * says what it runs now. Never silently in the pool on another
         * model. True when the entry changed. */
        const followMeaning = (entry: EntryRow, option: CatalogOption, found: ModelIdentity): boolean => {
          const where = [entry.instance_id, entry.model, entry.variant] as const;
          const listed = option.listedAs?.trim() || null;
          const words = entry.listed_as !== null && listed !== null && listed !== entry.listed_as ? { from: entry.listed_as, to: listed } : null;
          // The model itself: another id behind the name in the engine's own
          // listing is a move, whatever the catalog knows of either, unless
          // both are known to be one model. So is an identity known to be
          // another, or one id that its maker gave to another model. What was
          // known stands while a sync cannot tell.
          const known = readIdentity(entry.identity_json);
          const runs = option.resolvesTo?.trim() || null;
          const answer = sameModel(known, found);
          const other = entry.resolves_to !== null && runs !== null && runs !== entry.resolves_to && answer !== "yes";
          const sameId = known.known && found.known && known.maker === found.maker && known.id === found.id;
          const called = (identity: ModelIdentity) => (identity.known ? (sameId ? `${identity.name ?? identity.id}${identity.released ? ` (${identity.released})` : ""}` : identity.id) : "");
          const moved = other ? { from: entry.resolves_to!, to: runs! } : answer === "no" || (sameId && answer === "not-known") ? { from: called(known), to: called(found) } : null;
          const change = words ?? moved;
          if (found.known || change ? JSON.stringify(found) !== entry.identity_json : entry.identity_json === null) {
            entry.identity_json = JSON.stringify(found);
            db.prepare("UPDATE pool_entries SET identity_json = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(entry.identity_json, ...where);
            if (found.known || change) identified = true;
          }
          if (runs !== null ? runs !== entry.resolves_to : change !== null && entry.resolves_to !== null) {
            entry.resolves_to = runs;
            db.prepare("UPDATE pool_entries SET resolves_to = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(runs, ...where);
          }
          if (listed !== null && listed !== entry.listed_as) {
            entry.listed_as = listed;
            db.prepare("UPDATE pool_entries SET listed_as = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(listed, ...where);
          }
          // The owner let the name in for the model it ran; other words for
          // the same model change nothing.
          if (change && answer !== "yes" && entry.allowed_by_name) {
            entry.allowed_by_name = 0;
            db.prepare("UPDATE pool_entries SET allowed_by_name = 0 WHERE instance_id = ? AND model = ? AND variant = ?").run(...where);
          }
          // An entry not in the pool matters only when the owner gave it a tier.
          if (!change || entry.status === "removed_by_owner" || (entry.status === "offered" && entry.owner_tier === null)) return false;
          const { from: before, to: now } = change;
          const byRule = entry.admitted_by_rule !== null;
          db.prepare(`UPDATE pool_entries SET model_change_from = ?, model_change_to = ?, model_change_at = ?,
            status = CASE WHEN admitted_by_rule IS NULL THEN status ELSE 'offered' END, admitted_by_rule = NULL, updated_at = ?
            WHERE instance_id = ? AND model = ? AND variant = ?`).run(before, now, at, at, ...where);
          entry.model_change_from = before;
          entry.model_change_to = now;
          entry.model_change_at = at;
          if (byRule) {
            entry.status = "offered";
            entry.admitted_by_rule = null;
            demoted.push({ instanceId: entry.instance_id, model: entry.model, variant: entry.variant });
          }
          return true;
        };
        let meaningMoved = false;
        let identified = false;
        // First what the catalog has learnt of a refused model: a "no" given
        // before it was listed is a "no" to the id it is listed under now.
        const refused = refusals().map((refusal) => {
          const model = options.learnt?.(refusal.model) ?? refusal.model;
          if (JSON.stringify(model) !== JSON.stringify(refusal.model)) db.prepare("UPDATE model_refusals SET identity_json = ? WHERE id = ?").run(JSON.stringify(model), refusal.id);
          return { ...refusal, model };
        });
        // A rule lets in only what is known to be another model than those.
        const heldBack = (identity: ModelIdentity) => identity.known && refused.some((refusal) => refusal.model.known && sameModel(identity, refusal.model) !== "no");
        // A model its ready engine no longer lists. An engine with no models
        // at all has not listed its catalog yet (or could not): nothing left.
        const listing = new Map(engines.filter((engine) => readyToRun(engine, context) && engine.models.options.length)
          .map((engine) => [engine.instanceId, new Set(engine.models.options.map((option) => option.id))]));
        for (const entry of known.values()) {
          if (entry.variant === "" && listing.get(entry.instance_id)?.has(entry.model) === false) {
            followPrice(entry, undefined, { tier: null, basis: "no_price" });
          }
        }
        for (const { key, instanceId, option, engine } of found) {
          const identity = options.identify?.(engine, option.id) ?? notKnown("not-recorded");
          const suggestion = suggested.get(key)!;
          const entry = known.get(key);
          const vendor = option.vendor?.trim() || null;
          if (!entry) {
            // Every new model is offered; only the owner, by hand or by a
            // rule they wrote, puts it in the pool. Price only suggests a tier.
            const rule = heldBack(identity) ? null : ruleFor(instanceId, option);
            db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place,
              added_at, added_reason, updated_at, admitted_by_rule, listed_free, listed_as, identity_json, resolves_to) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              instanceId, option.id, vendor, rule ? rule.tier : suggestion.tier, rule ? "owner" : "suggested", rule ? "owner" : suggestion.basis,
              rule ? "in_pool" : "offered", HOST_PLACE, at, seededInstances.has(instanceId) ? "catalog_new" : "seed", at,
              rule?.id ?? null, Number(listedFree(option, at)), option.listedAs?.trim() || null, JSON.stringify(identity), option.resolvesTo?.trim() || null,
            );
            const made = row({ instanceId, model: option.id, variant: "" })!;
            holdOut(made, refused);
            known.set(key, made);
            added.push({ instanceId, model: option.id, variant: "" });
            continue;
          }
          if (followMeaning(entry, option, identity)) meaningMoved = true;
          if (holdOut(entry, refused)) identified = true;
          followPrice(entry, option, suggestion);
          // An entry in the pool keeps its tier when its price goes unknown:
          // only a price moves it.
          const tier = suggestion.tier ?? (entry.status === "in_pool" ? entry.tier : null);
          const retier = entry.tier_source === "suggested" && (entry.tier !== tier || entry.tier_basis !== suggestion.basis);
          // An offered model that an owner's rule matches joins the pool at
          // the rule's tier, unless the owner already gave it one. Not one
          // whose id moved to another model: that waits for the owner.
          const rule = entry.status === "offered" && entry.model_change_to === null && entry.refused_by === null && (entry.allowed_by_name || !heldBack(identity)) ? ruleFor(instanceId, option) : null;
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
            db.prepare(`UPDATE pool_entries SET status = 'in_pool', admitted_by_rule = ?,
              tier = CASE WHEN tier_source = 'owner' THEN tier ELSE ? END, tier_source = 'owner', tier_basis = 'owner', updated_at = ?
              WHERE instance_id = ? AND model = ? AND variant = ''`).run(rule.id, rule.tier, at, instanceId, option.id);
          }
        }
        if (added.length || retiered.length || demoted.length || revendored || meaningMoved || identified) bump(at);
        return { added, retiered, demoted, version: version() };
      }));
    },
    list(engines, context = {}) {
      const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
      const stored = rows();
      const refused = refusals();
      return {
        version: version(),
        tiers: tiers(),
        premiumTargetShare: premiumTargetShare(),
        leadListCap: leadListCap(),
        rules: rules(),
        entries: stored.map((entry) => ({ ...toEntry(entry, stored, refused), ...availability(entry, byId, context), auth: authOf(entry, byId) })),
      };
    },
    get(key) {
      const found = row(key);
      return found ? toEntry(found, rows(), refusals()) : null;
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
      return written(inTransaction(db, () => {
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
            db.prepare(`UPDATE pool_entries SET tier = ?, owner_tier = ?, tier_source = 'owner', tier_basis = 'owner', price_change = NULL, price_change_at = NULL,
              model_change_from = NULL, model_change_to = NULL, model_change_at = NULL, updated_at = ?
              WHERE instance_id = ? AND model = ? AND variant = ?`).run(edit.tier, edit.tier, at, key.instanceId, key.model, key.variant);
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
            if (edit.scope !== undefined && edit.scope !== "name" && edit.scope !== "model") throw new PoolEditError(400, "scope is name or model");
            // The owner's own word: the entry is theirs now, not a rule's,
            // and a price or model change they were shown is seen.
            const current = row(key)!;
            if (edit.status !== current.status || edit.scope !== undefined || current.refused_by !== null || current.admitted_by_rule !== null || current.price_change !== null || current.model_change_to !== null) {
              db.prepare(`UPDATE pool_entries SET status = ?, admitted_by_rule = NULL, price_change = NULL, price_change_at = NULL,
                model_change_from = NULL, model_change_to = NULL, model_change_at = NULL, updated_at = ?
                WHERE instance_id = ? AND model = ? AND variant = ?`).run(edit.status, at, key.instanceId, key.model, key.variant);
              changed = true;
            }
            settleRefusals(current, edit.status, edit.scope, at);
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
          // A model the owner removed under another name is not waiting.
          const waiting = rows().filter((entry) => entry.instance_id === instanceId && entry.status === "offered" && entry.refused_by === null);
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
          const admit = db.prepare(`UPDATE pool_entries SET status = 'in_pool', updated_at = ?, owner_tier = CASE WHEN tier IS NULL THEN ? ELSE owner_tier END,
            tier_source = CASE WHEN tier IS NULL THEN 'owner' ELSE tier_source END, tier_basis = CASE WHEN tier IS NULL THEN 'owner' ELSE tier_basis END, tier = coalesce(tier, ?)
            WHERE instance_id = ? AND model = ? AND variant = ?`);
          for (const entry of waiting) admit.run(at, tier ?? null, tier ?? null, entry.instance_id, entry.model, entry.variant);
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
      }));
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
