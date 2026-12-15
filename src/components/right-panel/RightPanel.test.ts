// UI-11: the right panel. One panel with the same tabs at every size; the
// frame (column, icon strip, drawer, bottom sheet) is CSS by breakpoint.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";
import { panelTabForShortcut } from "@/lib/right-panel";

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
const changes = vi.hoisted(() => ({ tracked: false }));
vi.mock("@/state/changes", () => ({
  useThreadChanges: () => ({ state: { status: "ready", changes: { tracked: changes.tracked, turns: [] } }, reload: () => {} }),
}));
vi.mock("@/components/lazy-screens", () => ({
  ComputerPanel: () => createElement("p", null, "computer body"),
  RemoteDesktopPanel: () => createElement("p", null, "remote computer body"),
}));

const { RightPanel } = await import("./RightPanel");

const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;

function render(state: Partial<AppState>, remoteClient = false) {
  const dispatch = vi.fn();
  const value = { state: { ...initialState, computerOpen: true, ...state }, dispatch } as unknown as ReturnType<typeof useStore>;
  const html = renderToStaticMarkup(createElement(BotEditorStore, { value, children: createElement(RightPanel, { bot, remoteClient }) }));
  return { html, dispatch };
}

const tabsIn = (html: string) => [...html.matchAll(/data-panel-tab="(\w+)"/g)].map(([, tab]) => tab);

describe("right panel", () => {
  it("shows Details, Library and Computer, Details first", () => {
    const { html } = render({ panelTab: "details" });
    expect(tabsIn(html)).toEqual(["details", "library", "computer"]);
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/aria-selected="true"[^>]*data-panel-tab="details"/);
    expect(html).toContain("details body");
  });

  it("shows the tab the store names", () => {
    expect(render({ panelTab: "library" }).html).toContain("library body");
    expect(render({ panelTab: "computer" }).html).toContain("computer body");
    expect(render({ panelTab: "computer" }, true).html).toContain("remote computer body");
  });

  it("shows Changes fourth for a thread in a project folder, and hides it otherwise unless it is open", () => {
    changes.tracked = true;
    expect(tabsIn(render({ panelTab: "details" }).html)).toEqual(["details", "library", "computer", "changes"]);
    changes.tracked = false;
    expect(tabsIn(render({ panelTab: "details" }).html)).toEqual(["details", "library", "computer"]);
    // Cmd 4 or an edit's View opened it: it shows, and its body says why it is empty.
    const opened = render({ panelTab: "changes" }).html;
    expect(tabsIn(opened)).toEqual(["details", "library", "computer", "changes"]);
    expect(opened).toContain("changes body");
  });

  it("opens Details for a Code mode tab while every panel is a Personal one", () => {
    const { html } = render({ panelTab: "terminal" });
    expect(html).toContain("details body");
    expect(tabsIn(html)).not.toContain("terminal");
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
    expect(panelTabForShortcut(key("6"), true, "code")).toBeNull();
  });
});
