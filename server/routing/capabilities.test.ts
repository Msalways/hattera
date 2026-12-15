// P1-03: the engine capability registry is a pure read of what each driver
// declares and what its snapshot says. These cases pin the rules the router
// will lean on: an undeclared fact is null (never a default), sign-in need
// comes from the driver's declaration, and a fact resting on a protocol
// schema says so.
import { describe, expect, it } from "vitest";

import type { ProviderAdapter } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import { APPROVAL_MODES, supportsApprovalMode } from "../../shared/approval-mode.ts";
import { TOOL_SCOPE_SUPPORT } from "../../shared/tool-scope-support.ts";
import { engineCapability } from "./capabilities.ts";

type Declared = ProviderAdapter["capabilities"];

const engine = (over: Partial<SelectableInstance> = {}): SelectableInstance => ({
  instanceId: "engine-1",
  driverKind: "opencodeGo",
  snapshot: { state: "available", authenticated: true },
  models: { default: "", options: [] },
  ...over,
});

describe("engineCapability", () => {
  it("returns null for every fact the driver does not declare, never a default", () => {
    const declared: Declared = { sessionModelSwitch: "unsupported" };
    const record = engineCapability(engine(), declared);
    expect(record).toMatchObject({
      sessionModelSwitch: "unsupported",
      needsLogin: null,
      images: null,
      agentsMcp: null,
      oneShot: null,
      effortLevels: null,
      variants: null,
      contextWindow: null,
      vendors: null,
      provenance: {},
    });
  });

  it("has no adapter facts at all for an instance with no live driver", () => {
    const record = engineCapability(
      engine({ driverKind: "someRetiredDriver", snapshot: { state: "unavailable", reason: "unknown driver" } }),
      null,
    );
    expect(record).toEqual({
      instanceId: "engine-1",
      driverKind: "someRetiredDriver",
      vendors: null,
      needsLogin: null,
      state: "unavailable",
      reason: "unknown driver",
      sessionModelSwitch: null,
      effortLevels: null,
      variants: null,
      toolScopeSupport: null,
      approvalModes: null,
      perCallEnforcement: null,
      images: null,
      contextWindow: null,
      agentsMcp: null,
      oneShot: null,
      place: "host",
      provenance: {},
      catalog: null,
    });
  });

  it("reads per-call enforcement from the stored check, never from the driver kind; unknown without one (model facts, rule 5)", () => {
    const declared: Declared = { sessionModelSwitch: "unsupported" };
    // No stored fact: unknown for every engine, whatever it is.
    expect(engineCapability(engine({ driverKind: "claudeAgent" }), declared).perCallEnforcement).toBeNull();
    expect(engineCapability(engine({ driverKind: "codex" }), declared).perCallEnforcement).toBeNull();
    const facts: Record<string, boolean | null> = { passed: true, failed: false, unchecked: null };
    const enforcement = (instance: SelectableInstance) => facts[instance.instanceId] ?? null;
    expect(engineCapability(engine({ instanceId: "passed", driverKind: "opencodeGo" }), declared, { enforcement }).perCallEnforcement).toBe(true);
    expect(engineCapability(engine({ instanceId: "failed", driverKind: "claudeAgent" }), declared, { enforcement }).perCallEnforcement).toBe(false);
    expect(engineCapability(engine({ instanceId: "unchecked", driverKind: "claudeAgent" }), declared, { enforcement }).perCallEnforcement).toBeNull();
    // An instance with no live driver has no fact, even one stored.
    expect(engineCapability(engine({ instanceId: "passed" }), null, { enforcement }).perCallEnforcement).toBeNull();
  });

  it("passes declared facts through as declared", () => {
    const declared: Declared = {
      sessionModelSwitch: "in-session",
      login: "account",
      images: false,
      agentsMcp: true,
      effortLevels: ["low", "high"],
      modelVariants: true,
      oneShot: "any-model",
    };
    expect(engineCapability(engine({ driverKind: "claudeAgent" }), declared)).toMatchObject({
      sessionModelSwitch: "in-session",
      needsLogin: "account",
      images: false,
      agentsMcp: true,
      effortLevels: ["low", "high"],
      variants: true,
      oneShot: "any-model",
    });
  });

  it("reads tool-scope support and approval modes from the shared tables, by data", () => {
    for (const driverKind of ["opencodeGo", "codex", "grok", "claudeAgent"]) {
      const record = engineCapability(engine({ driverKind }), { sessionModelSwitch: "unsupported" });
      expect(record.toolScopeSupport).toBe(TOOL_SCOPE_SUPPORT[driverKind as keyof typeof TOOL_SCOPE_SUPPORT]);
      expect(record.approvalModes).toEqual(APPROVAL_MODES.filter((mode) => supportsApprovalMode(driverKind, mode)));
    }
    expect(engineCapability(engine({ driverKind: "notInTheTable" }), { sessionModelSwitch: "unsupported" }).toolScopeSupport).toBeNull();
  });

  it("an engine declaring no sign-in is ready, not signed out", () => {
    const record = engineCapability(engine(), { sessionModelSwitch: "unsupported", login: "none" });
    expect(record.needsLogin).toBe("none");
    expect(record.state).toBe("ready");
    expect(record.reason).toBeNull();
  });

  it("says signed-out, refused, disabled or unavailable with the reason", () => {
    const declared: Declared = { sessionModelSwitch: "in-session", login: "account" };
    expect(engineCapability(engine({ snapshot: { state: "available", authenticated: false, reason: "Sign in first." } }), declared))
      .toMatchObject({ state: "signed-out", reason: "Sign in first." });
    expect(engineCapability(engine(), declared, { refusal: () => "Your organisation does not allow this engine." }))
      .toMatchObject({ state: "refused", reason: "Your organisation does not allow this engine." });
    expect(engineCapability(engine({ enabled: false }), declared)).toMatchObject({ state: "disabled" });
    expect(engineCapability(engine({ snapshot: { state: "unavailable", reason: "CLI not found" } }), declared))
      .toMatchObject({ state: "unavailable", reason: "CLI not found" });
  });

  it("takes vendors from the catalog's vendor field and the context window from the catalog", () => {
    const record = engineCapability(engine({
      models: {
        default: "b/model-two",
        options: [
          { id: "a/model-one", label: "One", vendor: "vendor-b" },
          { id: "b/model-two", label: "Two", vendor: "vendor-a", contextWindow: 200_000 },
          { id: "c/model-three", label: "Three", vendor: "vendor-b" },
          { id: "d/model-four", label: "Four" },
          // A picker badge is not a vendor: only the vendor field counts.
          { id: "e/model-five", label: "Five", provider: "route-c" },
        ],
      },
    }), { sessionModelSwitch: "unsupported" });
    expect(record.vendors).toEqual(["vendor-a", "vendor-b"]);
    expect(record.contextWindow).toBe(200_000);
  });

  it("carries a fact's provenance when the driver declares one", () => {
    const provenance = { sessionModelSwitch: { source: "protocol-schema", liveCheck: "pending", ref: "schema v1" } } as const;
    const record = engineCapability(engine(), { sessionModelSwitch: "in-session", provenance });
    expect(record.provenance).toEqual(provenance);
  });
});
