// The map of app settings (UI-50): six groups, the pages in each, and every
// setting row on each page. SettingsModal draws a page from its rows here, so
// a row's entry is both where it lives and what search finds it by.
//
// `labelKey`, not a label: t() reads the active pack when it is called, so a
// label resolved here at module scope would freeze the language the app booted
// in. The English keywords stay untranslated: they are a search index, and a
// pack that omits them still matches what people type.
//
// No engine or vendor is named here (UI-09, invariant 16). A row finds them
// through data: the provider key rows read their names from the credential
// registry that draws them (ApiKeys), and the engines a server runs come from
// its instances, which the modal passes in as SettingsSearchData.
import { Archive, ArrowDownToLine, Blocks, Building2, CircleUser, Coins, FlaskConical, KeyRound, Monitor, Palette, Route, ScrollText, ShieldCheck, SlidersHorizontal, Sparkles, TabletSmartphone, Terminal, User, Users, Zap, BookOpen } from "lucide-react";
import type { LocaleKey } from "@/locales";
import type { AppSettingsSection } from "@/state/store";
import { analyticsProject } from "@/lib/analytics-project";
import { t } from "@/lib/i18n";
import { PHONE_READY } from "../../shared/phone-ready";
import { providerKeyLabels } from "./ApiKeys";

export type SettingsGroup = "you" | "bots" | "safety" | "connect" | "appearance" | "advanced";

/** The six groups, in the order the rail draws them. */
export const SETTINGS_GROUPS: Array<{ id: SettingsGroup; labelKey: LocaleKey; icon: typeof User }> = [
  { id: "you", labelKey: "settings.group.youAccount", icon: CircleUser },
  { id: "bots", labelKey: "settings.group.bots", icon: Sparkles },
  { id: "safety", labelKey: "settings.group.safety", icon: ShieldCheck },
  { id: "connect", labelKey: "settings.group.connections", icon: TabletSmartphone },
  { id: "appearance", labelKey: "settings.group.appearance", icon: Palette },
  { id: "advanced", labelKey: "settings.group.advanced", icon: SlidersHorizontal },
];

export type SettingsSectionEntry = {
  id: AppSettingsSection;
  group: SettingsGroup;
  labelKey: LocaleKey;
  icon: typeof User;
  /** Words that find the whole page; each row adds its own. */
  keywords: string[];
};

