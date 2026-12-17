// @vitest-environment happy-dom
// C2: overlays that close hand keyboard focus back to the chat's message box
// instead of leaving it on the page body.
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_BOX_ATTRIBUTE } from "@/lib/message-box-focus";

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], groups: [] }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("./Avatar", async (importOriginal) => ({ ...await importOriginal<typeof import("./Avatar")>(), BotAvatar: () => null }));

import { CommandPalette } from "./CommandPalette";
import { SidebarNewChatPanel } from "./SidebarNewChatPanel";
import { Spotlight } from "./onboarding/Spotlight";

const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
};

describe("focus after an overlay closes", () => {
  let box: HTMLTextAreaElement;
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    box = document.createElement("textarea");
    box.setAttribute(MESSAGE_BOX_ATTRIBUTE, "");
    document.body.append(box);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (element: ReactElement | null) => flushSync(() => root.render(element));
  const key = (target: EventTarget, init: KeyboardEventInit) =>
    flushSync(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

  it("returns to the message box after Esc closes the command palette", async () => {
    render(createElement(CommandPalette));
    key(window, { key: "k", metaKey: true });
    const search = container.querySelector("input")!;
    search.focus();
    expect(document.activeElement).toBe(search);
    key(search, { key: "Escape" });
    expect(container.querySelector("[role=dialog]")).toBeNull();
    await frames();
    expect(document.activeElement).toBe(box);
  });

  it("returns to the message box after the New chat picker closes", async () => {
    render(createElement(SidebarNewChatPanel, { anchor: null, onClose: () => {}, onNewBot: () => {}, onNewGroup: () => {} }));
    expect(document.activeElement?.tagName).toBe("INPUT");
    render(null);
    await frames();
    expect(document.activeElement).toBe(box);
  });

  it("returns to the message box after a tour card closes", async () => {
    render(createElement(Spotlight, { anchor: null, placement: "below", onDone: () => {}, primary: { label: "Finish", onClick: () => {} }, children: "Done" }));
    container.querySelector("button")?.focus();
    render(null);
    await frames();
    expect(document.activeElement).toBe(box);
  });
});
