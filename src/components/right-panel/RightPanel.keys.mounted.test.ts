// @vitest-environment happy-dom
// P1: where the right panel covers the chat (a tablet drawer, a phone
// sheet), Esc closes it like any other drawer; ⌘\ (Ctrl+\) shows or hides
// it from the chat. Beside the chat (a column) Esc is left to the message box.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Bot, type useStore } from "@/state/store";
import { closesOverlayPanel, isPanelToggleShortcut } from "@/lib/right-panel";

vi.mock("@/components/DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/DesktopCapabilities")>(),
  useCaptionChrome: () => ({ padClass: undefined, dragProps: {} }),
}));
vi.mock("./DetailsTab", () => ({ DetailsTab: () => createElement("input", { "aria-label": "field in details" }) }));
vi.mock("./LibraryTab", () => ({ LibraryTab: () => null }));
vi.mock("./ChangesTab", () => ({ ChangesTab: () => null }));
vi.mock("./HelpersTab", () => ({ HelpersTab: () => null }));
vi.mock("@/components/lazy-screens", () => ({ ComputerPanel: () => null, RemoteDesktopPanel: () => null, TerminalTab: () => createElement("p", null, "terminal body") }));

const { RightPanel, usePanelToggleShortcut } = await import("./RightPanel");
// The Code side of the switch (UI-21), where Terminal lives.
const { setWorkMode } = await import("@/lib/work-mode");

const changes = { state: { status: "loading" as const }, reload: () => {} };
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
let root: Root;
let host: HTMLDivElement;
let dispatch: ReturnType<typeof vi.fn>;

function stubWidth(inline: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1024px)" ? inline : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function mount(children: ReturnType<typeof createElement>, panelTab = "details") {
  dispatch = vi.fn();
  const value = { state: { ...initialState, computerOpen: true, panelTab }, dispatch } as unknown as ReturnType<typeof useStore>;
  act(() => root.render(createElement(BotEditorStore, { value, children })));
}

const press = (init: KeyboardEventInit, target: EventTarget = document.body) =>
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

beforeEach(() => {
  setWorkMode("code");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Esc on the right panel", () => {
  it("closes the panel where it covers the chat", () => {
    stubWidth(false);
    mount(createElement(RightPanel, { bot, remoteClient: false, changes, mode: "personal" }));
    press({ key: "Escape" }, host.querySelector("input")!);
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: false });
  });

  it("leaves Esc alone beside the chat, and when something inside already used it", () => {
    stubWidth(true);
    mount(createElement(RightPanel, { bot, remoteClient: false, changes, mode: "personal" }));
    press({ key: "Escape" });
    expect(dispatch).not.toHaveBeenCalled();

    stubWidth(false);
    mount(createElement(RightPanel, { bot, remoteClient: false, changes, mode: "personal" }));
    const input = host.querySelector("input")!;
    input.addEventListener("keydown", (event) => event.preventDefault());
    press({ key: "Escape" }, input);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("leaves a dialog or menu on top of the panel to close itself", () => {
    const inside = (selector: string) => ({ closest: (s: string) => (s.includes(selector) ? {} : null) });
    const escape = { key: "Escape", defaultPrevented: false, isComposing: false };
    expect(closesOverlayPanel(escape, true, inside('[role="dialog"]') as unknown as EventTarget)).toBe(false);
    expect(closesOverlayPanel(escape, true, inside('[role="menu"]') as unknown as EventTarget)).toBe(false);
    expect(closesOverlayPanel(escape, true, document.body)).toBe(true);
    expect(closesOverlayPanel({ ...escape, isComposing: true }, true, document.body)).toBe(false);
  });
});

describe("⌘\\ toggles the panel", () => {
  function Chat() {
    usePanelToggleShortcut();
    return null;
  }

  it("shows or hides the panel with Cmd or Ctrl and backslash, the message box included", () => {
    stubWidth(true);
    mount(createElement(Chat));
    const box = document.createElement("textarea");
    document.body.append(box);
    press({ key: "\\", code: "Backslash", metaKey: true }, box);
    press({ key: "\\", code: "Backslash", ctrlKey: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel" });
    box.remove();
  });

  it("needs the modifier, and no other", () => {
    const key = (extra: Partial<KeyboardEvent>) => ({ key: "\\", code: "Backslash", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...extra });
    expect(isPanelToggleShortcut(key({}))).toBe(true);
    // a layout where the key prints another character still has the physical key
    expect(isPanelToggleShortcut(key({ key: "#" }))).toBe(true);
    expect(isPanelToggleShortcut(key({ metaKey: false }))).toBe(false);
    expect(isPanelToggleShortcut(key({ shiftKey: true }))).toBe(false);
    expect(isPanelToggleShortcut(key({ altKey: true }))).toBe(false);
  });
});

describe("the Terminal tab on a phone (K4, UI-61)", () => {
  it("keeps its place in the strip and shows the read-only phone terminal instead of opening a shell", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 767.98px)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mount(createElement(RightPanel, { bot, remoteClient: false, changes, mode: "code" }), "terminal");
    expect([...host.querySelectorAll("[data-panel-tab]")].map((tab) => tab.getAttribute("data-panel-tab")))
      .toEqual(["details", "library", "computer", "changes", "terminal", "helpers"]);
    const phone = host.querySelector("[data-phone-terminal]");
    expect(phone?.textContent).toContain("read only");
    expect(phone?.querySelector("[data-phone-terminal-empty]")).not.toBeNull();
    // no shell, and nothing to type into
    expect(host.textContent).not.toContain("terminal body");
    expect(phone?.querySelector("input, textarea")).toBeNull();
  });

  it("opens the terminal itself on a larger screen", () => {
    stubWidth(true);
    mount(createElement(RightPanel, { bot, remoteClient: false, changes, mode: "code" }), "terminal");
    expect(host.querySelector("[data-phone-terminal]")).toBeNull();
    expect(host.textContent).toContain("terminal body");
  });
});
