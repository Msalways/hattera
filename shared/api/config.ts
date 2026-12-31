// Contracts for the workspace config: GET, PUT and PATCH /api/config. The
// answer is configured-or-not flags and settings, never a secret. ConfigStatus
// was the client's own type in src/state/store.tsx; it lives here with its
// routes now, and gained the sections the server already sent (decisions,
// signIn, two feature flags).
import { z } from "zod";
import type { ImageGenerationConfig } from "../image-generation.ts";
import type { NewBotDefaults } from "../new-bot-defaults.ts";
import { EFFORT_LEVELS, type EffortLevel, type LiveSettings, type ModelSelection } from "../wire.ts";
import { route } from "./contract.ts";

/** How the welcome flow ended. A skip ends every tour; a finish offers the
 * guided tour and the first-conversation spotlights as before. */
export type OnboardingOutcome = "finished" | "skipped";

export interface OnboardingStatus {
  /** ISO timestamp; "" until the welcome flow has been finished or skipped. */
  completedAt: string;
  /** Which welcome flow was completed; a newer flow may re-show itself. */
  version: number;
  /** Absent on records saved before the outcome was kept: those read as
   * finished (see onboardingOutcome), which is what they always did. */
  outcome?: OnboardingOutcome;
  reelSeen: boolean;
  hintsSeen: string[];
  /** OMB Cloud home only: when a bot's turn first finished there. The
   * server writes it (server/cloud-home.ts firstCloudTurnPatch). */
  firstTurnAt?: string;
}

/** Who decides who may use the workspace (server/enterprise.ts
 * workspaceMembership): this server's own sign-in list, or the organisation's
 * Admin portal. */
export interface WorkspaceMembership {
  authority: "local" | "portal";
  /** False on a hosted workspace: sign-in goes through the portal. */
  pairingCodes: boolean;
  /** Admin, People for this workspace; present only with portal authority. */
  peopleUrl?: string;
}

/** GET /api/config and the `config` live frame: configured flags only;
 * secrets are never echoed.
 *
 * One type for every session, because the server sends every section to
 * everyone and trims values, not sections. A session that is not an
 * administrator (a paired client, an email member) gets, from
 * server/runtime.ts configForAccess, on GET and on its live frames alike:
 * `profile` without `aboutMe` and with an empty `email`, `edition` without
 * `license`, `browserProfiles` without `partitionId`, empty `signIn` lists,
 * an empty `vps.sshAlias` and empty `opencodeGo.providerKeys`. Each of those
 * is optional or a string or list that may be empty, so the UI must never
 * read their presence as anything but "an administrator is looking".
 * PUT and PATCH need the admin scope and always answer the full view. */
