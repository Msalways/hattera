import { createHash } from "node:crypto";
import { z } from "zod";

// References are opaque IDs or credential-free HTTPS URLs, never raw output.
const reference = z.string().min(1).refine((value) => {
  if (!value.includes("://")) return /^[\w.-]+$/.test(value);
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
});
const timestamp = z.string().refine((value) => {
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|([+-])(\d\d):(\d\d))$/.exec(value);
  if (!parts) return false;
  const [, year, month, day, hour, minute, second, , zoneHour, zoneMinute] = parts;
  const m = Number(month), d = Number(day), y = Number(year);
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate() &&
    Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59 &&
    (!zoneHour || (Number(zoneHour) <= 23 && Number(zoneMinute) <= 59)) && Number.isFinite(Date.parse(value));
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
// Opaque nonsecret handles only: never emails, URLs or filesystem paths.
const bindingId = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/);
const billingClass = z.enum(["free", "subscription-quota", "metered-paid", "unknown"]);
const factValue = z.json();
const priceValue = z.array(z.strictObject({ currency: idValue(), unit: idValue(), amount: z.number().finite().nonnegative() }));
const hierarchyValue = z.strictObject({ providerScope: idValue(), rankOrBand: z.union([idValue(), z.number().finite()]), mappingEvidence: reference });
const suitabilityValue = z.strictObject({ orchestration: z.boolean().nullable(), execution: z.boolean().nullable(), verification: z.boolean().nullable(), complexityScope: z.array(z.enum(["low", "medium", "high"])).refine((values) => new Set(values).size === values.length), qualificationRefs: z.array(reference) });
const factValues = {
  upstream: idValue(), billingRoute: bindingId, costClass: billingClass,
  accountPrices: priceValue, advertisedPrices: priceValue, toolUse: z.boolean(), imageInput: z.boolean(),
  contextTokens: z.number().int().positive().safe(), maturity: idValue(), hierarchy: idValue(),
  providerHierarchy: hierarchyValue, taskSuitability: suitabilityValue,
};

export const routingFactSchema = z.strictObject({
  value: factValue,
  evidenceRef: reference.nullable(),
  basis: z.string().min(1),
  observedAt: timestamp.nullable(),
  validUntil: timestamp.nullable(),
  confidence: z.enum(["observed", "owner-attested", "unknown"]),
  sourceKind: z.enum(["driver-report", "owner-attestation", "static-fallback", "cache"]).nullable(),
  sourceIdentity: reference.nullable(),
  catalogBinding: hash.nullable(),
}).superRefine((fact, ctx) => {
  if (fact.value === null) {
    if (fact.confidence !== "unknown" || fact.basis !== "unreported" || fact.evidenceRef !== null || fact.observedAt !== null || fact.validUntil !== null || fact.sourceKind !== null || fact.sourceIdentity !== null || fact.catalogBinding !== null) {
      ctx.addIssue({ code: "custom", message: "Unknown facts must remain unreported" });
    }
  } else if (!fact.evidenceRef || !fact.observedAt || !fact.validUntil || !fact.sourceKind || !fact.sourceIdentity || !fact.catalogBinding || fact.confidence === "unknown" || Date.parse(fact.validUntil) <= Date.parse(fact.observedAt)) {
    ctx.addIssue({ code: "custom", message: "Reported facts require currentness and source bindings" });
  }
  if ((fact.sourceKind === "driver-report" && fact.confidence !== "observed") ||
      (fact.sourceKind === "owner-attestation" && fact.confidence !== "owner-attested")) {
    ctx.addIssue({ code: "custom", message: "Confidence must match the reported source" });
  }
});

export const routingFactsSchema = z.strictObject({
  upstream: routingFactSchema,
  billingRoute: routingFactSchema,
  costClass: routingFactSchema,
  accountPrices: routingFactSchema,
  advertisedPrices: routingFactSchema,
  toolUse: routingFactSchema,
  imageInput: routingFactSchema,
  contextTokens: routingFactSchema,
  maturity: routingFactSchema,
  hierarchy: routingFactSchema,
  providerHierarchy: routingFactSchema,
  taskSuitability: routingFactSchema,
}).superRefine((facts, ctx) => {
  for (const [field, validator] of Object.entries(factValues)) {
    const fact = facts[field as keyof typeof facts];
    if (fact.value !== null && !validator.safeParse(fact.value).success) ctx.addIssue({ code: "custom", path: [field, "value"], message: "Invalid fact value" });
  }
});

