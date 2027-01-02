// Contract for GET /api/instances: the engines this server can run, as the
// model picker and Settings > Engines show them. InstanceInfo was the
// client's own type in src/state/store.tsx; it lives here with its route now.
import { z } from "zod";
import type { ProviderAccountForm } from "../provider-account-setup.ts";
import type { ProviderAccessState } from "../provider-access.ts";
import type { CustomProviderInput, CustomProviderSettings, CustomProviderTestResult } from "../custom-provider.ts";
import type { ProviderIcon } from "../provider-icon.ts";
import type { CatalogState, DetectionReport } from "../routing.ts";
import type { ModelVariantOption } from "../runtime-events.ts";
import type { EffortLevel } from "../wire.ts";
import { route } from "./contract.ts";

/** How an engine gets installed, as declared by its driver, mirrors
 * EngineInstall in server/contracts.ts. Absent for engines that need no
 * local binary. `command` omits platforms that have no one-liner. */
export interface EngineInstall {
  /** The server's platform, not the browser device's operating system. */
  platform?: "darwin" | "win32" | "linux";
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  docsUrl?: string;
  signInCommand?: string;
  needsNode?: boolean;
  managed?: { label: string; downloadBytes: number };
  /** the server can install or update this engine itself, no terminal */
  server?: { package: string } | { vendor: "cursor" | "hermes" };
  /** configured with a key in Settings → API keys, not in a terminal */
  settings?: "connections";
}

/** One row of GET /api/instances: the model picker's data. */
export interface InstanceInfo {
  /** Public setup defaults only; credentials are write-only. */
  accountSetup?: { region?: string; model?: string; url?: string; form?: ProviderAccountForm; access?: ProviderAccessState; awsSignIn?: boolean; awsProfile?: string };
  accountProfile?: { canAdd: boolean; isolated: boolean; removable: boolean };
  /** A provider the owner added (Add provider): its settings for editing,
   * every secret shown only as stored or not. */
  customProvider?: CustomProviderSettings;
  instanceId: string;
  driverKind: string;
  displayName: string;
  /** Optional presentation override belonging to this instance, independent
   * of the driver that runs it. */
  icon?: ProviderIcon;
  /** Company instances are owned by the desktop parent, never editable here. */
  readOnly?: boolean;
  /** An Hattera Cloud home's trial Claude credit (read-only): whether it
   * can still run, or is used up or gone. The person's own engine always wins over it. */
  trialCredit?: "active" | "used_up" | "ended";
  managed?: { organizationId: string; organizationName: string };
  /** The enrolled organisation's desktop policy does not allow bots to run on
   * this instance: shown, but disabled, with the server's reason. */
  policy?: { organizationName: string; reason: string };
  snapshot: {
    state: "available" | "unavailable";
    reason?: string;
    authenticated?: boolean;
    chatgptPlan?: boolean;
    authenticationUnavailableReason?: string;
    account?: { email?: string; organization?: string; method?: "login" | "api-key" };
    version?: string | null;
    /** A newer provider version unlocks capabilities, but this installed
     * version and its current models remain usable. */
    update?: {
      title: string;
      message: string;
      command: string;
    };
    /** a reported cost on a subscription is notional; the UI says so */
    billing?: "metered" | "subscription";
    /** a standing condition worth a look, with nothing to run */
    warning?: {
      title: string;
      message: string;
    };
  };
  models: { default: string; options: Array<{ id: string; label: string; /** The program picks the model itself: no model, never offered beside one. */ ownChoice?: boolean; custom?: boolean; loaded?: boolean; provider?: string; variants?: ModelVariantOption[] }> };
  capabilities?: {
    computerMcp?: boolean;
    agentsMcp?: boolean;
    composioMcp?: boolean;
    browserMcp?: boolean;
    images?: boolean;
    effortLevels?: readonly EffortLevel[];
    modelVariants?: boolean;
    /** a saved model the engine no longer lists still runs as saved */
    runsUnlistedModels?: boolean;
    /** the engine keeps a live session and takes a message mid-turn */
    queueing?: boolean;
    localComputerMcp?: boolean;
    /** This engine can answer a bounded review prompt without changing the
     * bot's active conversation. */
    approvalReview?: boolean;
  };
  /** `custom` agents sit below the rail divider: no subscription catalog. */
  access?: "subscription" | "custom" | "api";
  /** `signOut`: the browser may remove the stored sign-in to switch accounts. */
  authentication?: { method: "device-code" | "paste-code" | "browser" | "browser-pkce"; methods?: ("device-code" | "browser-pkce")[]; signOut?: boolean };
  install?: EngineInstall;
  runtimeRemoval?: { key: string; removed: boolean; managed: boolean; restoreAvailable: boolean; accounts: number };
  /** Configured CLI path override, set ONLY when the user overrode it;
   * absent means the driver default is in effect. */
  cli?: string;
  /** Driver's default binary name (e.g. "claude"). */
  cliDefault?: string;
  /** Absolute paths of every default binary found on PATH, PATH order. */
  cliCandidates?: string[];
  /** Where the engine's binary was looked for and what each place gave
   * (P1-18). Absent for an engine without a binary. */
  detection?: DetectionReport;
  /** What the engine's last model-list probe gave (P1-19); null for an
   * instance that is not live. */
  catalog?: CatalogState | null;
  /** Server-owned Claude profile; a saved directory does not prove sign-in. */
  claudeAccount?: { configDir: string; signInCommand: string; signInShell: "powershell" | "sh"; isDefault: boolean };
  /** This engine can leave large temporary files behind on this server
   * (Antigravity on Windows); Settings offers to clear them. */
  freeUpSpace?: boolean;
}

