import { t } from "./i18n";

export interface FeatureFlagConfig {
  features?: { skillAuthoring?: boolean; showToolCalls?: boolean; browser?: boolean; sharedComputers?: boolean; claudeUserMcp?: boolean; routinesInConversation?: boolean; llmThreadTitles?: boolean; skillsLibrary?: boolean; routingSpine?: boolean; routingSpineFailed?: boolean; keepAwakeWhileRunning?: boolean; knowledgeMemory?: boolean };
  routing?: { everyone: boolean; teams: Record<string, "on" | "off"> };
  keepAwake?: { helper: string | null };
  browserEngine?: { kind: "engine" | "unavailable"; reason?: string; installable?: boolean; installing?: boolean; installError?: string };
}

/** Whether this server can give a bot a browser: the agent-browser engine is
 * installed there. Servers from before the engine report nothing: no browser. */
export function browserAvailable(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.browserEngine?.kind === "engine";
}

/** Why a bot cannot have a browser right now, in the user's words. */
export function browserUnavailableReason(config: FeatureFlagConfig | null | undefined): string {
  const engine = config?.browserEngine;
  if (engine?.kind === "unavailable" && engine.installable) return t("browser.notInstalled");
  if (engine?.kind === "unavailable" && engine.reason) return engine.reason;
  return t("browser.noEngine");
}

/** Bots may draft skills (the Verify card's Save as skill, /learn,
 * skill_manage) for the user's review. On unless the Settings toggle was
 * switched off — the same rule as the server's skillAuthoringEnabled. */
export function skillAuthoringEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.skillAuthoring !== false;
}

/** The experimental built-in browser is unavailable until the person using
 * the app explicitly opts in. Each bot also has its own switch. */
export function builtInBrowserEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.browser === true;
}

/** Tool-run chips in the transcript. Off by default — the mascot already
 * shows that work is happening. */
export function showToolCallsEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.showToolCalls === true;
}

/** Routine turns are written into the conversation that receives the run card.
 * Off by default — the run stays in a hidden thread and the chat only gets the card. */
export function routinesInConversationEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.routinesInConversation === true;
}

/** Opt-in computer sharing — lending this desktop's folders, terminal or
 * computer control to a connected workspace. Off unless this server was
 * explicitly switched on in its config.json; there is no Settings toggle, so
 * the controls simply are not offered. */
export function sharedComputersEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.sharedComputers === true;
}

/** Claude bots also see the MCP servers of this machine's own Claude Code
 * setup (Plugins → MCP servers). Off by default — every extra tool costs
 * tokens on each message — and mirrors the server's claudeUserMcpEnabled. */
export function claudeUserMcpEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.claudeUserMcp === true;
}

/** Generated thread titles, and with them the thread menu's Regenerate
 * title. Off unless this server was switched on in its config.json; mirrors
 * the server's llmThreadTitlesEnabled. */
export function llmThreadTitlesEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.llmThreadTitles === true;
}

/** The Skills surface (a shared library of SKILL.md files every bot can be
 * assigned from) is off until the server's config.json switches it on —
 * mirroring the server's skillsLibraryEnabled. */
export function skillsLibraryEnabled(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.skillsLibrary === true;
}

/** The routing spine runs on this server (read at boot): its pool, roles and
 * runs routes answer only then. */
export function routingSpineRunning(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.routingSpine === true;
}

/** Whether routing works for the bots of this team now: the spine runs, and
 * the team's own choice, else everyone's, is on (server teamRoutingOn). A
 * server from before the choices routes every bot while its spine runs. */
export function teamRoutingRunning(config: FeatureFlagConfig | null | undefined, section: string | null | undefined): boolean {
  if (!routingSpineRunning(config)) return false;
  const chosen = config?.routing, team = section?.trim() || "";
  return !chosen || (Object.hasOwn(chosen.teams, team) ? chosen.teams[team] === "on" : chosen.everyone);
}

/** Routing was turned on for someone, but the server started without it. */
export function routingAwaitsRestart(config: FeatureFlagConfig | null | undefined): boolean {
  const chosen = config?.routing;
  return Boolean(chosen && (chosen.everyone || Object.values(chosen.teams).includes("on")))
    && !routingSpineRunning(config) && !routingSpineStartFailed(config);
}

/** Settings offers Model routing: this server has the switch, or its spine
 * runs, or failed to start. */
export function modelRoutingOffered(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.routing !== undefined || routingSpineRunning(config) || routingSpineStartFailed(config);
}

/** features.routingSpine is on, but the spine failed to start at boot (A3):
 * Settings still offers Model routing, which then shows only why and the
 * way out, since its pool, roles and runs routes do not answer. */
export function routingSpineStartFailed(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.routingSpineFailed === true;
}

/** The owner switched every bot to Hattera's memory (features.
 * knowledgeMemory, effective with knowledge on; mirrors the server's
 * knowledgeMemorySwitched): the old memory files are no longer used. */
export function knowledgeMemorySwitchedOn(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.knowledgeMemory === true;
}

/** The owner's keep-awake while runs are active (P2-14, features.
 * keepAwakeWhileRunning). Off by default. */
export function keepAwakeWhileRunningOn(config: FeatureFlagConfig | null | undefined): boolean {
  return config?.features?.keepAwakeWhileRunning === true;
}

/** Whether something here can hold the machine awake: the desktop app or a
 * built-in helper of this platform. Servers from before report nothing. */
export function keepAwakeAvailable(config: FeatureFlagConfig | null | undefined): boolean {
  return typeof config?.keepAwake?.helper === "string";
}
