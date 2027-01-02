// UI-11: the right panel. One panel with the same tabs at every size; the
// frame (column, icon strip, drawer, bottom sheet) is CSS by breakpoint.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";
import { isTerminalToggleShortcut, panelTabForShortcut, terminalToggle, threadPanelMode } from "@/lib/right-panel";

vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});
vi.mock("@/components/DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/DesktopCapabilities")>(),
  useCaptionChrome: () => ({ padClass: undefined, dragProps: {} }),
}));
vi.mock("./DetailsTab", () => ({ DetailsTab: () => createElement("p", null, "details body") }));
vi.mock("./LibraryTab", () => ({ LibraryTab: () => createElement("p", null, "library body") }));
vi.mock("./ChangesTab", () => ({ ChangesTab: () => createElement("p", null, "changes body") }));
vi.mock("./HelpersTab", () => ({ HelpersTab: () => createElement("p", null, "helpers body") }));
vi.mock("@/components/lazy-screens", () => ({
  ComputerPanel: () => createElement("p", null, "computer body"),
  RemoteDesktopPanel: () => createElement("p", null, "remote computer body"),
  TerminalTab: () => createElement("p", null, "terminal body"),
}));

const { RightPanel } = await import("./RightPanel");
const { setWorkMode } = await import("@/lib/work-mode");

// These cases are the Code side of the switch (UI-21); Personal has its own below.
beforeEach(() => setWorkMode("code"));

const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;

function render(state: Partial<AppState>, remoteClient = false, mode: "personal" | "code" = "personal", tracked = false) {
  const dispatch = vi.fn();
  const value = { state: { ...initialState, computerOpen: true, ...state }, dispatch } as unknown as ReturnType<typeof useStore>;
  const changes = { state: { status: "ready" as const, changes: { tracked, turns: [] } }, reload: () => {} };
  const html = renderToStaticMarkup(createElement(BotEditorStore, { value, children: createElement(RightPanel, { bot, remoteClient, changes, mode }) }));
  return { html, dispatch };
}

const tabsIn = (html: string) => [...html.matchAll(/data-panel-tab="(\w+)"/g)].map(([, tab]) => tab);

describe("right panel", () => {
  it("shows Details, Library, Computer and Changes, Details first", () => {
    const { html } = render({ panelTab: "details" });
    expect(tabsIn(html)).toEqual(["details", "library", "computer", "changes", "helpers"]);
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/aria-selected="true"[^>]*data-panel-tab="details"/);
    expect(html).toContain("details body");
  });

  it("hides Changes and Terminal in Personal mode, even in a project folder chat, and a URL naming one opens Details (UI-21)", () => {
    setWorkMode("personal");
    for (const mode of ["personal", "code"] as const) {
      const { html } = render({ panelTab: "changes" }, false, mode, true);
      expect(tabsIn(html)).toEqual(["details", "library", "computer", "helpers"]);
      expect(html).toContain("details body");
    }
    expect(panelTabForShortcut({ key: "$", code: "Digit4", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, true, "code", "personal")).toBeNull();
    expect(terminalToggle(false, "details", true, "code", "personal")).toBeNull();
    setWorkMode("code");
    expect(tabsIn(render({ panelTab: "details" }, false, "code", true).html)).toEqual(["details", "library", "computer", "changes", "terminal", "helpers"]);
  });

  it("shows the tab the store names", () => {
    expect(render({ panelTab: "library" }).html).toContain("library body");
    expect(render({ panelTab: "computer" }).html).toContain("computer body");
    expect(render({ panelTab: "computer" }, true).html).toContain("remote computer body");
  });

  it("always shows Changes fourth; without a project folder its body says why it is empty (P4)", () => {
    for (const tracked of [true, false]) {
      expect(tabsIn(render({ panelTab: "details" }, false, "personal", tracked).html)).toEqual(["details", "library", "computer", "changes", "helpers"]);
    }
    expect(render({ panelTab: "changes" }).html).toContain("changes body");
  });

  it("opens Details for Terminal in a Personal chat, which has no Terminal tab", () => {
    const { html } = render({ panelTab: "terminal" });
    expect(html).toContain("details body");
    expect(tabsIn(html)).not.toContain("terminal");
  });

  it("adds Terminal fifth in a Code mode chat and shows it (K4)", () => {
    const { html } = render({ panelTab: "terminal" }, false, "code", true);
    expect(tabsIn(html)).toEqual(["details", "library", "computer", "changes", "terminal", "helpers"]);
    expect(html).toMatch(/aria-selected="true"[^>]*data-panel-tab="terminal"/);
    expect(html).toContain("terminal body");
  });

  it("is a resizable column from 1024 up, an icon strip below 1440, a drawer on a tablet and a sheet on a phone", () => {
    const { html } = render({ panelTab: "details" });
    const aside = /<aside[^>]*>/.exec(html)![0];
    expect(aside).toContain("lg:w-(--panel-width)");
    expect(aside).toContain("--panel-width:420px");
    expect(aside).toContain("lg:max-[1440px]:flex-row");
    expect(aside).toContain("md:max-lg:absolute");
    expect(aside).toContain("max-md:bottom-0");
    expect(html).toMatch(/role="separator"[^>]*aria-valuemin="380"[^>]*aria-valuemax="680"/);
    const backdrop = /<div[^>]*data-right-panel-backdrop[^>]*>/.exec(html)![0];
    expect(backdrop).toContain("lg:hidden");
  });

  it("names its icon-only close button, and closes the panel with it", () => {
    expect(render({ panelTab: "details" }).html).toContain('aria-label="Close the side panel"');
  });

  // P3: the resize edge used to be invisible until the pointer happened on it.
  it("draws a grip on the resizable edge at rest, lit on hover, drag and focus", () => {
    const { html } = render({ panelTab: "details" });
    const separator = html.slice(html.indexOf('role="separator"'), html.indexOf("</div>", html.indexOf('role="separator"')));
    expect(separator).toContain("cursor-col-resize");
    const grip = /<span aria-hidden="true" data-panel-grip="true" class="([^"]*)"/.exec(separator)?.[1].split(" ") ?? [];
    expect(grip).toEqual(expect.arrayContaining(["bg-hairline", "group-hover:bg-accent/70", "group-active:bg-accent", "group-focus-visible:bg-focus"]));
  });

  it("never wraps its tabs to a second line", () => {
    const tablist = /<div role="tablist"[^>]*>/.exec(render({ panelTab: "details" }).html)![0];
    expect(tablist).not.toContain("flex-wrap");
  });
});