const modelOption = z.object({ id: z.string(), label: z.string(), custom: z.boolean().optional(), loaded: z.boolean().optional(), provider: z.string().optional() });
/** The fields the picker cannot do without; the rest are optional and read
 * where they are used. */
const instanceInfo: z.ZodType<InstanceInfo> = z.object({
  instanceId: z.string(),
  driverKind: z.string(),
  displayName: z.string(),
  snapshot: z.object({ state: z.enum(["available", "unavailable"]), reason: z.string().optional(), authenticated: z.boolean().optional() }),
  models: z.object({ default: z.string(), options: z.array(modelOption) }),
});

const savedProvider = z.object({ instanceId: z.string(), instances: z.array(instanceInfo) });
const testResult: z.ZodType<CustomProviderTestResult> = z.union([
  z.object({ ok: z.literal(true), kind: z.enum(["chat-completions", "messages"]), models: z.array(z.string()), insecure: z.boolean() }),
  z.object({ ok: z.literal(true), kind: z.literal("acp"), agent: z.object({ name: z.string().nullable(), version: z.string().nullable() }),
    protocolVersion: z.number().nullable(), authMethods: z.array(z.string()) }),
  z.object({ ok: z.literal(false), error: z.string(), status: z.number().optional() }),
]);

export const instanceRoutes = {
  list: route()("GET", "/api/instances", z.object({ instances: z.array(instanceInfo) })),
  /** Run Hattera's own copy of this engine's CLI ("app") or the owner's ("own"). */
  chooseCopy: route<{ copy: "app" | "own" }>()("POST", "/api/instances/:instanceId/engine-copy", z.object({ instances: z.array(instanceInfo) })),
  /** Settings, Engines, Add provider: the owner's own provider. */
  createCustomProvider: route<CustomProviderInput>()("POST", "/api/custom-providers", savedProvider),
  updateCustomProvider: route<CustomProviderInput>()("PATCH", "/api/custom-providers/:instanceId", savedProvider),
  removeCustomProvider: route()("DELETE", "/api/custom-providers/:instanceId", z.object({ instances: z.array(instanceInfo) })),
  /** An instance's own icon: a preset, an uploaded image, or none. */
  setIcon: route<{ icon: ProviderIcon | null }>()("PATCH", "/api/instances/:instanceId/icon", z.object({ instances: z.array(instanceInfo) })),
  /** Test connection (API kinds) or Test launch (own CLI agent); saves nothing. */
  testCustomProvider: route<{ provider: CustomProviderInput; instanceId?: string }>()("POST", "/api/custom-providers/test", z.object({ result: testResult })),
} as const;