export const SECTIONS: SettingsSectionEntry[] = [
  // You and account
  { id: "general", group: "you", labelKey: "settings.section.you", icon: User, keywords: ["general", "you", "me"] },
  { id: "usage", group: "you", labelKey: "settings.section.usage", icon: Coins, keywords: ["tokens", "cost", "billing", "plan", "quota", "remaining", "weekly", "5-hour", "model", "used"] },
  { id: "backups", group: "you", labelKey: "settings.section.backups", icon: Archive, keywords: ["export", "import", "restore", "full backup", "password", "recovery"] },
  { id: "cloudAccount", group: "you", labelKey: "settings.section.cloudAccount", icon: User, keywords: ["cloud", "account", "personal", "sign in", "pro", "subscription", "billing"] },
  { id: "organization", group: "you", labelKey: "settings.section.organization", icon: Building2, keywords: ["company", "organization", "organisation", "sign in", "enroll", "managed", "models", "disconnect"] },
  { id: "people", group: "you", labelKey: "settings.section.people", icon: Users, keywords: ["people", "users", "invite", "sign in", "members", "admins", "access"] },
  { id: "workspaces", group: "you", labelKey: "settings.section.workspaces", icon: Building2, keywords: ["clients", "tenants", "fleet", "workspaces", "installation", "installations"] },
  // Bots and models
  { id: "engines", group: "bots", labelKey: "settings.section.engines", icon: Terminal, keywords: ["models", "model providers", "engines", "providers", "cli", "sign in", "subscription", "add provider", "custom provider", "own provider", "openai-compatible", "anthropic-compatible", "gateway", "base url", "acp", "own agent", "local model"] },
  { id: "connections", group: "bots", labelKey: "settings.section.connections", icon: KeyRound, keywords: ["keys", "api", "api key", "api keys", "vps", "router", "base url", "provider"] },
  { id: "newBots", group: "bots", labelKey: "settings.section.newBots", icon: Sparkles, keywords: ["new bots", "defaults", "new bot"] },
  { id: "routing", group: "bots", labelKey: "settings.section.routing", icon: Route, keywords: ["routing", "models", "model pool", "pool", "difficulty", "hard", "normal", "easy", "spend", "roles", "lead", "backups", "runs", "delegate", "routing report"] },
  { id: "bringSetup", group: "bots", labelKey: "settings.section.bringSetup", icon: ArrowDownToLine, keywords: ["import", "bring", "setup", "rules", "instructions", "skills", "memories", "notes", "migrate", "other tools", "rewrite", "clearer"] },
  { id: "skills", group: "bots", labelKey: "settings.section.skills", icon: BookOpen, keywords: ["skills", "library", "assign", "agent skills", "skill md"] },
  // Permissions and safety
  { id: "permissions", group: "safety", labelKey: "settings.section.permissions", icon: ShieldCheck, keywords: ["permissions", "permission", "safety", "approve", "approvals", "full access", "mode"] },
  { id: "activity", group: "safety", labelKey: "settings.section.activity", icon: ScrollText, keywords: ["activity", "audit", "log", "history", "who changed", "approvals", "decisions", "admin", "activity log"] },
  // Connections
  { id: "companion", group: "connect", labelKey: "settings.section.companion", icon: TabletSmartphone, keywords: ["companion", "device", "phone", "desktop", "client", "host", "pair", "pairing", "mobile", "https", "secure", "tailscale", "wifi", "remote", "domain", "dns", "self-hosted", "server", "caddy", "other computers"] },
  { id: "desktopWorkspaces", group: "connect", labelKey: "settings.section.desktopWorkspaces", icon: Building2, keywords: ["workspace", "cloud", "hosted", "vps", "server", "servers", "connect", "pair", "switch", "local", "where bots work"] },
  { id: "computer", group: "connect", labelKey: "settings.section.computer", icon: Monitor, keywords: ["vm", "virtual", "desktop", "browser", "built-in browser", "profiles", "browser profiles", "browser engine"] },
  { id: "apps", group: "connect", labelKey: "settings.section.apps", icon: Blocks, keywords: ["apps", "integrations", "connections", "composio", "box"] },
  // Appearance
  { id: "appearance", group: "appearance", labelKey: "settings.section.appearance", icon: Palette, keywords: ["appearance", "display", "theme"] },
  // Advanced
  { id: "advanced", group: "advanced", labelKey: "settings.section.advanced", icon: SlidersHorizontal, keywords: ["advanced", "limits", "tuning"] },
  { id: "decisionModel", group: "advanced", labelKey: "settings.section.decisionModel", icon: Zap, keywords: ["decision", "jev", "typesafe", "routing", "auto", "rooms", "who answers", "decision model"] },
  { id: "experimental", group: "advanced", labelKey: "settings.section.experimental", icon: FlaskConical, keywords: ["early", "preview", "learn", "skill", "authoring", "experimental"] },
];

export type SettingRowId =
  | "advancedMode" | "pro" | "profile" | "language" | "sendKey" | "updates" | "analytics"
  | "usage" | "workspaceBackup" | "companyBackup" | "cloudAccount" | "organization" | "people" | "workspaces"
  | "engines" | "providerKeys" | "newBotDefaults" | "newBotEffort" | "backupModel" | "routing" | "bringSetup" | "skills"
  | "approveForMe" | "alwaysAllowed" | "activity"
  | "remoteClient" | "privateNetwork" | "customDomain" | "serverPairing" | "phone" | "desktopWorkspaces"
  | "builtInBrowser" | "browserProfiles" | "localComputer" | "apps"
  | "skin" | "font" | "sidebarDensity" | "showThreads" | "pinnedCircles" | "universalPins" | "notificationSounds" | "notifyNews" | "toolCalls" | "runCard"
  | "diagnostics" | "threadConcurrency" | "mcpCalls" | "threadCleanup" | "roomTurns" | "routinesInConversation" | "keepAwake" | "localRuntime" | "replayTour"
  | "decisionModel" | "experimental";

export type SettingRowEntry = {
  id: SettingRowId;
  section: AppSettingsSection;
  labelKey: LocaleKey;
  keywords: string[];
  /** Names read from the registry that draws the row, at search time so they
   * follow the active language. */
  words?: () => readonly string[];
};

/** Words from live data, per row: what the server reports, such as the
 * display name of each engine it runs. */
export type SettingsSearchData = Partial<Record<SettingRowId, readonly string[]>>;

