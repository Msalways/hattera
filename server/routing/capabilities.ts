// Engine capability registry (P1-03). One record per engine instance, read
// from what its driver declares (adapter capabilities), what its snapshot
// says, the shared per-driver tables, and the stored per-call enforcement
// check (model facts, rule 5), so the router can filter by facts instead of
// names. Pure: no I/O of its own, nothing ranked, and a fact the
// driver does not declare stays null rather than taking a default.
import type { ProviderAdapter } from "../contracts.ts";
import { readyToRun, signedOut, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { APPROVAL_MODES, supportsApprovalMode } from "../../shared/approval-mode.ts";
import type { EngineCapability, EngineState } from "../../shared/routing.ts";
import { TOOL_SCOPE_SUPPORT } from "../../shared/tool-scope-support.ts";

/** What the adapter of a live instance declares; null when the instance has
 * no live driver (an unknown or failed one, kept as a shadow). */
export type DeclaredCapabilities = ProviderAdapter["capabilities"] | null;

/** The organisation's refusal, as the rest of selection reads it, and the
 * engine's stored per-call enforcement fact (enforcement-checks.ts). Without
 * `enforcement` every engine's fact is unknown: nothing is assumed. */
export type CapabilityContext = Pick<DefaultSelectionContext, "refusal"> & {
  enforcement?(engine: SelectableInstance): boolean | null;
};

const nullable = <T>(value: T | undefined): T | null => value ?? null;

function stateOf(engine: SelectableInstance, context: CapabilityContext): { state: EngineState; reason: string | null } {
  const reason = nullable(engine.snapshot.reason);
  // Ready is selection's own rule; the rest only says which part failed.
  if (readyToRun(engine, context)) return { state: "ready", reason };
  if (engine.enabled === false) return { state: "disabled", reason };
  if (engine.snapshot.state !== "available") return { state: "unavailable", reason };
  const refusal = context.refusal?.(engine);
  if (refusal !== undefined) return { state: "refused", reason: refusal };
  if (signedOut(engine)) return { state: "signed-out", reason: nullable(engine.snapshot.authenticationUnavailableReason ?? engine.snapshot.reason) };
  throw new Error(`${engine.instanceId}: not ready to run, for a reason the capability registry does not know`);
}

function vendorsOf(engine: SelectableInstance): string[] | null {
  const vendors = [...new Set(engine.models.options.flatMap((option) => option.vendor ? [option.vendor] : []))].sort();
  return vendors.length ? vendors : null;
}

function contextWindowOf(engine: SelectableInstance): number | null {
  const id = engine.models.default;
  return nullable(id ? engine.models.options.find((option) => option.id === id)?.contextWindow : undefined);
}

function toolScopeSupportOf(driverKind: string): EngineCapability["toolScopeSupport"] {
  return Object.hasOwn(TOOL_SCOPE_SUPPORT, driverKind) ? TOOL_SCOPE_SUPPORT[driverKind as keyof typeof TOOL_SCOPE_SUPPORT] : null;
}

/** The capability record of one instance. */
export function engineCapability(engine: SelectableInstance, declared: DeclaredCapabilities, context: CapabilityContext = {}): EngineCapability {
  const live = declared !== null;
  return {
    instanceId: engine.instanceId,
    driverKind: engine.driverKind,
    vendors: vendorsOf(engine),
    needsLogin: nullable(declared?.login),
    ...stateOf(engine, context),
    sessionModelSwitch: nullable(declared?.sessionModelSwitch),
    effortLevels: declared?.effortLevels ? [...declared.effortLevels] : null,
    variants: nullable(declared?.modelVariants),
    // The tables below are keyed by driver kind; they describe a live
    // driver's behaviour, so an instance without one has none of them.
    toolScopeSupport: live ? toolScopeSupportOf(engine.driverKind) : null,
    approvalModes: live ? APPROVAL_MODES.filter((mode) => supportsApprovalMode(engine.driverKind, mode)) : null,
    // Probed or vouched for by the owner, never read from a table: an
    // engine that has not passed stays unknown (null) or false.
    perCallEnforcement: live ? context.enforcement?.(engine) ?? null : null,
    images: nullable(declared?.images),
    contextWindow: contextWindowOf(engine),
    agentsMcp: nullable(declared?.agentsMcp),
    oneShot: nullable(declared?.oneShot),
    place: "host",
    provenance: { ...declared?.provenance },
    catalog: engine.catalog ?? null,
  };
}

export interface EngineCapabilityDeps extends CapabilityContext {
  /** The registry's describe(), with the person's enabled setting applied. */
  describe(): Promise<readonly SelectableInstance[]>;
  /** The live adapter's declared capabilities for an instance. */
  declared(instanceId: string): DeclaredCapabilities;
}

/** Every instance's record, in the registry's order. */
export async function engineCapabilities(deps: EngineCapabilityDeps): Promise<EngineCapability[]> {
  const engines = await deps.describe();
  return engines.map((engine) => engineCapability(engine, deps.declared(engine.instanceId), deps));
}
