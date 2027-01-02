import { PHONE_READY } from "../../shared/phone-ready";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection } from "@/state/store";
import { SECTIONS, SETTINGS_GROUPS, SETTING_ROWS, rowsOf, searchSettings, type SettingRowId } from "./settings-index";

beforeEach(() => setLocale("en"));

/**
 * Every setting as it stood before the six groups (UI-50): the page it was
 * on, the words its row showed, and the row that holds it now. Each one must
 * be in its new home and found by searching for what it used to be called.
 */
const OLD_SETTINGS: Array<{ was: AppSettingsSection; name: string; row: SettingRowId; home: AppSettingsSection }> = [
  // General
  { was: "general", name: "Advanced mode", row: "advancedMode", home: "general" },
  { was: "general", name: "Hattera Cloud", row: "pro", home: "general" },
  { was: "general", name: "Profile", row: "profile", home: "general" },
  { was: "general", name: "About me", row: "profile", home: "general" },
  { was: "general", name: "Language", row: "language", home: "general" },
  { was: "general", name: "Effort for new bots", row: "newBotEffort", home: "newBots" },
  { was: "general", name: "Usage analytics", row: "analytics", home: "general" },
  { was: "general", name: "Defaults for new bots", row: "newBotDefaults", home: "newBots" },
  { was: "general", name: "Approve for me everywhere", row: "approveForMe", home: "permissions" },
  { was: "general", name: "Room turns", row: "roomTurns", home: "advanced" },
  { was: "general", name: "MCP calls", row: "mcpCalls", home: "advanced" },
  { was: "general", name: "Parallel threads", row: "threadConcurrency", home: "advanced" },
  { was: "general", name: "Routines in the conversation", row: "routinesInConversation", home: "advanced" },
  { was: "general", name: "Automatic recovery", row: "backupModel", home: "newBots" },
  { was: "general", name: "Backup model", row: "backupModel", home: "newBots" },
  { was: "general", name: "Event log cleanup", row: "threadCleanup", home: "advanced" },
  { was: "general", name: "Welcome tour", row: "replayTour", home: "advanced" },
  { was: "general", name: "Updates", row: "updates", home: "general" },
  { was: "general", name: "Background runtime", row: "localRuntime", home: "advanced" },
  { was: "general", name: "Diagnostics", row: "diagnostics", home: "advanced" },
  // Appearance
  { was: "appearance", name: "Skin", row: "skin", home: "appearance" },
  { was: "appearance", name: "Interface font", row: "font", home: "appearance" },
  { was: "appearance", name: "Send messages with", row: "sendKey", home: "general" },
  { was: "appearance", name: "Sidebar density", row: "sidebarDensity", home: "appearance" },
  { was: "appearance", name: "Threads", row: "showThreads", home: "appearance" },
  { was: "appearance", name: "Pinned bots as circles", row: "pinnedCircles", home: "appearance" },
  { was: "appearance", name: "Universal pins", row: "universalPins", home: "appearance" },
  { was: "appearance", name: "Notification sounds", row: "notificationSounds", home: "appearance" },
  { was: "appearance", name: "Also notify me about news", row: "notifyNews", home: "appearance" },
  { was: "appearance", name: "Tool calls", row: "toolCalls", home: "appearance" },
  { was: "appearance", name: "This run", row: "runCard", home: "appearance" },
  // Remote access
  { was: "companion", name: "Remote access", row: "remoteClient", home: "companion" },
  { was: "companion", name: "Private network", row: "privateNetwork", home: "companion" },
  { was: "companion", name: "Connect your domain", row: "customDomain", home: "companion" },
  { was: "companion", name: PHONE_READY ? "Pair a phone or another computer" : "Pair another computer or browser", row: "serverPairing", home: "companion" },
  { was: "companion", name: "Phone", row: "phone", home: "companion" },
  // AI
  { was: "engines", name: "Model providers", row: "engines", home: "engines" },
  { was: "connections", name: "API keys", row: "providerKeys", home: "connections" },
  { was: "connections", name: "OpenRouter", row: "providerKeys", home: "connections" },
  { was: "connections", name: "Box", row: "apps", home: "apps" },
  { was: "connections", name: "Composio", row: "apps", home: "apps" },
  { was: "decisionModel", name: "Decision model", row: "decisionModel", home: "decisionModel" },
  { was: "routing", name: "Model routing", row: "routing", home: "routing" },
  { was: "skills", name: "Skills", row: "skills", home: "skills" },
  // Computers
  { was: "desktopWorkspaces", name: "Servers", row: "desktopWorkspaces", home: "desktopWorkspaces" },
  { was: "computer", name: "Built-in browser", row: "builtInBrowser", home: "computer" },
  { was: "computer", name: "Browser profiles", row: "browserProfiles", home: "computer" },
  { was: "computer", name: "Local VM", row: "localComputer", home: "computer" },
  // Account
  { was: "cloudAccount", name: "Hattera Cloud", row: "cloudAccount", home: "cloudAccount" },
  { was: "organization", name: "Organization", row: "organization", home: "organization" },
  { was: "usage", name: "Usage", row: "usage", home: "usage" },
  { was: "backups", name: "Export full backup", row: "workspaceBackup", home: "backups" },
  { was: "backups", name: "Company cloud backups", row: "companyBackup", home: "backups" },
  { was: "people", name: "People", row: "people", home: "people" },
  { was: "activity", name: "Activity", row: "activity", home: "activity" },
  { was: "workspaces", name: "Installations", row: "workspaces", home: "workspaces" },
  { was: "experimental", name: "Experimental features", row: "experimental", home: "experimental" },
];