/** Every row, in the order its page draws it. */
export const SETTING_ROWS: SettingRowEntry[] = [
  { id: "advancedMode", section: "general", labelKey: "settings.advancedMode.title", keywords: ["simple", "advanced mode"] },
  { id: "pro", section: "general", labelKey: "pro.name", keywords: ["pro", "plans", "trial"] },
  { id: "profile", section: "general", labelKey: "settings.profile.title", keywords: ["profile", "name", "email", "about me", "about", "suggestions", "suggested", "memory"] },
  { id: "language", section: "general", labelKey: "settings.language.title", keywords: ["language", "locale", "translation"] },
  { id: "sendKey", section: "general", labelKey: "settings.sendKey.title", keywords: ["send", "enter", "return", "shift+enter", "ctrl+enter", "cmd+enter", "⌘+enter", "command", "new line", "keyboard", "ime", "japanese", "send key"] },
  { id: "updates", section: "general", labelKey: "settings.updates.title", keywords: ["updates", "version", "restart"] },
  { id: "analytics", section: "general", labelKey: "settings.analytics.title", keywords: ["analytics", "telemetry", "tracking"] },
  { id: "usage", section: "usage", labelKey: "settings.section.usage", keywords: [] },
  { id: "workspaceBackup", section: "backups", labelKey: "backup.export", keywords: ["backup", "export", "import", "restore"] },
  { id: "companyBackup", section: "backups", labelKey: "companyBackup.title", keywords: ["company backup", "cloud backup", "schedule"] },
  { id: "cloudAccount", section: "cloudAccount", labelKey: "settings.section.cloudAccount", keywords: [] },
  { id: "organization", section: "organization", labelKey: "settings.section.organization", keywords: [] },
  { id: "people", section: "people", labelKey: "settings.section.people", keywords: [] },
  { id: "workspaces", section: "workspaces", labelKey: "settings.section.workspaces", keywords: [] },

  { id: "engines", section: "engines", labelKey: "settings.section.engines", keywords: [] },
  { id: "providerKeys", section: "connections", labelKey: "keys.providers.title", keywords: ["provider keys", "add a provider"], words: providerKeyLabels },
  { id: "newBotDefaults", section: "newBots", labelKey: "newBot.defaults", keywords: ["preset", "new bot defaults", "share preset"] },
  { id: "newBotEffort", section: "newBots", labelKey: "settings.newBotEffort.title", keywords: ["effort", "reasoning", "new bots"] },
  { id: "backupModel", section: "newBots", labelKey: "settings.recovery.title", keywords: ["automatic recovery", "backup model", "fallback", "recovery"] },
  { id: "routing", section: "routing", labelKey: "settings.section.routing", keywords: [] },
  { id: "bringSetup", section: "bringSetup", labelKey: "settings.section.bringSetup", keywords: [] },
  { id: "skills", section: "skills", labelKey: "settings.section.skills", keywords: [] },

  { id: "approveForMe", section: "permissions", labelKey: "settings.approveForMe.title", keywords: ["approve for me", "auto approve", "everywhere"] },
  { id: "alwaysAllowed", section: "permissions", labelKey: "settings.alwaysAllowed.title", keywords: ["always allowed", "always allow", "allowed commands", "saved commands", "allowlist", "grants"] },
  { id: "activity", section: "activity", labelKey: "settings.section.activity", keywords: [] },

  { id: "remoteClient", section: "companion", labelKey: "settings.row.remoteClient", keywords: ["client", "another computer", "remote"] },
  { id: "privateNetwork", section: "companion", labelKey: "privateNetwork.title", keywords: ["tailscale", "private network", "tailnet"] },
  { id: "customDomain", section: "companion", labelKey: "settings.domain.title", keywords: ["domain", "dns", "caddy", "https"] },
  { id: "serverPairing", section: "companion", labelKey: PHONE_READY ? "remote.serverPairing.title" : "remote.serverPairing.browserTitle", keywords: ["pair", "pairing", "code", "other computers"] },
  { id: "phone", section: "companion", labelKey: "settings.row.phone", keywords: ["phone", "mobile", "companion", "iphone", "android"] },
  { id: "desktopWorkspaces", section: "desktopWorkspaces", labelKey: "settings.section.desktopWorkspaces", keywords: [] },
  { id: "builtInBrowser", section: "computer", labelKey: "settings.experimental.browser", keywords: ["browser", "built-in browser", "browser engine"] },
  { id: "browserProfiles", section: "computer", labelKey: "settings.profiles.title", keywords: ["profiles", "browser profiles"] },
  { id: "localComputer", section: "computer", labelKey: "settings.section.computer", keywords: ["vm", "virtual", "vps computers"] },
  { id: "apps", section: "apps", labelKey: "keys.integrations.title", keywords: ["composio", "box", "apps", "self-host"] },

  { id: "skin", section: "appearance", labelKey: "settings.skin.title", keywords: ["skin", "theme", "dark", "light"] },
  { id: "font", section: "appearance", labelKey: "settings.font.title", keywords: ["font", "text size", "typeface"] },
  { id: "sidebarDensity", section: "appearance", labelKey: "sidebar.density.title", keywords: ["sidebar", "density", "compact", "comfortable", "avatars"] },
  { id: "showThreads", section: "appearance", labelKey: "settings.threadDisplay.title", keywords: ["threads", "show threads", "hide threads"] },
  { id: "pinnedCircles", section: "appearance", labelKey: "settings.pinnedCircles.title", keywords: ["pinned", "circles"] },
  { id: "universalPins", section: "appearance", labelKey: "settings.universalPins.title", keywords: ["universal", "pins", "groups", "top"] },
  { id: "notificationSounds", section: "appearance", labelKey: "settings.notificationSounds.title", keywords: ["notifications", "sound", "sounds", "mute", "silent", "chime", "alerts"] },
  { id: "notifyNews", section: "appearance", labelKey: "settings.notifyNews.title", keywords: ["news", "notifications"] },
  { id: "toolCalls", section: "appearance", labelKey: "settings.toolCalls.title", keywords: ["tools", "tool calls", "tool steps", "commands"] },
  { id: "runCard", section: "appearance", labelKey: "settings.runCard.title", keywords: ["run", "this run", "run card"] },

  { id: "diagnostics", section: "advanced", labelKey: "settings.diagnostics.title", keywords: ["diagnostics", "show diagnostics", "numbers"] },
  { id: "threadConcurrency", section: "advanced", labelKey: "settings.threads.title", keywords: ["threads", "parallel", "concurrency", "parallel threads"] },
  { id: "mcpCalls", section: "advanced", labelKey: "settings.mcpCalls.title", keywords: ["mcp", "tool call limit", "timeout"] },
  { id: "threadCleanup", section: "advanced", labelKey: "settings.threadCleanup.title", keywords: ["cleanup", "retention", "event log", "event-log", "log size", "trim"] },
  { id: "roomTurns", section: "advanced", labelKey: "settings.roomTurns.title", keywords: ["room turns", "turn length", "rooms"] },
  { id: "routinesInConversation", section: "advanced", labelKey: "settings.routinesInConversation.title", keywords: ["routines", "conversation", "schedule"] },
  { id: "keepAwake", section: "advanced", labelKey: "settings.keepAwake.title", keywords: ["sleep", "awake", "keep awake", "power", "caffeinate", "runs"] },
  { id: "localRuntime", section: "advanced", labelKey: "localRuntime.title", keywords: ["runtime", "background"] },
  { id: "replayTour", section: "advanced", labelKey: "settings.welcome.title", keywords: ["welcome", "tour", "replay"] },
  { id: "decisionModel", section: "decisionModel", labelKey: "settings.section.decisionModel", keywords: [] },
  { id: "experimental", section: "experimental", labelKey: "settings.experimental.title", keywords: [] },
];

