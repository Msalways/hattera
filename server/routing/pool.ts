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
// - An entry's vendor is what its engine's catalog reports for the model
//   (catalog option `vendor`), following the catalog on every sync, or the
//   owner's own value (A2), which a sync never touches. Null is unknown:
//   vendor neutrality and verifier diversity then do not apply to it.
// - Money (billing.ts): on an account that charges per use, or whose billing
//   nobody knows, no model runs until the owner has said yes to the account
//   (`accountYes`). The yes is stored with its time and can be taken back.
//   What the owner had admitted one by one before accounts had a yes
//   (migration 0102) counts for those models alone.
// - Every entry says which model its name stands for, or why that is not
//   known (model-identity.ts). That is information: no status, tier or notice
//   follows from it.
import type { DatabaseSync } from "node:sqlite";

import { readyToRun, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { ownChoiceOf, startModel } from "../listed-models.ts";
import { DEFAULT_LEVEL, isLevel, LEVEL_CHANGES_SHOWN, LEVEL_TEXT_MAX, LEVELS, modelAuthOf, modelPriceOf, perLevel } from "../../shared/routing.ts";
import { POOL_RULE_AUTH, POOL_RULE_PRICE_BASES, POOL_RULE_PRICE_SOURCES } from "../../shared/routing.ts";
import type {
  AccountBilling,
  Level,
  PlacedBy,
  PoolAccount,
  PoolDraft,
  PoolDraftResponse,
  PoolLevelChange,
  PoolWaiting,
  PoolAddedReason,
  PoolAdmissionRule,
  PoolAdmissionRuleInput,
  PoolEntry,
  PoolEntryStatus,
  PoolGroups,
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
import { accountBilling, paidForAlready } from "./billing.ts";
import { draftOf, keyText, replaces, whyNotPlaced, type Draft, type DraftModel } from "./draft.ts";
import { LEVEL_TEXT, levelName, levelsFrom } from "./levels.ts";
import { notKnown, readIdentity, type IdentifyRun } from "./model-identity.ts";
import { join, putBack, sameEntry, settled, without, type Arrangement, type Lines, type Placed, type Stood } from "./placing.ts";
import { UNFINISHED } from "./runs.ts";
import { ownChoiceNotice, ownChoiceText } from "./own-choice.ts";
import { oneEntry, shownAs, standsFor, type FactsOf, type LastRun, type Stands } from "./stands-for.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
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
  get(key: PoolKey): StoredEntry | null;
  /** Which of these models normal work would go to first, by the levels
   * alone (default-model-selection.ts OwnerPool). */
  first(keys: readonly PoolKey[]): PoolKey | null;
  /** The accounts with models in the pool, in the order they were added. */
  accountOrder(): string[];
  /** The model an account starts on: its engine's default, by the exact id
   * where the account lists one, and never a program's own choice where it is
   * known what that runs. */
  startsOn(engine: SelectableInstance): string;
  /** Whether this name is a program's own choice, which names no model. */
  isOwnChoice(key: Pick<PoolKey, "instanceId" | "model">): boolean;
  /** Hattera's draft as it would be made now, whatever is saved. */
  draft(engines: readonly SelectableInstance[], context?: PoolContext): PoolDraftResponse;
  /** Whether running this model on `engine` waits for the owner's yes to
   * spending money on its account, as the engine stands now. */
  waitsForYes(engine: SelectableInstance, model: string, variant?: string): boolean;
  /** The models bots were set to before accounts had a yes run on, as those
   * the owner had admitted do. Taken once per database, on its first start
   * with a yes; a model a bot is set to later needs its account's yes. */
  keepOwnModels(selections: () => readonly { instanceId: string; model: string; variant?: string }[]): void;
  /** A selection v1 already used (P1-09's import): added with
   * `added_reason = migration` and the unchecked middle tier when the pool
   * has no entry for it. Returns whether it was added. */
  addMigrated(key: PoolKey): boolean;
  /** Owner edits: tier labels, an entry's tier or vendor, removing or
   * restoring one, admitting an engine's offered models, and admission
   * rules. A vendor of null hands the entry back to its engine's catalog;
   * the next sync fills it in. A new rule admits on the next sync. A yes for
   * money names one of `engines`. */
  patch(patch: PoolPatch, engines?: readonly SelectableInstance[], context?: PoolContext): PoolResponse["version"];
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

/** What the store itself knows of an entry, with no engine to ask. */
export type StoredEntry = Omit<PoolEntry, "available" | "unavailableReason" | "auth" | "usable" | "whyNot" | "isNew" | "suggestedGroup" | "placedBy" | "olderThan" | "shownAs" | "alsoAs">;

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
  level: Level | null;
  position: number | null;
  placed_by: PlacedBy | null;
  is_new: number;
  older_than: string | null;
  same_as: string | null;
  own_choice: number;
  owner_level: Level | null;
}

interface ChangeRow {
  id: string;
  at: number;
  instance_id: string;
  model: string;
  variant: string;
  from_level: Level | null;
  to_level: Level;
  moved_json: string;
  undone: number;
}

/** A program's own choice, and the model of the account it stands for. */
export interface KnownOwnChoice {
  instanceId: string;
  own: string;
  runs: string;
  /** The model as a screen names it. */
  name: string;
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

const keyOfRow = (row: EntryRow): PoolKey => ({ instanceId: row.instance_id, model: row.model, variant: row.variant });
const keyOf = (instanceId: string, model: string, variant = ""): string => `${instanceId}\u0000${model}\u0000${variant}`;

function toEntry(row: EntryRow): StoredEntry {
  return {
    identity: readIdentity(row.identity_json),
    ...(row.resolves_to !== null ? { resolvesTo: row.resolves_to } : {}),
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

/** The owner's levels as sent: every level, each a list of entries, and no
 * entry twice. Any of them may be empty. */
function checkGroups(value: unknown): PoolGroups {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  if (Object.keys(raw).some((level) => !isLevel(level)) || LEVELS.some((level) => !Array.isArray(raw[level]))) {
    throw new PoolEditError(400, `groups has one list for each of ${LEVELS.join(", ")}`);
  }
  const seen = new Set<string>();
  return perLevel((level) => (raw[level] as unknown[]).map((item) => {
    const { instanceId, model, variant = "" } = (item ?? {}) as Partial<PoolKey>;
    if (typeof instanceId !== "string" || !instanceId || typeof model !== "string" || !model || typeof variant !== "string") throw new PoolEditError(400, "each entry of a level is { instanceId, model, variant }");
    const id = keyOf(instanceId, model, variant);
    if (seen.has(id)) throw new PoolEditError(400, `${instanceId} ${model} stands in the levels twice`);
    seen.add(id);
    return { instanceId, model, variant };
  }));
}

/** The entries of a level that stand as they were shown: those that every
 * longest run in the same order keeps. Moving one entry past others moves
 * that one alone; where it cannot be told which of two was moved, both were. */
function unmoved(before: readonly PoolKey[], after: readonly PoolKey[]): PoolKey[] {
  const text = (key: PoolKey) => keyOf(key.instanceId, key.model, key.variant);
  const placeBefore = new Map(before.map((key, index) => [text(key), index]));
  const known = after.filter((key) => placeBefore.has(text(key)));
  const place = known.map((key) => placeBefore.get(text(key))!);
  /** The longest run in order up to each entry, and from it on. */
  const upTo: number[] = [];
  place.forEach((at, index) => upTo.push(1 + Math.max(0, ...upTo.filter((_, earlier) => earlier < index && place[earlier]! < at))));
  const from: number[] = [];
  for (let index = place.length - 1; index >= 0; index -= 1) from[index] = 1 + Math.max(0, ...place.flatMap((at, later) => (later > index && at > place[index]! ? [from[later]!] : [])));
  const longest = Math.max(0, ...upTo);
  const inLongest = known.map((_, index) => upTo[index]! + from[index]! - 1 === longest);
  return known.filter((_, index) => inLongest[index] && inLongest.filter((kept, other) => kept && upTo[other] === upTo[index]).length === 1);
}

/** The owner's words for levels; an empty one takes Hattera's again. */
function checkLevelText(value: unknown): Partial<Record<Level, string>> {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : { "": "" }) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(raw).map(([level, text]) => {
    if (!isLevel(level) || typeof text !== "string" || text.trim().length > LEVEL_TEXT_MAX || /[\r\n]/.test(text.trim())) {
      throw new PoolEditError(400, `levelText gives a level (${LEVELS.join(", ")}) one line of at most ${LEVEL_TEXT_MAX} characters, or an empty one to take Hattera's again`);
    }
    return [level, text.trim()];
  }));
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
  /** Which model a run ran on, by what its engine reported. */
  identifyRun?: IdentifyRun;
  /** What the public list says of a model. Without it nothing is placed by
   * its size, and an entry is named by its exact id. */
  facts?: FactsOf;
  /** Whether a choice outside the levels still names this entry (a bot's, a
   * conversation's, the lead's): a program's own choice then stays listed
   * while nobody knows which model it is. */
  chosen?(key: Pick<PoolKey, "instanceId" | "model">): boolean;
  /** After a sync: the programs' own choices whose model is known, for the
   * choices stored outside the pool (own-choice.ts). */
  ownChoicesKnown?(choices: readonly KnownOwnChoice[]): void;
  /** One notice to the owner, once per key. */
  tell?(key: string, message: string): void;
  /** An account by the name its person gave it. */
  accountName?(instanceId: string): string;
}

const GONE = "Its program does not offer it any more.";
const NO_ACCOUNT = "Its account is not set up any more.";
const UNFINISHED_SQL = UNFINISHED.map((status) => `'${status}'`).join(", ");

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
  /** Every entry: accounts in the order they were added, each with its models
   * as its engine first listed them. */
  const rows = () => db.prepare(`SELECT e.* FROM pool_entries e JOIN (SELECT instance_id, min(added_at) AS at, min(rowid) AS id FROM pool_entries GROUP BY instance_id) a
    ON a.instance_id = e.instance_id ORDER BY a.at, a.id, e.added_at, e.rowid`).all() as unknown as EntryRow[];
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

  const levelTexts = () => JSON.parse((db.prepare("SELECT level_text_json FROM pool_meta WHERE id = 1").get() as { level_text_json: string }).level_text_json) as Partial<Record<Level, string>>;
  const inLevels = (entry: EntryRow) => entry.level !== null && entry.status !== "removed_by_owner";
  /** The levels as they are stored, whoever placed the entries. */
  function stored(all: readonly EntryRow[]): Arrangement {
    const placed = all.filter(inLevels).sort((a, b) => Number(a.position) - Number(b.position));
    return perLevel((level) => placed.filter((entry) => entry.level === level).map((entry): Placed => ({
      key: keyOfRow(entry), by: entry.placed_by ?? "hattera", olderThan: entry.older_than === null ? null : { ...keyOfRow(entry), model: entry.older_than, variant: "" },
    })));
  }
  const keysOf = (levels: Arrangement): PoolGroups => perLevel((level) => levels[level].map((item) => item.key));
  const anyIn = (levels: Record<Level, readonly unknown[]>) => LEVELS.some((level) => levels[level].length > 0);
  const groupsBy = () => (db.prepare("SELECT groups_by FROM pool_meta WHERE id = 1").get() as { groups_by: PlacedBy }).groups_by;
  const keepsUpToDate = () => Number((db.prepare("SELECT keep_up_to_date FROM pool_meta WHERE id = 1").get() as { keep_up_to_date: number }).keep_up_to_date) === 1;
  /** The name whose row stands for this one; its own while no other does. */
  const standIn = (instanceId: string, model: string) => row({ instanceId, model, variant: "" })?.same_as ?? model;
  /** An account whose program picks the model itself starts on that while
   * nobody knows which one it is: the first model it lists is a guess, and
   * can be its dearest. Once the owner has saved levels, on the first of its
   * models there. */
  function startsOn(engine: SelectableInstance): string {
    const own = ownChoiceOf(engine.models);
    const preferred = engine.models.default.trim();
    if (!own || (preferred && preferred !== own.id)) return standIn(engine.instanceId, startModel(engine.models));
    const known = row({ instanceId: engine.instanceId, model: own.id, variant: "" });
    if (known?.same_as) return known.same_as;
    const levels = stored(rows());
    const placed = groupsBy() === "owner" ? levelsFrom(DEFAULT_LEVEL).flatMap((level) => levels[level]).find(({ key }) => key.instanceId === engine.instanceId && key.variant === "") : undefined;
    return placed?.key.model ?? own.id;
  }
  /** The levels work is chosen from. With none stored, every account's own
   * default model is normal work, in the order the accounts were added. */
  function groupsInUse(all: readonly EntryRow[], engines: readonly SelectableInstance[]): Pick<PoolResponse, "groups" | "groupsBy"> {
    const levels = stored(all);
    if (anyIn(levels)) return { groups: keysOf(levels), groupsBy: groupsBy() };
    const defaults = new Map(engines.map((engine) => [engine.instanceId, startsOn(engine)]));
    return { groups: { ...keysOf(levels), normal: all.filter((entry) => entry.status !== "removed_by_owner" && entry.variant === "" && defaults.get(entry.instance_id) === entry.model).map(keyOfRow) }, groupsBy: "hattera" };
  }

  // ── Which model an entry is (stands-for.ts) ──────────────────────────

  /** What each account reported on the last finished run of each name. */
  function lastRuns(): Map<string, LastRun> {
    const found = db.prepare(`SELECT json_extract(requested_json, '$.instanceId') AS instance_id, json_extract(requested_json, '$.model') AS model, actual_model, model_identity_json, max(created_at)
      FROM runs WHERE actual_source = 'engine_reported' AND status NOT IN (${UNFINISHED_SQL}) GROUP BY 1, 2`).all() as { instance_id: string; model: string; actual_model: string; model_identity_json: string | null }[];
    return new Map(found.map((run) => {
      const kept = readIdentity(run.model_identity_json);
      // What was not known of it when it ended may be known by now.
      const identity = kept.known && kept.name !== null ? kept : options.identifyRun?.({ instanceId: run.instance_id, requested: run.model, reported: run.actual_model });
      return [keyOf(run.instance_id, run.model), { model: run.actual_model, identity: identity?.known ? identity : kept }];
    }));
  }
  type StandsOf = (entry: EntryRow) => Stands;
  function standing(engines: readonly SelectableInstance[]): StandsOf {
    const runs = lastRuns();
    const byId = new Map(engines.map((engine) => [engine.instanceId, engine.models.options]));
    return (entry) => standsFor({ model: entry.model, options: byId.get(entry.instance_id) ?? [], listed: readIdentity(entry.identity_json), resolvesTo: entry.resolves_to, run: runs.get(keyOf(entry.instance_id, entry.model)) ?? null });
  }
  const factsOf: FactsOf = (identity) => options.facts?.(identity) ?? null;
  const nameOf = (entry: EntryRow, standsOf: StandsOf) => shownAs(standsOf(entry), factsOf).name || entry.model;
  const accountName = (instanceId: string) => options.accountName?.(instanceId) ?? instanceId;

  /** One row for each model of an account: a short name gives its place to
   * the exact id, and a program's own choice to the model it is known to run.
   * One the owner removed neither gives nor takes: it stays removed, and what
   * runs under another name goes on. Returns whether anything changed. */
  function oneRowPerModel(engine: SelectableInstance, standsOf: StandsOf, at: number): boolean {
    const optionOf = (model: string) => engine.models.options.find((option) => option.id === model);
    const mine = rows().filter((entry) => entry.instance_id === engine.instanceId && entry.variant === "" && optionOf(entry.model));
    const ownId = ownChoiceOf(engine.models)?.id ?? null;
    const real = mine.filter((entry) => entry.model !== ownId && entry.status !== "removed_by_owner");
    const one = oneEntry(engine.models.options.flatMap(({ id, vendor, ownAddress }) => {
      const entry = real.find((candidate) => candidate.model === id);
      return entry ? [{ model: id, vendor, ownAddress: ownAddress === true, stands: standsOf(entry) }] : [];
    }));
    let changed = false;
    for (const entry of mine) {
      const own = entry.model === ownId;
      const sameAs = own ? modelOfOwnChoice(entry, real, one, standsOf) : one.get(entry.model) ?? entry.model;
      const next = sameAs === entry.model ? null : sameAs;
      if (next !== entry.same_as || Number(own) !== entry.own_choice) {
        db.prepare("UPDATE pool_entries SET same_as = ?, own_choice = ? WHERE instance_id = ? AND model = ? AND variant = ''").run(next, Number(own), entry.instance_id, entry.model);
        changed = true;
      }
      if (next === null || entry.status === "removed_by_owner") continue;
      const stands = row({ ...keyOfRow(entry), model: next })!;
      if (entry.owner_level !== null) {
        db.prepare("UPDATE pool_entries SET owner_level = coalesce(owner_level, ?) WHERE instance_id = ? AND model = ? AND variant = ''").run(entry.owner_level, entry.instance_id, next);
        db.prepare("UPDATE pool_entries SET owner_level = NULL WHERE instance_id = ? AND model = ? AND variant = ''").run(entry.instance_id, entry.model);
        changed = true;
      }
      if (entry.level !== null) {
        if (stands.level === null) {
          db.prepare("UPDATE pool_entries SET level = ?, position = ?, placed_by = ?, older_than = ?, is_new = 0, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ''")
            .run(entry.level, entry.position, entry.placed_by, entry.older_than, at, entry.instance_id, next);
        }
        db.prepare("UPDATE pool_entries SET older_than = ? WHERE instance_id = ? AND older_than = ?").run(next, entry.instance_id, entry.model);
        db.prepare("UPDATE pool_entries SET level = NULL, position = NULL, placed_by = NULL, older_than = NULL WHERE instance_id = ? AND model = ? AND variant = ''").run(entry.instance_id, entry.model);
        if (own) options.tell?.(ownChoiceNotice(entry.instance_id, next), ownChoiceText(accountName(entry.instance_id), nameOf(stands, standsOf)));
        changed = true;
      }
      // The yes to money it had on its own is the model's, and goes along.
      const yes = db.prepare("SELECT admitted_at FROM model_money_yes WHERE instance_id = ? AND model = ? AND variant = ''").get(entry.instance_id, entry.model) as { admitted_at: number } | undefined;
      if (yes) {
        db.prepare("INSERT OR IGNORE INTO model_money_yes (instance_id, model, variant, admitted_at) VALUES (?, ?, '', ?)").run(entry.instance_id, next, yes.admitted_at);
        db.prepare("DELETE FROM model_money_yes WHERE instance_id = ? AND model = ? AND variant = ''").run(entry.instance_id, entry.model);
        changed = true;
      }
      // What the owner had let in under this name is let in under the other.
      if (entry.status === "in_pool" && stands.status === "offered") {
        db.prepare(`UPDATE pool_entries SET status = 'in_pool', tier_source = CASE WHEN tier IS NULL THEN ? ELSE tier_source END, tier_basis = CASE WHEN tier IS NULL THEN ? ELSE tier_basis END,
          tier = coalesce(tier, ?), updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ''`).run(entry.tier_source, entry.tier_basis, entry.tier, at, entry.instance_id, next);
        changed = true;
      }
    }
    return changed;
  }
  /** The account's entry for the model its program's own choice last ran as,
   * else for the one its listing says it runs; itself while neither says, or
   * the account lists no such model. */
  function modelOfOwnChoice(own: EntryRow, real: readonly EntryRow[], one: ReadonlyMap<string, string>, standsOf: StandsOf): string {
    const { id, identity, from } = standsOf(own);
    if (id === null || (from !== "run" && from !== "listing")) return own.model;
    const same = (entry: EntryRow) => {
      const stands = standsOf(entry).one;
      return entry.model === id || entry.resolves_to === id || (stands?.id === id && identity.known && stands.identity.known && stands.identity.maker === identity.maker);
    };
    const found = real.find(same);
    return found ? one.get(found.model) ?? found.model : own.model;
  }

  // ── The draft, and keeping the levels up to date ─────────────────────

  interface Sizes {
    /** Every entry that could stand in a level, by account in their order. */
    accounts: DraftModel[][];
    byKey: Map<string, DraftModel>;
    /** Those whose account waits for the owner's yes to spending money. */
    waits: Set<string>;
    lines: Lines;
  }
  function sizes(all: readonly EntryRow[], engines: readonly SelectableInstance[], context: PoolContext, standsOf: StandsOf): Sizes {
    const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
    const waitsOn = new Map(engines.map((engine) => [engine.instanceId, waitingOn(engine)]));
    const waits = new Set<string>();
    const accounts = new Map<string, DraftModel[]>();
    for (const entry of all) {
      if (entry.status === "removed_by_owner" || entry.same_as !== null || entry.own_choice === 1) continue;
      const engine = byId.get(entry.instance_id);
      const { one } = standsOf(entry);
      const identity = one?.identity ?? readIdentity(entry.identity_json);
      const leftOut = !engine ? NO_ACCOUNT
        : readyToRun(engine, context) && engine.models.options.length > 0 && !engine.models.options.some((option) => option.id === entry.model) ? GONE : undefined;
      if (waitsOn.get(entry.instance_id)?.(entry.model, entry.variant)) waits.add(keyText(keyOfRow(entry)));
      const mode = `${identity.known && one?.id.startsWith(identity.id) ? one.id.slice(identity.id.length) : ""}${entry.variant}`;
      accounts.set(entry.instance_id, [...(accounts.get(entry.instance_id) ?? []), { key: keyOfRow(entry), identity, facts: factsOf(identity), mode, ...(leftOut ? { leftOut } : {}) }]);
    }
    const byKey = new Map([...accounts.values()].flat().map((model) => [keyText(model.key), model]));
    const get = (key: PoolKey) => byKey.get(keyText(key));
    return {
      accounts: [...accounts.values()], byKey, waits,
      lines: {
        replaces: (newer, older) => { const [b, a] = [get(newer), get(older)]; return newer.instanceId === older.instanceId && !!a && !!b && replaces(b, a); },
        released: (key) => get(key)?.facts?.released ?? "",
      },
    };
  }
  const levelIn = (groups: PoolGroups, key: PoolKey): Level | null => LEVELS.find((level) => groups[level].some((other) => sameEntry(other, key))) ?? null;
  const arranged = (draft: Draft): Arrangement => perLevel((level) => draft.groups[level].map((key): Placed => ({ key, by: "hattera", olderThan: draft.olderThan.get(keyText(key)) ?? null })));
  /** The draft the screen shows until the owner has saved levels: made from
   * every entry, as on a new install. What the owner gave a tier by hand
   * keeps the level it stands for. What an install had taken in and
   * nobody can tell the size of keeps the level its tier gave it, so that
   * accepting the draft takes no model away from the work it does. */
  function draftNow(all: readonly EntryRow[], known: Sizes): { levels: Arrangement; notPlaced: PoolDraft["notPlaced"] } {
    const draft = draftOf(known.accounts);
    let levels = arranged(draft);
    const order = new Map(all.map((entry, index) => [keyText(keyOfRow(entry)), index]));
    const kept = new Set<string>();
    for (const entry of all) {
      const key = keyOfRow(entry);
      const unknown = inLevels(entry) && !levelIn(draft.groups, key) && known.byKey.get(keyText(key))?.leftOut === undefined;
      const level = entry.status === "removed_by_owner" || entry.same_as !== null ? null : entry.owner_level ?? (unknown ? entry.level : null);
      if (level === null) continue;
      kept.add(keyText(key));
      levels = without(levels, key);
      levels[level].push({ key, by: "hattera", olderThan: null });
    }
    if (kept.size) {
      // Behind the account's other models of the level, not behind every account.
      const account = (item: Placed) => all.findIndex((entry) => entry.instance_id === item.key.instanceId);
      levels = settled(perLevel((level) => levels[level].map((item, index) => ({ item, index })).sort((a, b) => account(a.item) - account(b.item)
        || Number(kept.has(keyText(a.item.key))) - Number(kept.has(keyText(b.item.key))) || a.index - b.index).map(({ item }) => item)), known.lines);
    }
    return { levels, notPlaced: draft.notPlaced.filter(({ key }) => !kept.has(keyText(key))).sort((a, b) => order.get(keyText(a.key))! - order.get(keyText(b.key))!) };
  }
  const ownersLevels = (all: readonly EntryRow[]) => groupsBy() === "owner" && anyIn(stored(all));
  /** Where Hattera would put what stands in no level now, beside what does:
   * the draft without what the owner left out. */
  function suggested(all: readonly EntryRow[], known: Sizes): Draft {
    const leftOut = new Set(all.filter((entry) => entry.placed_by === "owner" && entry.level === null).map((entry) => keyText(keyOfRow(entry))));
    return draftOf(known.accounts.map((models) => models.filter(({ key }) => !leftOut.has(keyText(key)))));
  }
  /** The entries Hattera may place by itself: nobody has placed them or left
   * them out, they can run, and their size is known. In the draft's order. */
  function toPlace(all: readonly EntryRow[], known: Sizes, draft: Draft, engines: readonly SelectableInstance[], context: PoolContext): PoolKey[] {
    const ready = new Set(engines.filter((engine) => readyToRun(engine, context)).map((engine) => engine.instanceId));
    const open = new Set(all.filter((entry) => entry.placed_by === null && entry.level === null && ready.has(entry.instance_id)).map((entry) => keyText(keyOfRow(entry))));
    return LEVELS.flatMap((level) => draft.groups[level]).filter((key) => open.has(keyText(key)) && !known.waits.has(keyText(key)));
  }
  /** Places what is new, each with a line in the history. */
  function keepUp(engines: readonly SelectableInstance[], context: PoolContext, standsOf: StandsOf, at: number): boolean {
    const all = rows();
    let levels = stored(all);
    if (groupsBy() !== "owner" || !anyIn(levels) || !keepsUpToDate()) return false;
    const known = sizes(all, engines, context, standsOf);
    const draft = suggested(all, known);
    const placed = toPlace(all, known, draft, engines, context);
    for (const key of placed) {
      const joined = join(levels, key, known.lines, levelIn(draft.groups, key))!;
      noteChange(key, null, joined.level, joined.moved, at);
      for (const stood of joined.moved) noteChange(stood.key, stood.level, joined.level, [stood], at);
      levels = joined.levels;
    }
    if (!placed.length) return false;
    write(levels, at);
    return true;
  }
  function noteChange(key: PoolKey, from: Level | null, to: Level, moved: readonly Stood[], at: number): void {
    db.prepare("INSERT INTO level_changes (id, at, instance_id, model, variant, from_level, to_level, moved_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(ulid(at), at, key.instanceId, key.model, key.variant, from, to, JSON.stringify(moved));
  }
  const changeRow = (id: unknown): ChangeRow => {
    const found = db.prepare("SELECT * FROM level_changes WHERE id = ?").get(String(id)) as ChangeRow | undefined;
    if (!found) throw new PoolEditError(404, `there is no change ${String(id)} in the levels`);
    return found;
  };
  /** Takes back one place Hattera gave. The entry is the owner's from then
   * on, and what it had moved for stands where it stood. */
  function undo(id: unknown, engines: readonly SelectableInstance[], context: PoolContext, at: number): void {
    const change = changeRow(id);
    const key: PoolKey = { instanceId: change.instance_id, model: change.model, variant: change.variant };
    const entry = row(key);
    if (change.undone === 1 || entry?.placed_by !== "hattera" || entry.level === null) throw new PoolEditError(409, `${change.model} is not where Hattera put it any more: read the list again`);
    const all = rows();
    let levels = without(stored(all), key);
    // SAFETY: noteChange wrote it from Stood values.
    for (const stood of (JSON.parse(change.moved_json) as Stood[]).toReversed()) {
      const itself = sameEntry(stood.key, key);
      if (itself || row(stood.key)?.placed_by === "hattera") levels = putBack(levels, stood, { key: stood.key, by: itself ? "owner" : "hattera", olderThan: null });
    }
    if (change.from_level === null) put(key, null, null, "owner", at);
    write(settled(levels, sizes(all, engines, context, standing(engines)).lines), at);
    db.prepare("UPDATE level_changes SET undone = 1 WHERE id = ?").run(change.id);
  }
  /** Tells the owner, once, when a level's models are no longer listed and
   * nothing else in it can run, and what takes its work. */
  function tellWhatTakesOver(engines: readonly SelectableInstance[], context: PoolContext, standsOf: StandsOf): void {
    if (!options.tell) return;
    const all = rows();
    const { groups } = groupsInUse(all, engines);
    const byKey = new Map(all.map((entry) => [keyText(keyOfRow(entry)), entry]));
    const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
    const canRun = (key: PoolKey) => availability(byKey.get(keyText(key))!, byId, context).available && !waitingOn(byId.get(key.instanceId)!)(key.model, key.variant);
    const gone = (key: PoolKey) => {
      const engine = byId.get(key.instanceId);
      return engine !== undefined && readyToRun(engine, context) && engine.models.options.length > 0 && !engine.models.options.some((option) => option.id === key.model);
    };
    for (const level of LEVELS) {
      const left = groups[level].filter(gone);
      if (!left.length || groups[level].some(canRun)) continue;
      const next = levelsFrom(level).flatMap((other) => groups[other].map((key) => ({ key, level: other }))).find(({ key }) => canRun(key));
      const words = (key: PoolKey) => `${nameOf(byKey.get(keyText(key))!, standsOf)} in ${accountName(key.instanceId)}`;
      options.tell(`gone:${level}:${left.map(keyText).sort().join()}`, `${left.map(words).join(", ")}: not offered any more, and nothing else in the level ${levelName(level)} can run. ${next ? `${words(next.key)}, from ${levelName(next.level)}, takes its work.` : "No other level has a model that can run."}`);
    }
  }

  /** The owner's levels, whole. What stands where it was shown to them keeps
   * who placed it; what they moved, added or took out is theirs. */
  function saveGroups(value: unknown, engines: readonly SelectableInstance[], context: PoolContext, at: number): void {
    const groups = checkGroups(value);
    for (const key of LEVELS.flatMap((level) => groups[level])) {
      const entry = row(key);
      if (!entry || entry.status === "removed_by_owner") throw new PoolEditError(409, `${key.instanceId} ${key.model} is ${entry ? "removed" : "not in the model pool"}: read the list again`);
    }
    const all = rows();
    const known = sizes(all, engines, context, standing(engines));
    const inUse = groupsInUse(all, engines).groups;
    const shown = ownersLevels(all) ? stored(all) : draftNow(all, known).levels;
    const before = new Map(LEVELS.flatMap((level) => shown[level]).map((item) => [keyText(item.key), item]));
    const staying = (from: PoolGroups) => LEVELS.flatMap((level) => unmoved(from[level], groups[level])).map(keyText);
    // What the draft does not hold is compared with where work runs now.
    const kept = new Set([...staying(keysOf(shown)), ...staying(inUse).filter((key) => !before.has(key))]);
    const isNew = (key: PoolKey) => !before.has(keyText(key));
    const next: Arrangement = perLevel((level) => groups[level].map((key, index): Placed => {
      const was = before.get(keyText(key));
      const still = kept.has(keyText(key));
      const by = still ? was?.by ?? row(key)!.placed_by ?? "hattera" : "owner";
      // An older version stays behind its newer one where both stayed, or
      // both were moved. A newer one put right before it takes it along.
      const olderThan = was?.olderThan && still === kept.has(keyText(was.olderThan)) ? was.olderThan
        : by === "hattera" && !was?.olderThan ? groups[level].slice(0, index).findLast((other) => isNew(other) && known.lines.replaces(other, key)) ?? null : null;
      return { key, by, olderThan };
    }));
    for (const key of [...before.values()].map((item) => item.key).concat(LEVELS.flatMap((level) => inUse[level]))) if (!levelIn(groups, key)) put(key, null, null, "owner", at);
    write(settled(next, known.lines), at);
    setGroupsBy(anyIn(next) ? "owner" : "hattera");
  }
  /** Whose the levels are now. The tiers from before them have no say from
   * the owner's first save on. */
  function setGroupsBy(by: PlacedBy): void {
    db.prepare("UPDATE pool_meta SET groups_by = ? WHERE id = 1").run(by);
    db.prepare("UPDATE pool_entries SET owner_level = NULL WHERE owner_level IS NOT NULL").run();
  }
  function checkVersion(given: unknown): void {
    if (given !== undefined && given !== version()) throw new PoolEditError(409, "the models changed since this list was read: read it again");
  }
  /** Every place Hattera's again, from the draft as it is now. */
  function startFromDraft(engines: readonly SelectableInstance[], context: PoolContext, at: number): void {
    const levels = draftToStart(rows(), engines, context).levels;
    db.prepare("UPDATE pool_entries SET level = NULL, position = NULL, placed_by = NULL, older_than = NULL WHERE status <> 'removed_by_owner'").run();
    write(levels, at);
    setGroupsBy(anyIn(levels) ? "owner" : "hattera");
  }
  /** The draft at any time: the one shown until levels are saved, and after
   * that a new one, which knows nothing of where things stand. */
  function draftToStart(all: readonly EntryRow[], engines: readonly SelectableInstance[], context: PoolContext) {
    return draftNow(ownersLevels(all) ? all.map((entry) => ({ ...entry, level: null })) : all, sizes(all, engines, context, standing(engines)));
  }
  function put(key: PoolKey, level: Level | null, position: number | null, by: PlacedBy, at: number, olderThan: PoolKey | null = null): void {
    db.prepare("UPDATE pool_entries SET level = ?, position = ?, placed_by = ?, older_than = ?, is_new = 0, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?")
      .run(level, position, by, olderThan?.model ?? null, at, key.instanceId, key.model, key.variant);
  }
  /** Stores the levels as they stand here. An entry that stood in one and
   * does not now keeps who took it out. */
  function write(levels: Arrangement, at: number): void {
    const before = new Map(rows().map((entry) => [keyText(keyOfRow(entry)), entry]));
    db.prepare("UPDATE pool_entries SET level = NULL, position = NULL, older_than = NULL WHERE level IS NOT NULL").run();
    LEVELS.flatMap((level) => levels[level].map((item) => ({ ...item, level }))).forEach(({ key, by, olderThan, level }, position) => {
      const was = before.get(keyText(key))!;
      const same = was.level === level && was.placed_by === by && was.older_than === (olderThan?.model ?? null);
      put(key, level, position, by, same ? Number(was.updated_at) : at, olderThan);
    });
  }
  /** Before one entry is placed by hand: with nothing stored, what the owner
   * sees is stored first, so placing one does not drop the others: the draft,
   * or without one the defaults that work runs on. */
  function keepShown(engines: readonly SelectableInstance[], context: PoolContext, at: number): void {
    const all = rows();
    if (ownersLevels(all)) return;
    const { levels } = draftNow(all, sizes(all, engines, context, standing(engines)));
    if (anyIn(levels)) {
      write(levels, at);
      setGroupsBy("owner");
    } else groupsInUse(all, engines).groups.normal.forEach((key, position) => put(key, "normal", position, "hattera", at));
  }
  function waitingNow(all: readonly EntryRow[], known: Sizes, draft: Draft, engines: readonly SelectableInstance[], context: PoolContext): PoolWaiting[] {
    const levels = stored(all);
    if (keepsUpToDate() || groupsBy() !== "owner" || !anyIn(levels)) return [];
    const placeable = toPlace(all, known, draft, engines, context);
    const waiting = placeable.map((key): PoolWaiting => {
      const joined = join(levels, key, known.lines, levelIn(draft.groups, key))!;
      return { key, suggestedGroup: joined.level, replaces: joined.replaced };
    });
    // One nobody can tell the size of waits too: the owner says where.
    const unknown = all.filter((entry) => entry.is_new === 1 && entry.placed_by === null && entry.status !== "removed_by_owner").map(keyOfRow)
      .filter((key) => { const model = known.byKey.get(keyText(key)); return model !== undefined && !model.leftOut && !known.waits.has(keyText(key)) && whyNotPlaced(model) !== null; });
    return [...waiting, ...unknown.map((key) => ({ key, suggestedGroup: null, replaces: null }))];
  }
  const changesShown = (): PoolLevelChange[] => (db.prepare("SELECT * FROM level_changes ORDER BY rowid DESC LIMIT ?").all(LEVEL_CHANGES_SHOWN) as unknown as ChangeRow[]).map((change) => ({
    id: change.id, at: Number(change.at), key: { instanceId: change.instance_id, model: change.model, variant: change.variant }, from: change.from_level, to: change.to_level, undone: change.undone === 1,
  }));
  /** What an entry stands behind in the draft. */
  const shownBehind = (draft: { levels: Arrangement }, entry: EntryRow): PoolKey | null =>
    LEVELS.flatMap((level) => draft.levels[level]).find(({ key }) => sameEntry(key, keyOfRow(entry)))?.olderThan ?? null;
  const lastPosition = () => Number((db.prepare("SELECT coalesce(max(position), -1) AS last FROM pool_entries").get() as { last: number }).last);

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

  const moneyRow = (instanceId: string) => db.prepare("SELECT billing, yes_at FROM account_money WHERE instance_id = ?").get(instanceId) as
    { billing: Exclude<AccountBilling, "unknown"> | null; yes_at: number | null } | undefined;
  const yesAt = (instanceId: string) => {
    const at = moneyRow(instanceId)?.yes_at ?? null;
    return at === null ? null : Number(at);
  };
  /** The models of an account that ran before accounts had a yes: admitted by
   * the owner, unless one went back to offered since, or set somewhere. */
  const admittedBefore = (instanceId: string) => new Set((db.prepare(`SELECT m.model, m.variant FROM model_money_yes m
    LEFT JOIN pool_entries e ON e.instance_id = m.instance_id AND e.model = m.model AND e.variant = m.variant
    WHERE m.instance_id = ? AND (e.status = 'in_pool' OR (m.was_set = 1 AND e.status IS NOT 'removed_by_owner'))`).all(instanceId) as { model: string; variant: string }[])
    .map((found) => keyOf(instanceId, found.model, found.variant)));
  /** An engine that gives no answer now is paid for as when it last said. */
  const billingOf = (engine: SelectableInstance): AccountBilling => {
    const billing = accountBilling(engine, now());
    return billing === "unknown" && engine.snapshot.unconfirmed ? moneyRow(engine.instanceId)?.billing ?? billing : billing;
  };
  /** Which of an account's models wait for the owner's yes. */
  function waitingOn(engine: SelectableInstance): (model: string, variant: string) => boolean {
    if (yesAt(engine.instanceId) !== null) return () => false;
    const billing = billingOf(engine);
    const before = admittedBefore(engine.instanceId);
    return (model, variant) => !paidForAlready(engine, model, billing, now()) && !before.has(keyOf(engine.instanceId, model, variant));
  }
  /** Keeps how each account is paid for, as its engine says now. */
  function noteBilling(engines: readonly SelectableInstance[], context: PoolContext): void {
    for (const engine of engines) {
      if (engine.snapshot.unconfirmed || !readyToRun(engine, context)) continue;
      const billing = accountBilling(engine, now());
      const known = billing === "unknown" ? null : billing;
      if ((moneyRow(engine.instanceId)?.billing ?? null) === known) continue;
      db.prepare("INSERT INTO account_money (instance_id, billing) VALUES (?, ?) ON CONFLICT (instance_id) DO UPDATE SET billing = excluded.billing").run(engine.instanceId, known);
    }
  }
  function accountOf(engine: SelectableInstance, context: PoolContext): PoolAccount {
    const billing = billingOf(engine);
    const yes = yesAt(engine.instanceId);
    const own = engine.models.options.some((option) => !paidForAlready(engine, option.id, billing, now()));
    return { instanceId: engine.instanceId, billing, yesAt: yes, needsYes: yes === null && own && readyToRun(engine, context) };
  }
  function sayYes(engines: readonly SelectableInstance[], context: PoolContext, edit: NonNullable<PoolPatch["accountYes"]>, at: number): boolean {
    const instanceId = String(edit.instanceId ?? "");
    if (typeof edit.yes !== "boolean") throw new PoolEditError(400, "accountYes is { instanceId, yes: true or false }");
    const engine = engines.find((candidate) => candidate.instanceId === instanceId);
    if (edit.yes) {
      if (!engine) throw new PoolEditError(404, `there is no account ${instanceId}`);
      if (yesAt(instanceId) !== null) return false;
      if (!accountOf(engine, context).needsYes) throw new PoolEditError(409, `${instanceId} needs no yes: ${readyToRun(engine, context) ? "it does not charge per use" : "it cannot run now"}`);
      db.prepare("INSERT INTO account_money (instance_id, yes_at) VALUES (?, ?) ON CONFLICT (instance_id) DO UPDATE SET yes_at = excluded.yes_at").run(instanceId, at);
      return true;
    }
    const took = Number(db.prepare("UPDATE account_money SET yes_at = NULL WHERE instance_id = ? AND yes_at IS NOT NULL").run(instanceId).changes);
    const ended = Number(db.prepare("DELETE FROM model_money_yes WHERE instance_id = ?").run(instanceId).changes);
    return took + ended > 0;
  }

  return {
    sync(engines, context = {}) {
      return written(inTransaction(db, () => {
        const at = now();
        noteBilling(engines, context);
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
              db.prepare(`UPDATE pool_entries SET status = 'offered', admitted_by_rule = NULL, tier = ?, tier_source = 'suggested', tier_basis = ?,
                listed_free = ?, updated_at = ? WHERE instance_id = ? AND model = ? AND variant = ?`)
                .run(suggestion.tier, suggestion.basis, Number(free), at, ...where);
              demoted.push({ instanceId: entry.instance_id, model: entry.model, variant: entry.variant });
              entry.status = "offered";
              entry.admitted_by_rule = null;
              entry.tier = suggestion.tier;
              entry.tier_source = "suggested";
              entry.tier_basis = suggestion.basis;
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
        /** What an id runs (migration 0041), when its engine says. A change
         * under the same id is another model: a rule's entry goes back to
         * offered and waits for the owner, a hand-admitted one stays and
         * says what it runs now. Never silently in the pool on another
         * model. True when the entry changed. */
        const followMeaning = (entry: EntryRow, option: CatalogOption): boolean => {
          const now = option.listedAs?.trim() || null;
          if (now === null || now === entry.listed_as) return false;
          const where = [entry.instance_id, entry.model, entry.variant] as const;
          const before = entry.listed_as;
          entry.listed_as = now;
          // Nobody relies on one that was not taken in and stands in no level.
          if (before === null || (entry.status !== "in_pool" && entry.level === null)) {
            db.prepare("UPDATE pool_entries SET listed_as = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(now, ...where);
            return false;
          }
          const byRule = entry.admitted_by_rule !== null;
          db.prepare(`UPDATE pool_entries SET listed_as = ?, model_change_from = ?, model_change_to = ?, model_change_at = ?,
            status = CASE WHEN admitted_by_rule IS NULL THEN status ELSE 'offered' END, admitted_by_rule = NULL, updated_at = ?
            WHERE instance_id = ? AND model = ? AND variant = ?`).run(now, before, now, at, at, ...where);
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
        /** Notes which model the name stands for. What an earlier sync knew
         * stands while this one cannot tell (a listing that did not come),
         * unless the engine's words say that the name has moved. */
        const noteIdentity = (entry: EntryRow, option: CatalogOption, found: ModelIdentity): void => {
          const words = option.listedAs?.trim() || null;
          const keep = !found.known && (words === null || words === entry.listed_as) && readIdentity(entry.identity_json).known;
          const identity = keep ? entry.identity_json : JSON.stringify(found);
          const runs = option.resolvesTo?.trim() || (keep ? entry.resolves_to : null);
          if (identity === entry.identity_json && runs === entry.resolves_to) return;
          db.prepare("UPDATE pool_entries SET identity_json = ?, resolves_to = ? WHERE instance_id = ? AND model = ? AND variant = ?").run(identity, runs, entry.instance_id, entry.model, entry.variant);
        };
        let meaningMoved = false;
        // A model its ready engine no longer lists. An engine with no models
        // at all has not listed its catalog yet (or could not): nothing left.
        const listing = new Map(engines.filter((engine) => readyToRun(engine, context) && engine.models.options.length)
          .map((engine) => [engine.instanceId, new Set(engine.models.options.map((option) => option.id))]));
        for (const entry of known.values()) {
          if (entry.variant === "" && listing.get(entry.instance_id)?.has(entry.model) === false) {
            followPrice(entry, undefined, { tier: null, basis: "no_price" });
          }
        }
        for (const { engine, key, instanceId, option } of found) {
          const identity = options.identify?.(engine, option.id) ?? notKnown("not-recorded");
          const suggestion = suggested.get(key)!;
          const entry = known.get(key);
          const vendor = option.vendor?.trim() || null;
          if (!entry) {
            // Every new model is offered; only the owner, by hand or by a
            // rule they wrote, puts it in the pool. Price only suggests a tier.
            const rule = ruleFor(instanceId, option);
            db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, vendor, tier, tier_source, tier_basis, status, place,
              added_at, added_reason, updated_at, admitted_by_rule, listed_free, listed_as, identity_json, resolves_to, is_new) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              instanceId, option.id, vendor, rule ? rule.tier : suggestion.tier, rule ? "owner" : "suggested", rule ? "owner" : suggestion.basis,
              rule ? "in_pool" : "offered", HOST_PLACE, at, seededInstances.has(instanceId) ? "catalog_new" : "seed", at,
              rule?.id ?? null, Number(listedFree(option, at)), option.listedAs?.trim() || null, JSON.stringify(identity), option.resolvesTo?.trim() || null,
              Number(seededInstances.has(instanceId)),
            );
            known.set(key, row({ instanceId, model: option.id, variant: "" })!);
            added.push({ instanceId, model: option.id, variant: "" });
            continue;
          }
          noteIdentity(entry, option, identity);
          if (followMeaning(entry, option)) meaningMoved = true;
          followPrice(entry, option, suggestion);
          // An entry in the pool keeps its tier when its price goes unknown:
          // only a price moves it.
          const tier = suggestion.tier ?? (entry.status === "in_pool" ? entry.tier : null);
          const retier = entry.tier_source === "suggested" && (entry.tier !== tier || entry.tier_basis !== suggestion.basis);
          // An offered model that an owner's rule matches joins the pool at
          // the rule's tier, unless the owner already gave it one. Not one
          // whose id moved to another model: that waits for the owner.
          const rule = entry.status === "offered" && entry.model_change_to === null ? ruleFor(instanceId, option) : null;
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
        let renamed = false;
        const listingNow = engines.filter((engine) => listing.has(engine.instanceId));
        const standsOf = standing(engines);
        for (const engine of listingNow) if (oneRowPerModel(engine, standsOf, at)) renamed = true;
        const placed = keepUp(engines, context, standsOf, at);
        tellWhatTakesOver(engines, context, standsOf);
        if (added.length || retiered.length || demoted.length || revendored || meaningMoved || renamed || placed) bump(at);
        if (options.ownChoicesKnown) {
          const known = rows().filter((entry) => entry.own_choice === 1 && entry.same_as !== null).map((entry): KnownOwnChoice => (
            { instanceId: entry.instance_id, own: entry.model, runs: entry.same_as!, name: nameOf(row({ ...keyOfRow(entry), model: entry.same_as! })!, standsOf) }));
          if (known.length) afterCommit(db, () => options.ownChoicesKnown!(known));
        }
        return { added, retiered, demoted, version: version() };
      }));
    },
    list(engines, context = {}) {
      const byId = new Map(engines.map((engine) => [engine.instanceId, engine]));
      const waits = new Map(engines.filter((engine) => readyToRun(engine, context)).map((engine) => [engine.instanceId, waitingOn(engine)]));
      const usableNow = (entry: EntryRow, available: boolean): Pick<PoolEntry, "usable" | "whyNot"> => {
        const whyNot = entry.status === "removed_by_owner" ? "removed" as const
          : waits.get(entry.instance_id)?.(entry.model, entry.variant) ? "needs-yes" as const
            : available ? null : "unavailable" as const;
        return { usable: whyNot === null, whyNot };
      };
      const all = rows();
      const standsOf = standing(engines);
      const known = sizes(all, engines, context, standsOf);
      const inUse = groupsInUse(all, engines);
      const shown = ownersLevels(all) ? null : draftNow(all, known);
      const hint = suggested(all, known);
      const alsoAs = new Map<string, string[]>();
      for (const entry of all) {
        if (entry.same_as === null || entry.own_choice === 1) continue;
        const key = keyOf(entry.instance_id, entry.same_as);
        alsoAs.set(key, [...(alsoAs.get(key) ?? []), entry.model]);
      }
      // A program's own choice is no model: it is listed only while something
      // still runs on it and nobody knows which model that is.
      const isListed = (entry: EntryRow) => (entry.own_choice === 1 ? levelIn(inUse.groups, keyOfRow(entry)) !== null || options.chosen?.({ instanceId: entry.instance_id, model: entry.model }) === true : entry.same_as === null);
      const newerOf = (entry: EntryRow) => {
        const newer = entry.older_than === null || entry.level === null ? undefined : all.find((other) => other.instance_id === entry.instance_id && other.model === entry.older_than && other.variant === "");
        return newer && newer.level === entry.level && newer.status !== "removed_by_owner" ? keyOfRow(newer) : null;
      };
      return {
        version: version(),
        tiers: tiers(),
        premiumTargetShare: premiumTargetShare(),
        leadListCap: leadListCap(),
        rules: rules(),
        entries: all.filter(isListed).map((entry) => {
          const now = availability(entry, byId, context);
          return { ...toEntry(entry), ...now, auth: authOf(entry, byId), ...usableNow(entry, now.available), isNew: entry.is_new === 1,
            suggestedGroup: levelIn(inUse.groups, keyOfRow(entry)) ? null : levelIn(hint.groups, keyOfRow(entry)), placedBy: entry.placed_by, olderThan: shown ? shownBehind(shown, entry) : newerOf(entry),
            shownAs: shownAs(standsOf(entry), factsOf), alsoAs: alsoAs.get(keyOf(entry.instance_id, entry.model, entry.variant)) ?? [] };
        }),
        ...inUse,
        levelText: { ...LEVEL_TEXT, ...levelTexts() },
        draft: shown && { groups: keysOf(shown.levels), notPlaced: shown.notPlaced },
        keepUpToDate: keepsUpToDate(),
        waiting: waitingNow(all, known, hint, engines, context),
        levelChanges: changesShown(),
        accounts: engines.map((engine) => accountOf(engine, context)),
      };
    },
    first(keys) {
      const groups = keysOf(stored(rows()));
      const order = levelsFrom(DEFAULT_LEVEL).flatMap((level) => groups[level]);
      const wanted = new Map(keys.toReversed().map((key) => [keyOf(key.instanceId, key.variant ? key.model : standIn(key.instanceId, key.model), key.variant), key]));
      return order.flatMap((key) => wanted.get(keyOf(key.instanceId, key.model, key.variant)) ?? [])[0] ?? null;
    },
    startsOn,
    isOwnChoice: ({ instanceId, model }) => row({ instanceId, model, variant: "" })?.own_choice === 1,
    draft(engines, context = {}) {
      const { levels, notPlaced } = draftToStart(rows(), engines, context);
      return { version: version(), draft: { groups: keysOf(levels), notPlaced } };
    },
    accountOrder: () => [...new Set(rows().map((entry) => entry.instance_id))],
    // A run that still asks for a name asks for the model it stands for.
    waitsForYes: (engine, model, variant = "") => waitingOn(engine)(variant ? model : standIn(engine.instanceId, model), variant),
    keepOwnModels(selections) {
      inTransaction(db, () => {
        const at = now();
        if (Number(db.prepare("UPDATE pool_meta SET own_models_yes_at = ? WHERE id = 1 AND own_models_yes_at IS NULL").run(at).changes) === 0) return;
        const add = db.prepare(`INSERT INTO model_money_yes (instance_id, model, variant, admitted_at, was_set) VALUES (?, ?, ?, ?, 1)
          ON CONFLICT (instance_id, model, variant) DO UPDATE SET was_set = 1`);
        for (const { instanceId, model, variant } of selections()) if (instanceId && model) add.run(instanceId, model, variant ?? "", at);
      });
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
    patch(patch, engines = [], context = {}) {
      return written(inTransaction(db, () => {
        const at = now();
        let changed = false;
        let labels = tiers();
        checkVersion(patch.version);
        if (patch.startFromDraft !== undefined) {
          if (patch.startFromDraft !== true || patch.groups !== undefined) throw new PoolEditError(400, "startFromDraft is true, and goes without groups");
          startFromDraft(engines, context, at);
          changed = true;
        }
        if (patch.groups !== undefined) {
          saveGroups(patch.groups, engines, context, at);
          changed = true;
        }
        if (patch.keepUpToDate !== undefined) {
          if (typeof patch.keepUpToDate !== "boolean") throw new PoolEditError(400, "keepUpToDate is true, or false to be asked first");
          db.prepare("UPDATE pool_meta SET keep_up_to_date = ? WHERE id = 1").run(Number(patch.keepUpToDate));
          changed = true;
        }
        if (patch.undoChange !== undefined) {
          undo(patch.undoChange, engines, context, at);
          changed = true;
        }
        if (patch.confirmChanges !== undefined) {
          for (const id of patch.confirmChanges) {
            const change = changeRow(id);
            if (change.undone === 0) db.prepare("UPDATE pool_entries SET placed_by = 'owner' WHERE instance_id = ? AND model = ? AND variant = ? AND level IS NOT NULL").run(change.instance_id, change.model, change.variant);
          }
          changed = true;
        }
        if (patch.levelText !== undefined) {
          const texts = Object.fromEntries(Object.entries({ ...levelTexts(), ...checkLevelText(patch.levelText) }).filter(([, text]) => text));
          db.prepare("UPDATE pool_meta SET level_text_json = ? WHERE id = 1").run(JSON.stringify(texts));
          changed = true;
        }
        if (patch.accountYes !== undefined && sayYes(engines, context, patch.accountYes, at)) changed = true;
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
          const named = { instanceId: String(edit.instanceId ?? ""), model: String(edit.model ?? ""), variant: String(edit.variant ?? "") };
          // A short name is edited where its model is listed.
          const key = named.variant ? named : { ...named, model: standIn(named.instanceId, named.model) };
          const entry = row(key);
          if (!entry) throw new PoolEditError(404, `the pool has no entry ${key.instanceId} ${key.model}${key.variant ? ` (${key.variant})` : ""}`);
          if (edit.tier !== undefined) {
            if (!labels.includes(edit.tier)) throw new PoolEditError(400, `${edit.tier} is not a tier; the tiers are ${labels.join(", ")}`);
            db.prepare(`UPDATE pool_entries SET tier = ?, tier_source = 'owner', tier_basis = 'owner', price_change = NULL, price_change_at = NULL,
              model_change_from = NULL, model_change_to = NULL, model_change_at = NULL, updated_at = ?
              WHERE instance_id = ? AND model = ? AND variant = ?`).run(edit.tier, at, key.instanceId, key.model, key.variant);
            changed = true;
          }
          if (edit.level !== undefined) {
            if (edit.level !== null && !isLevel(edit.level)) throw new PoolEditError(400, `level is one of ${LEVELS.join(", ")}, or null for none`);
            if (row(key)!.status === "removed_by_owner" && edit.status !== "in_pool") throw new PoolEditError(409, `${key.model} is removed: restore it first`);
            keepShown(engines, context, at);
            const stands = row(key)!;
            put(key, edit.level, edit.level === null ? null : edit.level === stands.level ? stands.position : lastPosition() + 1, "owner", at);
            const all = rows();
            write(settled(stored(all), sizes(all, engines, context, standing(engines)).lines), at);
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
            refusedByAccount.delete(keyOf(key.instanceId, key.model, key.variant));
            // The owner's own word: the entry is theirs now, not a rule's,
            // and a price or model change they were shown is seen.
            const current = row(key)!;
            // Every entry that is not removed is usable. The stored word for
            // one without a tier is still "offered".
            const status = edit.status === "in_pool" && current.tier === null ? "offered" : edit.status;
            if (status !== current.status || current.admitted_by_rule !== null || current.price_change !== null || current.model_change_to !== null) {
              db.prepare(`UPDATE pool_entries SET status = ?, admitted_by_rule = NULL, price_change = NULL, price_change_at = NULL,
                model_change_from = NULL, model_change_to = NULL, model_change_at = NULL, updated_at = ?
                WHERE instance_id = ? AND model = ? AND variant = ?`).run(status, at, key.instanceId, key.model, key.variant);
              changed = true;
            }
            if (edit.status === "removed_by_owner") {
              put(key, null, null, "owner", at);
              // An older version that stood behind it has its place.
              const all = rows();
              write(settled(stored(all), sizes(all, engines, context, standing(engines)).lines), at);
            }
            // Removing it also takes back the yes it had on its own.
            if (edit.status === "removed_by_owner") db.prepare("DELETE FROM model_money_yes WHERE instance_id = ? AND model = ? AND variant = ?").run(key.instanceId, key.model, key.variant);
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