function idValue() { return z.string().min(1).max(256); }

export type RoutingFact = z.infer<typeof routingFactSchema>;
export type RoutingFacts = z.infer<typeof routingFactsSchema>;

const id = z.string().min(1).max(256);
const integer = z.number().int().nonnegative().safe();
const uniqueStrings = z.array(id).max(256).refine((values) => new Set(values).size === values.length, "Duplicate set entry");
const costClasses = z.array(billingClass).max(256).refine((values) => new Set(values).size === values.length, "Duplicate set entry");
const selectors = uniqueStrings;
const stage = z.enum(["orchestrate", "execute", "verify", "integrate"]);
const complexity = z.enum(["low", "medium", "high"]);
export const delegationProfileSchema = z.strictObject({
  slice: id,
  workKind: id,
  complexity,
  delegationStage: stage,
  needs: z.strictObject({ tools: z.boolean(), imageInput: z.boolean(), contextTokens: z.number().int().positive().safe().nullable() }),
  acceptanceIds: uniqueStrings.refine((values) => values.length > 0),
  briefHash: hash,
  budget: id,
});
const rules = z.strictObject({
  upstreamAllow: uniqueStrings,
  upstreamDeny: uniqueStrings,
  costClasses,
  selectorAllow: selectors,
  selectorDeny: selectors,
  includeFutureMatchingModels: z.boolean(),
});

export const providerGrantSchema = z.strictObject({
  instanceId: id,
  instanceGeneration: integer,
  revision: integer,
  status: z.enum(["active", "revoked"]),
  scope: z.literal("workspace"),
  ownerSource: reference,
  approvedAt: timestamp,
  rules,
  execution: z.strictObject({
    delegationUses: z.array(stage).refine((v) => new Set(v).size === v.length),
    complexityScope: z.array(complexity).refine((v) => new Set(v).size === v.length),
    unknownQuotaMode: z.enum(["exclude", "bounded-sequential"]),
    quotaReserve: z.number().finite().nonnegative().nullable(),
  }),
});