/** Settings added after the six groups: no old home, but each still needs
 * its page and must be found by its name. */
const NEW_SETTINGS: Array<{ name: string; row: SettingRowId; home: AppSettingsSection }> = [
  { name: "Keep awake while runs are active", row: "keepAwake", home: "advanced" },
  { name: "Always allowed", row: "alwaysAllowed", home: "permissions" },
  { name: "allowed commands", row: "alwaysAllowed", home: "permissions" },
  { name: "Bring your setup", row: "bringSetup", home: "bringSetup" },
];

describe("settings in six groups (UI-50)", () => {
  // Every row there can be: the analytics switch needs a project to send to.
  beforeEach(() => void vi.stubEnv("VITE_POSTHOG_KEY", "phc_test"));
  afterEach(() => vi.unstubAllEnvs());
  it("draws the six groups in order, each with at least one page", () => {
    expect(SETTINGS_GROUPS.map((group) => group.id)).toEqual(["you", "bots", "safety", "connect", "appearance", "advanced"]);
    for (const group of SETTINGS_GROUPS) expect(SECTIONS.some((entry) => entry.group === group.id), group.id).toBe(true);
    const ids = SECTIONS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives every row one home on a page that exists", () => {
    const ids = SETTING_ROWS.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of SETTING_ROWS) expect(SECTIONS.map((entry) => entry.id), row.id).toContain(row.section);
    for (const entry of SECTIONS) expect(SETTING_ROWS.some((row) => row.section === entry.id), entry.id).toBe(true);
  });

  it.each(OLD_SETTINGS)("$name (was on $was) lives on $home and is found by search", ({ name, row, home }) => {
    expect(SETTING_ROWS.find((entry) => entry.id === row)?.section).toBe(home);
    expect(searchSettings(name)).toContain(home);
    expect(searchSettings(name.toUpperCase())).toContain(home);
  });

  it.each(NEW_SETTINGS)("$name (new) lives on $home and is found by search", ({ name, row, home }) => {
    expect(SETTING_ROWS.find((entry) => entry.id === row)?.section).toBe(home);
    expect(searchSettings(name)).toContain(home);
  });

  it("leaves no row out of the old or new map, so a new row must say where it came from", () => {
    const mapped = new Set([...OLD_SETTINGS, ...NEW_SETTINGS].map((entry) => entry.row));
    expect(SETTING_ROWS.filter((row) => !mapped.has(row.id)).map((row) => row.id)).toEqual([]);
  });

  it("finds a whole group by its name", () => {
    expect(searchSettings("permissions and safety")).toEqual(["permissions", "activity"]);
    expect(searchSettings("you and account")).toEqual(expect.arrayContaining(["general", "usage", "backups"]));
  });

  it("puts the plan's rows where the plan says", () => {
    const home = (id: SettingRowId) => SECTIONS.find((entry) => entry.id === SETTING_ROWS.find((row) => row.id === id)?.section)?.group;
    expect(["profile", "language", "sendKey", "usage", "workspaceBackup"].map((id) => home(id as SettingRowId))).toEqual(["you", "you", "you", "you", "you"]);
    expect(["engines", "providerKeys", "routing", "backupModel", "newBotDefaults"].map((id) => home(id as SettingRowId))).toEqual(["bots", "bots", "bots", "bots", "bots"]);
    expect(["approveForMe", "alwaysAllowed", "activity"].map((id) => home(id as SettingRowId))).toEqual(["safety", "safety", "safety"]);
    expect(["phone", "serverPairing", "desktopWorkspaces", "builtInBrowser", "apps"].map((id) => home(id as SettingRowId))).toEqual(["connect", "connect", "connect", "connect", "connect"]);
    expect(["skin", "font", "sidebarDensity", "notificationSounds"].map((id) => home(id as SettingRowId))).toEqual(["appearance", "appearance", "appearance", "appearance"]);
    expect(["diagnostics", "threadConcurrency", "mcpCalls", "threadCleanup", "decisionModel", "experimental", "replayTour"].map((id) => home(id as SettingRowId)))
      .toEqual(["advanced", "advanced", "advanced", "advanced", "advanced", "advanced", "advanced"]);
  });

  // UI-09: no engine or vendor is named in the index; search reads them from data.
  it.each(["OpenRouter", "OpenAI", "Anthropic", "xAI", "Mistral", "MiniMax", "Cerebras", "Groq", "OpenCode"])(
    "finds the %s key row through the credential registry", (name) => {
      expect(searchSettings(name)).toContain("connections");
    },
  );

  it("finds an engine by the name its instance reports, and only from that data", () => {
    const data = { engines: ["Acme Agent", "Second Engine"] };
    expect(searchSettings("acme agent", data)).toContain("engines");
    expect(searchSettings("Second", data)).toContain("engines");
    expect(searchSettings("acme agent")).not.toContain("engines");
  });
});

describe("the analytics switch", () => {
  afterEach(() => vi.unstubAllEnvs());
  const shown = () => rowsOf("general").some((row) => row.id === "analytics");

  it("is there, and found, only in a build that names a project", () => {
    vi.stubEnv("VITE_POSTHOG_KEY", "");
    expect(shown()).toBe(false);
    expect(searchSettings("telemetry")).toEqual([]);
    vi.stubEnv("VITE_POSTHOG_KEY", "phc_test");
    expect(shown()).toBe(true);
    expect(searchSettings("telemetry")).toEqual(["general"]);
  });
});