export interface ConfigStatus {
  xai?: { configured: boolean };
  mistral?: { configured: boolean };
  minimax?: { configured: boolean };
  cerebras?: { configured: boolean };
  groq?: { configured: boolean };
  /** `everyClaudeBot`: the key runs every Claude bot, not only "Claude (API key)". */
  anthropic?: { configured: boolean; everyClaudeBot?: boolean };
  openai?: { configured: boolean };
  openrouter?: { configured: boolean };
  openaiCompat?: { configured: boolean; url?: string };
  /** what this server is entitled to; Settings shows only what works here.
   * `license` reaches admins only, and only while the key is inside its
   * warning window or grace period. */
  edition?: {
    edition: "oss" | "enterprise";
    features: string[];
    license?: { expiresAt: string; expiresInDays: number; graceEndsAt?: string };
  };
  /** a fleet agent exists on this server (Settings → Workspaces) */
  fleet?: { available: boolean };
  budgets?: { monthlyUsd?: number; warnAtPercent?: number };
  /** How long the approval decision log is kept, in days. */
  decisions?: { retentionDays: number };
  /** Who may sign in with an emailed code; both lists are empty for a
   * session that is not an administrator. */
  signIn?: { admins: string[]; members: string[] };
  /** Whether that list decides anything here. Absent from servers older
   * than the field, which means this server's own list decides. */
  membership?: WorkspaceMembership;
  billing?: { currency?: string; prices?: Record<string, { inputPerMillion: number; outputPerMillion: number; cachedInputPerMillion?: number }> };
  composio: { configured: boolean; mode?: "managed" | "self-hosted" | "unavailable" };
  /** `included`: cloud computers come with Cloud Pro, no key is saved. */
  box: { configured: boolean; included?: boolean };
  vps: { configured: boolean; sshAlias: string };
  rooms: { turnTimeoutMinutes: number };
  /** Per-call ceiling (minutes) for a bot's MCP tools. Absent from servers
   * older than the setting; read it with mcpCallTimeoutMinutes(). */
  mcp?: { callTimeoutMinutes: number };
  /** Workspace defaults for new bots; absent effort = no level is sent. */
  newBots?: { effort?: EffortLevel };
  threads?: { maxConcurrentPerBot: number; eventLogMaxBytes?: number; eventLogRetentionDays?: number };
  automaticRecovery?: { enabled: boolean; backup?: ModelSelection };
  localVm: { mode: "shared" | "per-bot" | "pool"; maxInstances: number; idleTimeoutMinutes?: number };
  /** `providerKeys`: names of the keys saved for OpenCode's other
   * providers, never the keys. */
  opencodeGo?: { configured: boolean; providerKeys?: string[] };
  /** Voice. `configured` = the engine has what it needs (an ElevenLabs or
   * Fish Audio key, or a Chatterbox server address); `ready` = that AND a voice, which is
   * what it takes to actually speak. The key itself is never echoed back;
   * `baseUrl`/`model` are Chatterbox settings, not credentials. */
  tts?: {
    configured: boolean;
    ready: boolean;
    voice: string;
    provider?: "elevenlabs" | "fish" | "system" | "chatterbox" | "xai";
    baseUrl?: string;
    model?: string;
    /** Fish Audio speech model; present only while Fish is the provider. */
    fishModel?: "s2.1-pro" | "s2.1-pro-free";
    /** ElevenLabs voice comes with Cloud Pro; no key is saved. */
    included?: boolean;
  };
  /** The decision model: switches and whether a key is on file. The key
   * itself never comes back. `enabled` is the switch as it takes effect
   * (off while no key is saved). `included`: Cloud Pro's decisions, no key
   * saved. */
  decider?: {
    provider: "jev";
    configured: boolean;
    included?: boolean;
    enabled: boolean;
    jobs: { roomRouting: boolean };
  };
  /** Live calls (OpenAI GPT-Live): configured-or-not, never the key. */
  live?: LiveSettings;
  /** Shared write-only credential for on-demand GPT Image avatars. */
  imageGen?: {
    configured: boolean;
    provider?: "openai" | "xai" | "custom";
    model?: string;
    customUrl?: string;
    customModel?: string;
    openaiConfigured?: boolean;
    xaiConfigured?: boolean;
    customKeyConfigured?: boolean;
  };
  /** who's using the app, collected in onboarding, shown in the sidebar */
  profile?: { name: string; email: string; aboutMe?: string };
  /** UI language override; "" (or absent) follows the system language. */
  language?: string;
  /** Opt-in flags. Absent means off. */
  features?: { skillAuthoring: boolean; showToolCalls?: boolean; browser?: boolean; sharedComputers?: boolean; claudeUserMcp?: boolean; llmThreadTitles?: boolean; skillsLibrary?: boolean; routingSpine?: boolean; routingSpineFailed?: boolean; autoRecall?: boolean; routinesInConversation?: boolean; keepAwakeWhileRunning?: boolean; knowledgeMemory?: boolean };
  /** The owner's model routing choices as saved: whether everyone uses it,
   * and the teams that do or do not whatever holds for everyone ("" for bots
   * in no team). `features.routingSpine` says whether it runs now. */
  routing?: { everyone: boolean; teams: Record<string, "on" | "off"> };
  /** Keep-awake while runs are active (P2-14): what holds the machine
   * awake here (the desktop app or a built-in helper), or null when nothing
   * can, so the switch is not available here. */
  keepAwake?: { helper: string | null };
  /** First-run progress: whether the welcome tour was finished and which
   * one-time hints were dismissed. Server-owned so it follows the workspace. */
  onboarding?: OnboardingStatus;
  /** Which browser this server can give bots: the desktop app's surface, the
   * agent-browser engine, or nothing yet (with the reason). */
  browserEngine?: BrowserEngineSummary;
  /** Named browser sessions any bot can be pointed at. */
  browserProfiles?: BrowserProfile[];
  /** The enrolled organisation's read-only desktop policy; null when this
   * desktop is not enrolled or its Admin sends no policy. */
  managedPolicy?: ManagedPolicySummary | null;
  /** This server is an OMB Cloud home: it offers no "this computer" and no
   * Local VM (server/cloud-home.ts). Absent everywhere else. */
  cloudHome?: boolean;
}

