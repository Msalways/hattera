// @vitest-environment happy-dom
// A link that opens Settings at page load: the modal is drawn before the
// server's config is in, so which sections there are is not known yet. The
// section asked for waits; only a known absence sends the owner elsewhere.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppSettingsSection } from "@/state/store";
import * as stubbedStore from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  section: "routing" as AppSettingsSection,
  advanced: true,
  config: null as Record<string, unknown> | null,
  ownerOrAdmin: null as boolean | null,
  dispatch: vi.fn(),
}));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { appSettingsSection: fixture.section, instances: [], bots: [], config: fixture.config }, dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("./ModelRoutingSettings", async () => {
  const { useSettingsSpot } = await import("@/lib/settings-spot");
  return { ModelRoutingSettings: () => {
    useSettingsSpot(true);
    return createElement("p", { id: "a-spot" }, "MARKER:routing");
  } };
});
vi.mock("./ActivitySection", () => ({ ActivitySection: () => "MARKER:activity" }));
vi.mock("./EnginesSettings", () => ({ EnginesSettings: () => null }));
vi.mock("./DecisionModelSettings", () => ({ DecisionModelSettings: () => null }));
vi.mock("./DefaultBotSettings", () => ({ DefaultBotSettings: () => null }));
vi.mock("./ApiKeys", () => ({
  ApiKeyRow: () => null, AnthropicEveryClaudeBot: () => null, OpenAiCompatUrl: () => null, OpenCodeProviderKeys: () => null, VpsConnection: () => null, providerKeyLabels: () => [],
}));
const { SettingsModal } = await import("./SettingsModal");
const { requestLinkSpot } = await import("@/lib/app-link");

const WITH_ROUTING = { features: { routingSpine: true } };
let host: HTMLDivElement;
let root: Root;
const draw = () => act(async () => root.render(createElement(SettingsModal)));
const sentTo = () => fixture.dispatch.mock.calls.map(([action]) => (action as { section?: string }).section);

beforeEach(() => {
  Object.assign(fixture, { section: "routing", advanced: true, config: null, ownerOrAdmin: null });
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("a Settings link opened at page load", () => {
  it.each([true, false])("keeps Model routing while the config is on its way, then shows it (advanced: %s)", async (advanced) => {
    fixture.advanced = advanced;
    await draw();
    expect(sentTo()).toEqual([]);
    if (advanced) {
      fixture.config = WITH_ROUTING;
      await draw();
      expect(sentTo()).toEqual([]);
      expect(host.textContent).toContain("MARKER:routing");
    }
  });

  it("brings the link's spot into view last, not the top of its section, also when the spot is drawn at once", async () => {
    fixture.advanced = false;
    fixture.config = WITH_ROUTING;
    const scrolled: string[] = [];
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { scrolled.push(this.id || this.dataset.settingsBlock || "?"); });
    requestLinkSpot("/?settings=routing#a-spot");
    await draw();
    scroll.mockRestore();
    expect(scrolled).toEqual(["routing", "a-spot"]);
  });

  it("goes to the first section once the config says this server has no such one", async () => {
    await draw();
    fixture.config = { features: {} };
    await draw();
    expect(sentTo()).toEqual(["general"]);
  });

  it("keeps the activity log until it is known who is asking", async () => {
    fixture.section = "activity";
    fixture.config = WITH_ROUTING;
    await draw();
    expect(sentTo()).toEqual([]);
    fixture.ownerOrAdmin = false;
    await draw();
    expect(sentTo()).toEqual(["general"]);
  });
});
