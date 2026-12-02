import { describe, expect, it } from "vitest";
import { canonicalHash, contentProjection, delegationProfileSchema, parseRoutingCatalog, parseRoutingCatalogJson, parseUniqueJson, policyHash, providerGrantSchema, rawDiscoveryHash, routingCatalogSchema, routingFactSchema, type RoutingCatalog } from "./provider-policy.ts";

const unknown = {
  value: null, evidenceRef: null, basis: "unreported", observedAt: null,
  validUntil: null, confidence: "unknown", sourceKind: null,
  sourceIdentity: null, catalogBinding: null,
};

describe("routing facts", () => {
  it("keeps an unreported fact unknown", () => {
    expect(routingFactSchema.safeParse(unknown).success).toBe(true);
    expect(routingFactSchema.safeParse({ ...unknown, confidence: "observed" }).success).toBe(false);
  });

  it("requires evidence and a valid bounded binding for a reported claim", () => {
    const observed = {
      ...unknown, value: true, evidenceRef: "fixture-1", basis: "reported",
      observedAt: "2026-01-01T00:00:00Z", validUntil: "2026-02-01T00:00:00Z",
      confidence: "observed", sourceKind: "driver-report", sourceIdentity: "fixture-driver",
      catalogBinding: "a".repeat(64),
    };
    expect(routingFactSchema.safeParse(observed).success).toBe(true);
    expect(routingFactSchema.safeParse({ ...observed, catalogBinding: null }).success).toBe(false);
    expect(routingFactSchema.safeParse({ ...observed, validUntil: observed.observedAt }).success).toBe(false);
    expect(routingFactSchema.safeParse({ ...observed, confidence: "owner-attested" }).success).toBe(false);
    expect(routingFactSchema.safeParse({ ...observed, evidenceRef: "https://user:pass@example.com/" }).success).toBe(false);
  });
});

const grant = {
  instanceId: "driver-a", instanceGeneration: 1, revision: 1, status: "active", scope: "workspace",
  ownerSource: "owner-proof", approvedAt: "2026-01-01T00:00:00Z",
  rules: { upstreamAllow: ["up-b", "up-a"], upstreamDeny: ["up-denied"], costClasses: ["subscription-quota"], selectorAllow: ["*"], selectorDeny: [], includeFutureMatchingModels: false },
  execution: { delegationUses: ["verify", "execute"], complexityScope: ["medium", "low"], unknownQuotaMode: "exclude", quotaReserve: null },
};
function emptyCatalog(): RoutingCatalog {
  const base = routingCatalogSchema.parse({
    schema: "hattera-routing-catalog/1", workspaceId: "fixture", generation: 1,
    observedAt: "2026-01-01T00:00:00Z", validUntil: "2026-02-01T00:00:00Z", policyRevision: 1,
    policyHash: "0".repeat(64), contentHash: "0".repeat(64), envelopeHash: "0".repeat(64),
    instances: [], policies: [grant], projectRouting: [], lifecycle: [],
  });
  base.policyHash = policyHash(base);
  base.contentHash = canonicalHash(contentProjection(base));
  const { envelopeHash: _omitted, ...envelope } = base;
  base.envelopeHash = canonicalHash(envelope);
  return base;
}