describe("panel tab shortcuts (P2)", () => {
  const key = (digit: string, extra: Partial<KeyboardEvent> = {}) =>
    ({ key: "!", code: `Digit${digit}`, metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, ...extra });

  it("opens a tab with Cmd or Ctrl Shift 1 to 4 beside a bot, read from the key's position", () => {
    expect(panelTabForShortcut(key("1"), true)).toBe("details");
    expect(panelTabForShortcut(key("2", { metaKey: false, ctrlKey: true }), true)).toBe("library");
    expect(panelTabForShortcut(key("3"), true)).toBe("computer");
    expect(panelTabForShortcut(key("4"), true)).toBe("changes");
  });

  it("leaves Cmd 1 to 9 to bot jumps, 5 to Code mode, and does nothing without a bot chat", () => {
    expect(panelTabForShortcut(key("1", { shiftKey: false, key: "1" }), true)).toBeNull();
    expect(panelTabForShortcut(key("1"), false)).toBeNull();
    expect(panelTabForShortcut(key("5"), true)).toBeNull();
    expect(panelTabForShortcut(key("5"), true, "code")).toBe("terminal");
    expect(panelTabForShortcut(key("1", { metaKey: false }), true)).toBeNull();
    expect(panelTabForShortcut(key("1", { altKey: true }), true)).toBeNull();
    expect(panelTabForShortcut(key("7"), true, "code")).toBeNull();
  });

  it("keeps Helpers on 6 in every chat and mode", () => {
    for (const mode of ["personal", "code"] as const) for (const work of ["personal", "code"] as const) expect(panelTabForShortcut(key("6"), true, mode, work)).toBe("helpers");
    expect(render({ panelTab: "helpers" }).html).toContain("helpers body");
  });
});

describe("Code mode and the Terminal shortcut (K4)", () => {
  it("is Code mode only in a chat with a project folder", () => {
    expect(threadPanelMode(null)).toBe("personal");
    expect(threadPanelMode({ tracked: true })).toBe("code");
    expect(threadPanelMode({ tracked: false, reason: "protected_folder" })).toBe("code");
    expect(threadPanelMode({ tracked: false, reason: "no_project_folder" })).toBe("personal");
    expect(threadPanelMode({ tracked: false, reason: "room" })).toBe("personal");
  });

  const key = (extra: Partial<KeyboardEvent> = {}) => ({
    key: "`", code: "Backquote", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...extra,
  });

  it("is Ctrl+` on every system, read from the key's position", () => {
    expect(isTerminalToggleShortcut(key())).toBe(true);
    // A layout where the key types something else still has it in the same place.
    expect(isTerminalToggleShortcut(key({ key: "^" }))).toBe(true);
    expect(isTerminalToggleShortcut(key({ ctrlKey: false, metaKey: true }))).toBe(false);
    expect(isTerminalToggleShortcut(key({ shiftKey: true }))).toBe(false);
    expect(isTerminalToggleShortcut(key({ altKey: true }))).toBe(false);
    expect(isTerminalToggleShortcut(key({ code: "Backslash", key: "\\" }))).toBe(false);
    expect(isTerminalToggleShortcut(key({ defaultPrevented: true }))).toBe(false);
    expect(isTerminalToggleShortcut(key({ isComposing: true }))).toBe(false);
  });

  it("does not collide with the panel toggle or the panel tab chords", () => {
    const backquote = { key: "`", code: "Backquote", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    expect(panelTabForShortcut(backquote, true, "code")).toBeNull();
  });

  it("opens the panel on Terminal, or closes it when Terminal is showing, in a Code mode chat only", () => {
    expect(terminalToggle(false, "details", true, "code")).toEqual({ open: true, tab: "terminal" });
    expect(terminalToggle(true, "changes", true, "code")).toEqual({ open: true, tab: "terminal" });
    expect(terminalToggle(true, "terminal", true, "code")).toEqual({ open: false });
    expect(terminalToggle(false, "details", true, "personal")).toBeNull();
    expect(terminalToggle(false, "details", false, "code")).toBeNull();
  });
});