/** The rows a page draws and search finds. The analytics switch is there only
 * in a build that has somewhere to send them. */
export const rowsOf = (section: AppSettingsSection): SettingRowEntry[] =>
  SETTING_ROWS.filter((row) => row.section === section && (row.id !== "analytics" || analyticsProject() !== undefined));

const hits = (labelKey: LocaleKey, words: readonly string[], query: string) =>
  [t(labelKey), ...words].some((part) => part.toLowerCase().includes(query));

export function rowMatches(row: SettingRowEntry, query: string, data: SettingsSearchData = {}): boolean {
  return !query || hits(row.labelKey, [...row.keywords, ...(row.words?.() ?? []), ...(data[row.id] ?? [])], query);
}

/** A page matches by its own name and words, or by any row on it. */
export function sectionMatches(section: SettingsSectionEntry, query: string, data: SettingsSearchData = {}): boolean {
  if (!query) return true;
  const group = SETTINGS_GROUPS.find((entry) => entry.id === section.group);
  return hits(section.labelKey, section.keywords, query)
    || rowsOf(section.id).some((row) => rowMatches(row, query, data))
    || (group ? t(group.labelKey).toLowerCase().includes(query) : false);
}

/** The pages a query finds, in rail order. */
export function searchSettings(query: string, data: SettingsSearchData = {}): AppSettingsSection[] {
  const q = query.trim().toLowerCase();
  return SECTIONS.filter((entry) => sectionMatches(entry, q, data)).map((entry) => entry.id);
}