export interface ManagedPolicySummary {
  organizationName: string;
  version: number;
  companyModelsOnly: boolean;
  allowedEngines: "all" | string[];
  mcp: { allowCustom: boolean; allowlist: string[] };
  computers: { thisComputer: boolean; localVm: boolean; box: boolean; vps: boolean };
  remoteAccess: boolean;
}

export interface BrowserEngineSummary {
  kind: "engine" | "unavailable";
  reason?: string;
  installable?: boolean;
  version?: string;
  installing?: boolean;
  installError?: string;
}

export interface BrowserProfile {
  id: string;
  name: string;
  /** Read-only durable Electron routing inherited from legacy profiles.
   * Config PATCH payloads must omit it. */
  partitionId?: string;
}


/** Body of PUT and PATCH /api/config: the sections to change, each partial.
 * The server parses it with parseConfigPatch (server/config.ts);
 * server/api-contracts.test.ts checks this type stays assignable to that
 * parser's result, so the UI cannot send a section the server would refuse
 * by shape. Keys are write-only: they go in, and only `configured` comes back. */
export interface ConfigPatchRequest {
  signIn?: { admins?: string[]; members?: string[] };
  defaultModelSelection?: ModelSelection;
  automaticRecovery?: { enabled: boolean; backup?: ModelSelection };
  /** Replaced whole: the teams with a routing choice of their own. */
  routing?: { teams?: Record<string, "on" | "off"> };
  newBotDefaults?: NewBotDefaults;
  newBots?: { effort?: EffortLevel | null };
  language?: string;
  xai?: { key?: string; url?: string };
  mistral?: { key?: string };
  minimax?: { key?: string };
  cerebras?: { key?: string };
  groq?: { key?: string; url?: string };
  anthropic?: { key?: string; url?: string; everyClaudeBot?: boolean };
  openai?: { key?: string };
  openrouter?: { key?: string };
  budgets?: { monthlyUsd?: number; warnAtPercent?: number };
  decisions?: { retentionDays?: number };
  billing?: { currency?: string; prices?: Record<string, { inputPerMillion: number; outputPerMillion: number; cachedInputPerMillion?: number }> };
  openaiCompat?: { key?: string; url?: string; model?: string; provider?: string };
  composio?: { apiKey?: string; userId?: string; sessionId?: string };
  box?: { token?: string };
  vps?: { sshAlias?: string };
  opencodeGo?: { apiKey?: string; providerKeys?: Record<string, string> };
  tts?: { key?: string; fishKey?: string; voice?: string; provider?: "elevenlabs" | "fish" | "system" | "chatterbox" | "xai"; baseUrl?: string; model?: string; fishModel?: "s2.1-pro" | "s2.1-pro-free" };
  decider?: { enabled?: boolean; provider?: "jev" | "off"; key?: string; baseUrl?: string; jobs?: { roomRouting?: boolean } };
  imageGen?: ImageGenerationConfig;
  live?: { key?: string; voice?: string; readTypedReplies?: boolean; idleMinutes?: number };
  profile?: { name?: string; email?: string; aboutMe?: string };
  rooms?: { turnTimeoutMinutes: number };
  mcp?: { callTimeoutMinutes?: number };
  threads?: { maxConcurrentPerBot?: number; eventLogMaxBytes?: number | null; eventLogRetentionDays?: number | null };
  localVm?: { mode?: "shared" | "per-bot" | "pool"; maxInstances?: number; idleTimeoutMinutes?: number };
  features?: { skillAuthoring?: boolean; routingSpine?: boolean; showToolCalls?: boolean; browser?: boolean; sharedComputers?: boolean; claudeUserMcp?: boolean; llmThreadTitles?: boolean; autoRecall?: boolean; routinesInConversation?: boolean; skillsLibrary?: boolean; keepAwakeWhileRunning?: boolean };
  onboarding?: { completedAt?: string; version?: number; outcome?: OnboardingOutcome; reelSeen?: boolean; hintsSeen?: string[] };
  browserProfiles?: Array<{ id: string; name: string }>;
  /** Not a section: the profiles this window last saw, so a save made on a
   * stale list is refused with 409 instead of overwriting another window's. */
  expectedBrowserProfiles?: Array<{ id: string; name: string }>;
}

