// Simple mode's Settings: five pages, the groups but Advanced, stacking what
// Advanced shows as separate pages, and every old deep link still landing.
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection } from "@/state/store";
import type { Switch } from "./SettingsPrimitives";
import { SECTIONS, SIMPLE_HIDDEN_SECTIONS, SIMPLE_PAGES, SettingsModal, revealSettingsBlock } from "./SettingsModal";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({
  section: "general" as AppSettingsSection,
  advancedMode: false,
  config: { features: { browser: false }, browserEngine: { kind: "bundled", installable: true }, composio: { mode: "self" } } as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
  switches: [] as ComponentProps<typeof Switch>[],
  ownerOrAdmin: null as boolean | null,
}));

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { appSettingsSection: fixture.section, instances: [], bots: [], config: fixture.config }, dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advancedMode,
  setAdvancedMode: vi.fn(),
}));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("./SettingsPrimitives", async (importOriginal) => {
  const original = await importOriginal<typeof import("./SettingsPrimitives")>();
  return {
    ...original,
    Switch: (props: ComponentProps<typeof Switch>) => {
      fixture.switches.push(props);
      return createElement(original.Switch, props);
    },
  };
});
// Each page's own content has its own tests; here a marker says which ran.
const { marker } = vi.hoisted(() => ({
  marker: (name: string) => () => `MARKER:${name};`,
}));
vi.mock("./bring-setup/BringSetup", () => ({ BringSetup: marker("bringSetup") }));
vi.mock("./EnginesSettings", () => ({ EnginesSettings: marker("engines") }));
vi.mock("./DecisionModelSettings", () => ({ DecisionModelSettings: marker("decisionModel") }));
vi.mock("./ModelRoutingSettings", () => ({ ModelRoutingSettings: ({ startFailed }: { startFailed?: boolean }) => `MARKER:routing;${startFailed ? "STARTFAILED;" : ""}` }));
vi.mock("./ApiKeys", () => ({
  ApiKeyRow: marker("apiKey"),
  AnthropicEveryClaudeBot: marker("anthropicEvery"),
  OpenAiCompatUrl: marker("compatUrl"),
  OpenCodeProviderKeys: marker("opencodeProviderKeys"),
  VpsConnection: marker("vps"),
  providerKeyLabels: () => [],
}));
vi.mock("./RemoteComputerSection", () => ({ RemoteComputerSection: marker("companion") }));
vi.mock("./CustomDomainSettings", () => ({ CustomDomainSettings: () => null }));
vi.mock("./CompanionSection", () => ({ CompanionSection: () => null }));
vi.mock("./ServerPairingCard", () => ({ ServerPairingCard: () => null }));
vi.mock("./ConnectedWorkspacesSettings", () => ({ ConnectedWorkspacesSettings: marker("desktopWorkspaces") }));
vi.mock("./LocalComputerSection", () => ({ LocalComputerSection: marker("computer") }));
vi.mock("./CloudAccountSettings", () => ({ CloudAccountSettings: marker("cloudAccount") }));
vi.mock("./OrganizationSettings", () => ({ OrganizationSettings: marker("organization") }));
vi.mock("./PeopleSection", () => ({ PeopleSection: marker("people") }));
vi.mock("./ActivitySection", () => ({ ActivitySection: marker("activity") }));
vi.mock("./UsageSection", () => ({ UsageSection: marker("usage") }));
vi.mock("./WorkspaceBackupSettings", () => ({ WorkspaceBackupSettings: marker("backups") }));
vi.mock("./RoomTurnTimeoutSettings", () => ({ RoomTurnTimeoutSettings: () => null }));
vi.mock("./CompanyBackupSettings", () => ({ CompanyBackupSettings: () => null }));

const desktop = { ogb: { environments: {}, organization: {}, cloudAccount: {} } };

beforeEach(() => {
  vi.clearAllMocks();
  fixture.section = "general";
  fixture.advancedMode = false;
  fixture.config = { features: { browser: false }, browserEngine: { kind: "bundled", installable: true }, composio: { mode: "self" } };
  fixture.switches = [];
  fixture.ownerOrAdmin = null;
  fixture.api.mockResolvedValue({});
  vi.stubGlobal("window", desktop);
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  setLocale("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("en");
});

const render = () => renderToStaticMarkup(createElement(SettingsModal));
const pages = (html: string) => [...html.matchAll(/data-settings-page="([^"]+)"/g)].map((match) => match[1]);
const currentPage = (html: string) => html.match(/data-settings-page="([^"]+)" aria-current="page"/)?.[1];
const blocks = (html: string) => [...html.matchAll(/data-settings-block="([^"]+)"/g)].map((match) => match[1]);
const markers = (html: string) => [...html.matchAll(/MARKER:([^;]+);/g)].map((match) => match[1]);

const PAGES = ["you", "bots", "safety", "connect", "appearance"];

