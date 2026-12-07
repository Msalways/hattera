// Types of the routing spine (Hattera v2 phase 1). The router filters engines
// by these facts, never by an engine's name: driver kinds and vendors are
// data here, carried along but never ranked.
import type { ApprovalMode } from "./approval-mode.ts";
import type { EffortLevel } from "./wire.ts";

/** What a person must do before an engine can run a turn, as the driver
 * declares it: nothing, sign in to an account, or save an API key. */
export type LoginNeed = "none" | "account" | "key";

/** Whether an engine can run a turn now, and if not, the first reason why.
 * `signed-out` is an installed engine that needs a sign-in it does not have;
 * `refused` is one the organisation's policy does not allow. */
export type EngineState = "ready" | "signed-out" | "refused" | "disabled" | "unavailable";

/** Where an engine runs. Phase 1 only knows engines on this host. */
export type EnginePlace = "host";

/** A capability fact that rests on a provider's protocol schema rather than
 * on a run Hattera has seen. A fact without one is the driver's own,
 * exercised declaration. */
export interface FactProvenance {
  source: "protocol-schema";
  /** `pending` until someone has seen it work against the real engine. */
  liveCheck: "pending";
  /** Which schema, at which version, and where the finding is written up. */
  ref: string;
}

/** One record per engine instance: what the router may rely on. A fact the
 * driver does not declare is null, never a guessed default. */
export interface EngineCapability {
  instanceId: string;
  /** Data, never ranked. */
  driverKind: string;
  /** Distinct upstream provider ids the instance's model catalog names,
   * sorted. Null when the catalog names none. */
  vendors: string[] | null;
  needsLogin: LoginNeed | null;
  state: EngineState;
  reason: string | null;
  sessionModelSwitch: "in-session" | "unsupported" | null;
  effortLevels: EffortLevel[] | null;
  /** The driver applies model-specific variants. */
  variants: boolean | null;
  toolScopeSupport: "native-and-mcp" | "mcp" | null;
  approvalModes: ApprovalMode[] | null;
  images: boolean | null;
  /** Context window of the catalog's default model, when the catalog knows it. */
  contextWindow: number | null;
  agentsMcp: boolean | null;
  place: EnginePlace;
  /** Facts that rest on a schema rather than a seen run; empty otherwise. */
  provenance: Partial<Record<CapabilityFact, FactProvenance>>;
}

/** The facts that can carry a provenance. */
export type CapabilityFact = Exclude<keyof EngineCapability, "instanceId" | "driverKind" | "state" | "reason" | "place" | "provenance">;

/** GET /api/routing/engines */
export interface EngineCapabilitiesResponse {
  engines: EngineCapability[];
}