/** Every section of ConfigStatus, once. The compiler keeps it complete in
 * both directions; server/hosted-access.test.ts checks that a real server's
 * answer, admin and member, carries no section missing from it. */
export const CONFIG_SECTIONS: { readonly [K in keyof Required<ConfigStatus>]: true } = {
  xai: true, mistral: true, minimax: true, cerebras: true, groq: true, anthropic: true, openai: true, openrouter: true,
  openaiCompat: true, edition: true, fleet: true, budgets: true, decisions: true, signIn: true, membership: true, billing: true,
  composio: true, box: true, vps: true, rooms: true, mcp: true, newBots: true, threads: true, automaticRecovery: true,
  localVm: true, opencodeGo: true, tts: true, decider: true, live: true, imageGen: true, profile: true, language: true,
  features: true, onboarding: true, browserEngine: true, browserProfiles: true, managedPolicy: true, cloudHome: true,
  keepAwake: true, routing: true,
};

const configured = z.object({ configured: z.boolean() });
/** The sections every server sends, checked field by field; optional
 * sections are checked where the UI decides something from them. A ZodObject
 * so the live `config` frame (shared/api/frames.ts) can extend it. */
export const configStatusSchema = z.object({
  composio: z.object({ configured: z.boolean(), mode: z.enum(["managed", "self-hosted", "unavailable"]).optional() }),
  box: z.object({ configured: z.boolean(), included: z.boolean().optional() }),
  vps: z.object({ configured: z.boolean(), sshAlias: z.string() }),
  rooms: z.object({ turnTimeoutMinutes: z.number() }),
  localVm: z.object({ mode: z.enum(["shared", "per-bot", "pool"]), maxInstances: z.number(), idleTimeoutMinutes: z.number().optional() }),
  anthropic: z.object({ configured: z.boolean(), everyClaudeBot: z.boolean().optional() }).optional(),
  openai: configured.optional(),
  profile: z.object({ name: z.string(), email: z.string(), aboutMe: z.string().optional() }).optional(),
  language: z.string().optional(),
  features: z.object({ skillAuthoring: z.boolean() }).optional(),
  keepAwake: z.object({ helper: z.string().nullable() }).optional(),
  onboarding: z.object({ completedAt: z.string(), version: z.number(), reelSeen: z.boolean(), hintsSeen: z.array(z.string()) }).optional(),
  signIn: z.object({ admins: z.array(z.string()), members: z.array(z.string()) }).optional(),
  newBots: z.object({ effort: z.enum(EFFORT_LEVELS).optional() }).optional(),
  membership: z.object({ authority: z.enum(["local", "portal"]), pairingCodes: z.boolean(), peopleUrl: z.string().optional() }).optional(),
});
const configStatus: z.ZodType<ConfigStatus> = configStatusSchema;

export const configRoutes = {
  get: route()("GET", "/api/config", configStatus),
  put: route<ConfigPatchRequest>()("PUT", "/api/config", configStatus),
  patch: route<ConfigPatchRequest>()("PATCH", "/api/config", configStatus),
} as const;
