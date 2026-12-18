// @vitest-environment happy-dom
// A turn the router could not route (nothing in the model pool for the
// bot's role): the row says so in the server's words and its one next step
// opens the Settings spot the row names, in place of Retry, which would hit
// the same empty pool again.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { settingsPath, settingsSpot } from "../../shared/app-paths";
import { setLocale } from "@/lib/i18n";
import * as stubbedStore from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("@/lib/app-link", () => ({
  openAppLink: (link: string) => { fixture.opened.push(link); },
}));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: {}, instances: [] as InstanceInfo[], bots: [] }, dispatch: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => null }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./ChatView");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  fixture.opened.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const words = "Scout's turn did not run: no model in the model pool can serve the general role yet. Admit the models your signed-in engines offer in Settings, AI, Model routing, then send again.";
const show = async (tool: NonNullable<Message["tool"]>, onRetry?: () => void) => {
  await act(async () => root.render(createElement(FailedTurnRow, { tool, engine: undefined, onRetry })));
  return [...host.querySelectorAll("button")];
};

describe("a turn the router could not route", () => {
  it("says why and opens the model pool's first-run step instead of offering Retry", async () => {
    const link = settingsPath("routing", settingsSpot.poolSetup);
    const buttons = await show(failedTurnTool(words, { settingsLink: link }), vi.fn());
    expect(host.textContent).toContain("no model in the model pool can serve the general role yet");
    expect(buttons.map((node) => node.textContent)).toEqual(["Open in Settings"]);
    await act(async () => buttons[0]!.click());
    expect(fixture.opened).toEqual([link]);
  });

  it("keeps Retry for a row with no Settings spot", async () => {
    const buttons = await show(failedTurnTool("rate limited"), vi.fn());
    expect(buttons.map((node) => node.textContent?.trim())).toEqual(["Retry"]);
  });
});