describe("synthetic routing contracts", () => {
  it("preserves upstream-deny and subscription facts without deriving capability", () => {
    const parsed = providerGrantSchema.parse(grant);
    expect(parsed.rules.upstreamDeny).toEqual(["up-denied"]);
    expect(parsed.rules.costClasses).toEqual(["subscription-quota"]);
    expect(providerGrantSchema.safeParse({ ...grant, rules: { ...grant.rules, upstreamAllow: ["x", "x"] } }).success).toBe(false);
    expect(providerGrantSchema.safeParse({ ...grant, execution: { ...grant.execution, costClassOrder: ["free"] } }).success).toBe(false);
  });

  it("normalizes declared sets in policy and content hashes, while detecting corruption", () => {
    const catalog = emptyCatalog();
    expect(parseRoutingCatalog(catalog)).toEqual(catalog);
    const changed = structuredClone(catalog);
    changed.policies[0]!.rules.upstreamAllow.reverse();
    expect(policyHash(changed)).toBe(catalog.policyHash);
    expect(canonicalHash(contentProjection(changed))).toBe(catalog.contentHash);
    expect(parseRoutingCatalog(changed)).toBeNull(); // envelope covers the actual byte-level data
    changed.policies[0]!.rules.upstreamAllow.push("different");
    expect(policyHash(changed)).not.toBe(catalog.policyHash);
    expect(parseRoutingCatalog({ ...catalog, contentHash: "a".repeat(64) })).toBeNull();
  });

  it("rejects duplicate keys, including escaped equivalents, and unknown envelope fields", () => {
    expect(() => parseUniqueJson('{"id":1,"\\u0069d":2}')).toThrow();
    expect(parseRoutingCatalogJson('{"schema":1,"schema":2}')).toBeNull();
    expect(parseRoutingCatalog({ ...emptyCatalog(), extra: true })).toBeNull();
  });

  it("binds raw discovery to the complete route and reported data", () => {
    const identity = { workspaceId: "fixture", instanceId: "driver-a", instanceGeneration: 1, driverKind: "fake", selector: "model", upstreamId: null, billingRouteId: null, routeScope: "workspace" };
    const raw = { workspaceId: "fixture", instanceId: "driver-a", instanceGeneration: 1, driverKind: "fake", rows: [{ identity, reportedModelFields: { id: "model", provider: null, contextWindow: null, variants: [] } }] };
    const first = rawDiscoveryHash(raw);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(rawDiscoveryHash({ ...raw, rows: [raw.rows[0], raw.rows[0]] })).toBeNull();
    expect(rawDiscoveryHash({ ...raw, rows: [{ ...raw.rows[0], identity: { ...identity, billingRouteId: "account-2" } }] })).not.toBe(first);
  });

  it("unknown-hard-need remains unknown and raw binding corruption rejects a nonempty catalog", () => {
    const identity = { workspaceId: "fixture", instanceId: "driver-a", instanceGeneration: 1, driverKind: "fake", selector: "model", upstreamId: null, billingRouteId: null, routeScope: "workspace" };
    const reportedModelFields = { id: "model", provider: null, contextWindow: null, variants: [] };
    const rawHash = rawDiscoveryHash({ workspaceId: "fixture", instanceId: "driver-a", instanceGeneration: 1, driverKind: "fake", rows: [{ identity, reportedModelFields }] });
    const facts = Object.fromEntries(["upstream", "billingRoute", "costClass", "accountPrices", "advertisedPrices", "toolUse", "imageInput", "contextTokens", "maturity", "hierarchy", "providerHierarchy", "taskSuitability"].map((field) => [field, unknown]));
    const catalog = routingCatalogSchema.parse({
      ...emptyCatalog(), instances: [{ instanceId: "driver-a", instanceGeneration: 1, driverKind: "fake", rawHash,
        adapterCapabilities: { tools: true, images: true, efforts: [], variants: [] },
        readiness: { state: "available", observedAt: "2026-01-01T00:00:00Z", validUntil: "2026-02-01T00:00:00Z" },
        rows: [{ identity, reportedModelFields, origin: "live-reported", facts, excludedClaims: [] }] }],
    });
    catalog.contentHash = canonicalHash(contentProjection(catalog));
    const { envelopeHash: _omit, ...envelope } = catalog;
    catalog.envelopeHash = canonicalHash(envelope);
    expect(parseRoutingCatalog(catalog)?.instances[0]?.rows[0]?.facts.toolUse.value).toBeNull();
    const corrupted = structuredClone(catalog);
    corrupted.instances[0]!.rows[0]!.reportedModelFields.id = "other";
    const { envelopeHash: _ignored, ...modifiedEnvelope } = corrupted;
    corrupted.envelopeHash = canonicalHash(modifiedEnvelope);
    expect(parseRoutingCatalog(corrupted)).toBeNull();
    const unsupported = structuredClone(catalog);
    unsupported.instances[0]!.rows[0]!.facts.toolUse = {
      value: true, evidenceRef: "fixture-claim", basis: "reported", observedAt: "2026-01-01T00:00:00Z",
      validUntil: "2026-02-01T00:00:00Z", confidence: "observed", sourceKind: "driver-report",
      sourceIdentity: "fixture-driver", catalogBinding: rawHash,
    };
    unsupported.contentHash = canonicalHash(contentProjection(unsupported));
    const { envelopeHash: _discarded, ...unsupportedEnvelope } = unsupported;
    unsupported.envelopeHash = canonicalHash(unsupportedEnvelope);
    expect(parseRoutingCatalog(unsupported)).toBeNull();
  });

  it("requires an explicit stage, hard needs and bounded acceptance", () => {
    const profile = { slice: "N1", workKind: "implement", complexity: "medium", delegationStage: "execute", needs: { tools: true, imageInput: false, contextTokens: null }, acceptanceIds: ["A3"], briefHash: "a".repeat(64), budget: "balanced" };
    expect(delegationProfileSchema.safeParse(profile).success).toBe(true);
    expect(delegationProfileSchema.safeParse({ ...profile, acceptanceIds: [] }).success).toBe(false);
    expect(delegationProfileSchema.safeParse({ ...profile, delegationStage: "model-name" }).success).toBe(false);
  });
});