const scope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("factory-project"), workspaceId: id, installationId: id, projectId: id, bindingRevision: integer }),
  z.strictObject({ kind: z.literal("native-task"), workspaceId: id, groupId: id.nullable(), threadId: id }),
]);
const projectRouting = z.strictObject({
  scope,
  revision: integer,
  constraints: z.strictObject({ upstreamAllow: uniqueStrings, upstreamDeny: uniqueStrings, costClasses, selectorAllow: selectors, selectorDeny: selectors }),
  workflow: z.strictObject({ enabled: z.boolean() }),
  ownerSource: reference,
  updatedAt: timestamp,
});
export const routeIdentitySchema = z.strictObject({
  workspaceId: id, instanceId: id, instanceGeneration: integer, driverKind: id,
  selector: id, upstreamId: id.nullable(), billingRouteId: bindingId.nullable(), routeScope: id,
});
const factFields = ["upstream", "billingRoute", "costClass", "accountPrices", "advertisedPrices", "toolUse", "imageInput", "contextTokens", "maturity", "hierarchy", "providerHierarchy", "taskSuitability"] as const;
const excludedClaim = z.strictObject({ field: z.enum(factFields), claim: routingFactSchema, reason: id }).superRefine(({ field, claim }, ctx) => {
  if (claim.value !== null && !factValues[field].safeParse(claim.value).success) ctx.addIssue({ code: "custom", path: ["claim", "value"], message: "Invalid excluded fact value" });
});
const reportedFacts = z.strictObject({
  upstream: factValues.upstream.optional(), billingRoute: factValues.billingRoute.optional(), costClass: factValues.costClass.optional(),
  accountPrices: factValues.accountPrices.optional(), advertisedPrices: factValues.advertisedPrices.optional(),
  toolUse: factValues.toolUse.optional(), imageInput: factValues.imageInput.optional(), contextTokens: factValues.contextTokens.optional(),
  maturity: factValues.maturity.optional(), hierarchy: factValues.hierarchy.optional(),
  providerHierarchy: factValues.providerHierarchy.optional(), taskSuitability: factValues.taskSuitability.optional(),
});
const reportedFields = z.strictObject({ id, provider: id.nullable(), contextWindow: z.number().int().positive().nullable(), variants: z.array(z.json()), reportedFacts: reportedFacts.optional() });
export const routingRowSchema = z.strictObject({
  identity: routeIdentitySchema,
  origin: z.enum(["live-reported", "cached", "static", "configured", "owner-attested"]),
  reportedModelFields: reportedFields,
  facts: routingFactsSchema,
  excludedClaims: z.array(excludedClaim),
});
const capabilities = z.strictObject({ tools: z.boolean().nullable(), images: z.boolean().nullable(), efforts: uniqueStrings, variants: uniqueStrings });
const quotaObservation = z.strictObject({
  billingRouteId: bindingId, poolId: bindingId, windowId: bindingId,
  remaining: z.number().finite().nonnegative().nullable(), observedAt: timestamp, validUntil: timestamp,
  sourceKind: z.enum(["driver-report", "owner-attestation", "static-fallback", "cache"]),
  sourceIdentity: reference, evidenceRef: reference,
}).refine((quota) => Date.parse(quota.validUntil) > Date.parse(quota.observedAt), "Invalid quota validity");
const instance = z.strictObject({
  instanceId: id, instanceGeneration: integer, driverKind: id,
  rawHash: hash,
  adapterCapabilities: capabilities,
  readiness: z.strictObject({ state: id, observedAt: timestamp, validUntil: timestamp }),
  quotaObservations: z.array(quotaObservation),
  rows: z.array(routingRowSchema),
});
const lifecycle = z.strictObject({ identity: routeIdentitySchema, generation: integer, retired: z.boolean() });
export const routingCatalogSchema = z.strictObject({
  schema: z.literal("hattera-routing-catalog/1"), workspaceId: id, generation: integer,
  observedAt: timestamp, validUntil: timestamp, policyRevision: integer, policyHash: hash,
  contentHash: hash, instances: z.array(instance), policies: z.array(providerGrantSchema),
  projectRouting: z.array(projectRouting), lifecycle: z.array(lifecycle), envelopeHash: hash,
});
export type RoutingCatalog = z.infer<typeof routingCatalogSchema>;
export type ProviderGrant = z.infer<typeof providerGrantSchema>;
export type RoutingRow = z.infer<typeof routingRowSchema>;

export function parseProviderGrant(value: unknown): ProviderGrant | null {
  const result = providerGrantSchema.safeParse(value);
  return result.success ? result.data : null;
}