describe("Settings in Simple mode", () => {
  it("draws the six groups but Advanced, five pages, and none of the Advanced-only ones", () => {
    const html = render();
    expect(pages(html)).toEqual(PAGES);
    expect(SIMPLE_PAGES.length).toBeLessThanOrEqual(5);
    // a flat list: no group headings, no per-section rail entries
    expect(html).not.toContain("data-settings-group=");
    expect(html).not.toContain("data-settings-section=");
    for (const hidden of ["backups", "experimental", "workspaces", "skills", "advanced", "decisionModel"]) expect(html).not.toContain(`value="${hidden}"`);
    // the narrow-window picker offers the same five pages
    const picker = html.match(/<select aria-label="Settings"[\s\S]*?<\/select>/)![0];
    expect([...picker.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1])).toEqual(PAGES);
  });

  it("files every Advanced page under one Simple page, or hides it", () => {
    const placed = SIMPLE_PAGES.flatMap((page) => page.sections);
    expect(new Set(placed).size).toBe(placed.length);
    const hidden = SECTIONS.map((entry) => entry.id).filter((id) => !placed.includes(id));
    // the Advanced group, and the four pages Simple left out before (UI-50)
    expect(hidden).toEqual(["backups", "workspaces", "skills", "advanced", "decisionModel", "experimental"]);
    for (const id of hidden) expect(SIMPLE_HIDDEN_SECTIONS).toContain(id);
  });

  it("opens on You, the Advanced mode switch first, then plan and usage", () => {
    const html = render();
    expect(currentPage(html)).toBe("you");
    expect(html.indexOf('aria-label="Advanced mode"')).toBeGreaterThan(0);
    expect(html.indexOf('aria-label="Advanced mode"')).toBeLessThan(html.indexOf("Language"));
    expect(blocks(html)).toEqual(["general", "usage", "cloudAccount", "organization"]);
  });

  // F8: the card's accent border is red in the Hattera skin and read as an error.
  it("frames the Advanced mode card in a neutral hairline, not the accent", () => {
    const html = render();
    const card = html.slice(0, html.indexOf('aria-label="Advanced mode"'));
    const frame = card.slice(card.lastIndexOf("rounded-2xl border"));
    expect(frame).toMatch(/^rounded-2xl border border-hairline\/60 /);
    expect(frame).not.toContain("accent");
  });

  it("stacks Model providers, API keys and New bots on Bots and models, each under its heading", () => {
    fixture.section = "engines";
    const html = render();
    expect(currentPage(html)).toBe("bots");
    expect(blocks(html)).toEqual(["engines", "connections", "newBots", "bringSetup"]);
    const headings = [...html.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((match) => match[1]);
    expect(headings).toEqual(["Model providers", "API keys", "New bots", "Bring your setup"]);
    expect(markers(html).filter((name) => name === "engines")).toEqual(["engines"]);
    expect(html).toContain("More providers for OpenCode bots");
    // Box and Composio moved to Connections → Apps
    expect(html).not.toContain("Integrations");
  });

  it("offers Bring your setup on the person's own computer only", () => {
    fixture.section = "engines";
    const own = fixture.config;
    for (const config of [{ ...own, cloudHome: true }, { ...own, membership: { authority: "portal", pairingCodes: false } }]) {
      fixture.config = config as typeof own;
      expect(blocks(render())).not.toContain("bringSetup");
    }
    fixture.config = own;
    fixture.ownerOrAdmin = false;
    expect(blocks(render())).not.toContain("bringSetup");
  });

  it("offers Model routing on Bots and models only while the routing spine runs (P1-20)", () => {
    fixture.section = "engines";
    expect(blocks(render())).toEqual(["engines", "connections", "newBots", "bringSetup"]);
    fixture.config = { ...fixture.config, features: { browser: false, routingSpine: true } };
    const html = render();
    expect(blocks(html)).toEqual(["engines", "connections", "newBots", "routing", "bringSetup"]);
    expect(markers(html)).toContain("routing");
    expect(html).toContain(">Model routing</h3>");
    expect(html).not.toContain("STARTFAILED");
  });

  it("offers Model routing when the routing spine is on in config but failed to start (A3), opened in that state", () => {
    fixture.section = "engines";
    fixture.config = { ...fixture.config, features: { browser: false, routingSpine: false, routingSpineFailed: true } };
    const html = render();
    expect(blocks(html)).toEqual(["engines", "connections", "newBots", "routing", "bringSetup"]);
    expect(markers(html)).toContain("routing");
    expect(html).toContain("MARKER:routing;STARTFAILED;");
  });

  it("stacks Remote access, Servers, Local VM and Apps on Connections", () => {
    fixture.section = "companion";
    const html = render();
    expect(currentPage(html)).toBe("connect");
    expect(blocks(html)).toEqual(["companion", "desktopWorkspaces", "computer", "apps"]);
    const headings = [...html.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((match) => match[1]);
    expect(headings).toEqual(["Remote access", "Servers", "Local VM", "Apps"]);
    expect(html).toContain('aria-label="Enable the built-in browser"');
  });

  it("puts Approve for me everywhere on Permissions and safety", () => {
    fixture.section = "permissions";
    const html = render();
    expect(currentPage(html)).toBe("safety");
    expect(blocks(html)).toEqual(["permissions"]);
    expect(html).toContain('data-setting-row="approveForMe"');
  });

  it("adds People to You and Activity to Permissions for a hosted workspace's admins in a browser", () => {
    vi.stubGlobal("window", {});
    fixture.ownerOrAdmin = true;
    fixture.section = "people";
    let html = render();
    // no Servers page without the desktop bridge, and no desktop-only account pages
    expect(pages(html)).toEqual(PAGES);
    expect(blocks(html)).toEqual(["general", "usage", "people"]);
    fixture.section = "activity";
    html = render();
    expect(blocks(html)).toEqual(["permissions", "activity"]);
  });

  it("keeps a paired remote client's reduced set: You for this device, Connections and Appearance", () => {
    vi.stubGlobal("window", { ogb: { ...desktop.ogb, remoteClient: { active: true } } });
    fixture.section = "desktopWorkspaces";
    const html = render();
    expect(pages(html)).toEqual(["you", "connect", "appearance"]);
    expect(currentPage(html)).toBe("connect");
    expect(blocks(html)).toEqual(["companion", "desktopWorkspaces"]);
    expect(html).not.toContain('aria-label="Enable the built-in browser"');
  });

  it.each<[AppSettingsSection, string]>([
    ["general", "you"],
    ["usage", "you"],
    ["cloudAccount", "you"],
    ["organization", "you"],
    ["engines", "bots"],
    ["connections", "bots"],
    ["newBots", "bots"],
    ["permissions", "safety"],
    ["companion", "connect"],
    ["remote", "connect"],
    ["desktopWorkspaces", "connect"],
    ["computer", "connect"],
    ["apps", "connect"],
    ["appearance", "appearance"],
  ])("lands a deep link to %s on %s", (section, page) => {
    fixture.section = section;
    const html = render();
    expect(currentPage(html)).toBe(page);
    expect(blocks(html)).toContain(section === "remote" ? "companion" : section);
  });

  it.each<[AppSettingsSection, string]>([
    ["backups", "backups"],
    ["experimental", "skillAuthoring"],
    ["decisionModel", "decisionModel"],
  ])("opens a hidden page (%s) for as long as it is the open one", (section, content) => {
    fixture.section = section;
    const html = render();
    expect(pages(html)).toEqual([...PAGES, section]);
    expect(currentPage(html)).toBe(section);
    if (content === "skillAuthoring") expect(html).toContain("Bots may write their own skills");
    else expect(markers(html)).toContain(content);
  });

  it("scrolls a later section of a stacked page into view, and starts a page at its top", () => {
    const scrollIntoView = vi.fn();
    const querySelector = vi.fn(() => ({ scrollIntoView }));
    const scroller = { scrollTop: 320, querySelector };
    revealSettingsBlock(scroller, "connections", 1);
    expect(querySelector).toHaveBeenCalledWith('[data-settings-block="connections"]');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    revealSettingsBlock(scroller, "engines", 0);
    expect(scroller.scrollTop).toBe(0);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});

describe("the built-in browser switch", () => {
  const browserSwitch = () => fixture.switches.find((props) => props["aria-label"] === "Enable the built-in browser");

  it.each([false, true])("writes features.browser from Computers (advanced: %s)", async (advanced) => {
    fixture.advancedMode = advanced;
    fixture.section = "computer";
    const html = render();
    // it heads the Local VM page in both modes
    expect(html.indexOf('aria-label="Enable the built-in browser"')).toBeLessThan(html.indexOf("MARKER:computer;"));
    const toggle = browserSwitch()!;
    expect(toggle.checked).toBe(false);
    toggle.onClick!({} as never);
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: {} }));
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ features: { browser: true } }),
    });
  });

  it("is no longer on Experimental, which keeps skill drafting", () => {
    fixture.advancedMode = true;
    fixture.section = "experimental";
    const html = render();
    expect(html).not.toContain('aria-label="Enable the built-in browser"');
    expect(html).toContain("Bots may write their own skills");
    expect(browserSwitch()).toBeUndefined();
  });

  it("is found by searching for the browser under Local VM in Advanced", () => {
    const computer = SECTIONS.find((entry) => entry.id === "computer")!;
    const experimental = SECTIONS.find((entry) => entry.id === "experimental")!;
    expect(computer.keywords).toContain("browser");
    expect(experimental.keywords).not.toContain("browser");
  });
});