/** Canonical JSON sorts object keys by UTF-16 ordinal and keeps array order. */
export function canonicalJson(value: z.infer<ReturnType<typeof z.json>>): string {
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Nonfinite JSON number");
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value !== "object") throw new TypeError("Invalid JSON value");
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(",")}}`;
}
export function canonicalHash(value: z.infer<ReturnType<typeof z.json>>): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

// JSON.parse alone silently accepts duplicate keys. Validate the grammar first,
// then walk the original text so equivalent escaped keys cannot overwrite one another.
export function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  canonicalJson(value as z.infer<ReturnType<typeof z.json>>);
  let pos = 0;
  const whitespace = () => { while (/\s/.test(text[pos] ?? "") && pos < text.length) pos++; };
  const string = (): string => {
    const start = pos++;
    while (pos < text.length) {
      if (text[pos] === "\\") { pos += 2; continue; }
      if (text[pos++] === '"') return JSON.parse(text.slice(start, pos)) as string;
    }
    throw new Error("Invalid JSON string");
  };
  const walk = (): void => {
    whitespace();
    if (text[pos] === '"') { string(); return; }
    if (text[pos] === "{") {
      pos++; whitespace();
      const keys = new Set<string>();
      if (text[pos] === "}") { pos++; return; }
      while (true) {
        whitespace();
        const key = string();
        if (keys.has(key)) throw new Error("Duplicate JSON object key");
        keys.add(key); whitespace(); pos++; walk(); whitespace();
        if (text[pos++] === "}") return;
      }
    }
    if (text[pos] === "[") {
      pos++; whitespace();
      if (text[pos] === "]") { pos++; return; }
      while (true) {
        walk(); whitespace();
        if (text[pos++] === "]") return;
      }
    }
    while (pos < text.length && !/[\s,}\]]/.test(text[pos]!)) pos++;
  };
  walk();
  return value;
}

const byKey = <T>(values: T[], key: (value: T) => unknown): T[] => [...values].sort((a, b) => {
  const compare = (left: unknown, right: unknown): number => {
    if (Array.isArray(left) && Array.isArray(right)) {
      for (let i = 0; i < Math.min(left.length, right.length); i++) {
        const order = compare(left[i], right[i]);
        if (order) return order;
      }
      return left.length - right.length;
    }
    if (typeof left === "number" && typeof right === "number") return left - right;
    if (typeof left === "string" && typeof right === "string") return left < right ? -1 : left > right ? 1 : 0;
    const l = canonicalJson(left as z.infer<ReturnType<typeof z.json>>);
    const r = canonicalJson(right as z.infer<ReturnType<typeof z.json>>);
    return l < r ? -1 : l > r ? 1 : 0;
  };
  return compare(key(a), key(b));
});
const identityKey = (identity: z.infer<typeof routeIdentitySchema>) => [identity.workspaceId, identity.instanceId, identity.instanceGeneration, identity.driverKind, identity.selector, identity.upstreamId, identity.billingRouteId, identity.routeScope];
const normalizeRules = <T extends { upstreamAllow: string[]; upstreamDeny: string[]; costClasses: string[]; selectorAllow: string[]; selectorDeny: string[] }>(value: T): T => ({
  ...value, upstreamAllow: [...value.upstreamAllow].sort(), upstreamDeny: [...value.upstreamDeny].sort(),
  costClasses: [...value.costClasses].sort(), selectorAllow: [...value.selectorAllow].sort(), selectorDeny: [...value.selectorDeny].sort(),
});
function normalizedPolicy(grant: ProviderGrant): ProviderGrant {
  return { ...grant, rules: normalizeRules(grant.rules), execution: { ...grant.execution, delegationUses: [...grant.execution.delegationUses].sort(), complexityScope: [...grant.execution.complexityScope].sort() } };
}
function normalizedProjects(projects: RoutingCatalog["projectRouting"]): RoutingCatalog["projectRouting"] {
  return byKey(projects.map((project) => ({ ...project, constraints: normalizeRules(project.constraints) })), (project) => project.scope);
}
const claimProjection = (fact: RoutingFact, field?: string) => {
  let value = fact.value;
  if (field === "taskSuitability" && value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.complexityScope)) {
    value = { ...value, complexityScope: [...value.complexityScope].sort() };
  }
  return { value, basis: fact.basis, confidence: fact.confidence, sourceKind: fact.sourceKind, sourceIdentity: fact.sourceIdentity, validUntil: fact.validUntil };
};
export function contentProjection(catalog: RoutingCatalog) {
  return {
    schema: catalog.schema, workspaceId: catalog.workspaceId,
    instances: byKey(catalog.instances.map((item) => ({
      instanceId: item.instanceId, instanceGeneration: item.instanceGeneration, driverKind: item.driverKind,
      adapterCapabilities: { ...item.adapterCapabilities, efforts: [...item.adapterCapabilities.efforts].sort(), variants: [...item.adapterCapabilities.variants].sort() },
      rows: byKey(item.rows.map((entry) => ({
        identity: entry.identity, origin: entry.origin,
        facts: Object.fromEntries(Object.entries(entry.facts).map(([key, fact]) => [key, claimProjection(fact, key)])),
        excludedClaims: byKey(entry.excludedClaims.map((excluded) => ({ field: excluded.field, claim: claimProjection(excluded.claim, excluded.field), reason: excluded.reason })), (excluded) => [excluded.field, excluded.claim.sourceKind, excluded.claim.sourceIdentity, excluded.claim]),
      })), (entry) => identityKey(entry.identity)),
    })), (item) => [item.instanceId, item.instanceGeneration, item.driverKind]),
    policies: byKey(catalog.policies.map(normalizedPolicy), (grant) => [grant.instanceId, grant.instanceGeneration]),
    projectRouting: normalizedProjects(catalog.projectRouting), lifecycle: byKey(catalog.lifecycle, (entry) => [identityKey(entry.identity), entry.generation, entry.retired]),
  };
}

export function policyHash(catalog: RoutingCatalog): string {
  return canonicalHash({ schema: "provider-policy/1", workspaceId: catalog.workspaceId, policies: byKey(catalog.policies.map(normalizedPolicy), (grant) => [grant.instanceId, grant.instanceGeneration]), projectRouting: normalizedProjects(catalog.projectRouting) });
}

const rawDiscovery = z.strictObject({
  workspaceId: id, instanceId: id, instanceGeneration: integer, driverKind: id,
  rows: z.array(z.strictObject({ identity: routeIdentitySchema, reportedModelFields: reportedFields })),
});
export function rawDiscoveryHash(value: unknown): string | null {
  const result = rawDiscovery.safeParse(value);
  if (!result.success) return null;
  const input = result.data;
  const identities = input.rows.map((entry) => canonicalJson(entry.identity));
  if (new Set(identities).size !== identities.length || input.rows.some(({ identity }) =>
    identity.workspaceId !== input.workspaceId || identity.instanceId !== input.instanceId ||
    identity.instanceGeneration !== input.instanceGeneration || identity.driverKind !== input.driverKind)) return null;
  return canonicalHash({ ...input, rows: byKey(input.rows, (entry) => identityKey(entry.identity)) });
}

export function parseRoutingCatalogJson(text: string): RoutingCatalog | null {
  try { return parseRoutingCatalog(parseUniqueJson(text)); } catch { return null; }
}

export function parseRoutingCatalog(value: unknown): RoutingCatalog | null {
  const parsed = routingCatalogSchema.safeParse(value);
  if (!parsed.success) return null;
  const catalog = parsed.data;
  const unique = (values: unknown[]) => new Set(values.map((v) => canonicalJson(v as z.infer<ReturnType<typeof z.json>>))).size === values.length;
  if (!unique(catalog.instances.map((v) => [v.instanceId, v.instanceGeneration, v.driverKind])) ||
      !unique(catalog.policies.map((v) => [v.instanceId, v.instanceGeneration])) ||
      !unique(catalog.projectRouting.map((v) => v.scope)) || !unique(catalog.lifecycle.map((v) => [v.identity, v.generation])) ||
      catalog.instances.some((v) => !unique(v.rows.map((r) => r.identity)) || Date.parse(v.readiness.validUntil) <= Date.parse(v.readiness.observedAt) || v.rows.some((r) => r.identity.workspaceId !== catalog.workspaceId || r.identity.instanceId !== v.instanceId || r.identity.instanceGeneration !== v.instanceGeneration || r.identity.driverKind !== v.driverKind || !unique(r.excludedClaims) || r.excludedClaims.some((claim) => claim.reason === "conflict" && r.facts[claim.field].value !== null))) ||
      catalog.projectRouting.some((v) => v.scope.workspaceId !== catalog.workspaceId) ||
      catalog.lifecycle.some((v) => v.identity.workspaceId !== catalog.workspaceId) ||
      Date.parse(catalog.validUntil) <= Date.parse(catalog.observedAt)) return null;
  for (const instance of catalog.instances) {
    const accounts = new Set(instance.rows.map((row) => row.identity.billingRouteId).filter((value) => value !== null));
    if (!unique(instance.quotaObservations.map((quota) => [quota.billingRouteId, quota.poolId, quota.windowId])) ||
      instance.quotaObservations.some((quota) => !accounts.has(quota.billingRouteId))) return null;
    const rawHash = rawDiscoveryHash({ workspaceId: catalog.workspaceId, instanceId: instance.instanceId, instanceGeneration: instance.instanceGeneration, driverKind: instance.driverKind, rows: instance.rows.map(({ identity, reportedModelFields }) => ({ identity, reportedModelFields })) });
    if (rawHash !== instance.rawHash || instance.rows.some((row) =>
      [...Object.values(row.facts), ...row.excludedClaims.map((excluded) => excluded.claim)].some((fact) => fact.catalogBinding !== null && fact.catalogBinding !== rawHash) ||
      Object.entries(row.facts).some(([field, fact]) => {
        if (fact.value === null || fact.sourceKind !== "driver-report") return false;
        const reported = row.reportedModelFields.reportedFacts?.[field as keyof z.infer<typeof reportedFacts>];
        return reported === undefined || canonicalJson(reported) !== canonicalJson(fact.value);
      }))) return null;
  }
  const { envelopeHash, ...envelope } = catalog;
  if (canonicalHash(envelope) !== envelopeHash || policyHash(catalog) !== catalog.policyHash || canonicalHash(contentProjection(catalog)) !== catalog.contentHash) return null;
  return catalog;
}
