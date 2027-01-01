// @vitest-environment happy-dom
// UI-60: the right panel on a tablet (834x1194, a drawer over the chat) and
// a phone (390x844, a bottom sheet with peek, half and full heights). Every
// tab opens at both sizes, and the sheet keeps its height across a reload.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Bot, type useStore } from "@/state/store";
import { PANEL_TABS, type PanelTab } from "@/lib/right-panel";
import { SHEET_HEIGHT_KEY } from "@/lib/panel-sheet";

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
  RemoteDesktopPanel: () => createElement("p", null, "remote body"),
  TerminalTab: () => createElement("p", null, "terminal body"),
}));

const { RightPanel } = await import("./RightPanel");
const { setWorkMode } = await import("@/lib/work-mode");

const changes = { state: { status: "loading" as const }, reload: () => {} };
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const TABLET = { width: 834, height: 1194 };
const PHONE = { width: 390, height: 844 };
let root: Root;
let host: HTMLDivElement;
let dispatch: ReturnType<typeof vi.fn>;

/** A screen of this size: media queries answer for its width, as the
 * browser would, and window.innerHeight is its height. */
function screen({ width, height }: { width: number; height: number }) {
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query)?.[1];
    const max = /max-width:\s*([\d.]+)px/.exec(query)?.[1];
    return { matches: (min === undefined || width >= Number(min)) && (max === undefined || width <= Number(max)), addEventListener: () => {}, removeEventListener: () => {} };
  });
  vi.stubGlobal("innerHeight", height);
}

function mount(panelTab: PanelTab = "details") {
  dispatch = vi.fn();
  const value = { state: { ...initialState, computerOpen: true, panelTab }, dispatch } as unknown as ReturnType<typeof useStore>;
  act(() => root.render(createElement(BotEditorStore, { value, children: createElement(RightPanel, { bot, remoteClient: false, changes, mode: "code" }) })));
}

function remount(panelTab: PanelTab = "details") {
  act(() => root.unmount());
  root = createRoot(host);
  mount(panelTab);
}

const panel = () => host.querySelector<HTMLElement>("[data-right-panel]")!;
const handle = () => host.querySelector<HTMLButtonElement>("[data-sheet-handle]")!;
const pointer = (type: string, clientY: number) => act(() => {
  handle().dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientY, pointerId: 1 }));
});

beforeEach(() => {
  setWorkMode("code");
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe.each([["tablet 834x1194", TABLET], ["phone 390x844", PHONE]] as const)("every tab on a %s", (_name, size) => {
  it.each(PANEL_TABS)("opens %s, selected in the strip, with its own body", (tab) => {
    screen(size);
    mount(tab);
    expect([...host.querySelectorAll("[data-panel-tab]")].map((node) => node.getAttribute("data-panel-tab"))).toEqual([...PANEL_TABS]);
    expect(host.querySelector(`[data-panel-tab="${tab}"]`)!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("[data-right-panel-body]")!.getAttribute("data-right-panel-body")).toBe(tab);
    const body = host.querySelector("[data-right-panel-body]")!.textContent;
    // a phone gets the read-only terminal, never a shell (UI-61)
    if (tab === "terminal" && size === PHONE) expect(host.querySelector("[data-phone-terminal]")).not.toBeNull();
    else expect(body).toBe(`${tab} body`);
  });

  it("covers the chat: a backdrop that closes it, and Esc closes it", () => {
    screen(size);
    mount();
    act(() => host.querySelector("[data-right-panel-backdrop]")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: false });
    dispatch.mockClear();
    act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: false });
  });

  it("moves between tabs with the arrow keys", () => {
    screen(size);
    mount("library");
    act(() => { host.querySelector("[data-panel-tab='library']")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: true, tab: "computer" });
  });
});

describe("the phone sheet's height", () => {
  it("opens at half, and a tap on the handle steps peek, half, full", () => {
    screen(PHONE);
    mount();
    expect(panel().dataset.sheetHeight).toBe("half");
    expect(panel().style.getPropertyValue("--sheet-height")).toBe("56dvh");
    expect(handle().getAttribute("aria-label")).toBe("Panel height: Half. Tap to change");
    act(() => handle().click());
    expect(panel().dataset.sheetHeight).toBe("full");
    expect(panel().style.getPropertyValue("--sheet-height")).toBe("92dvh");
    act(() => handle().click());
    expect(panel().dataset.sheetHeight).toBe("peek");
    expect(panel().style.getPropertyValue("--sheet-height")).toBe("32dvh");
  });

  it("keeps its height on reload", () => {
    screen(PHONE);
    mount();
    act(() => handle().click());
    expect(localStorage.getItem(SHEET_HEIGHT_KEY)).toBe("full");
    remount("library");
    expect(panel().dataset.sheetHeight).toBe("full");
  });

  it("steps with the arrow keys on the handle", () => {
    screen(PHONE);
    mount();
    act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(panel().dataset.sheetHeight).toBe("peek");
    act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    expect(panel().dataset.sheetHeight).toBe("full");
    expect(localStorage.getItem(SHEET_HEIGHT_KEY)).toBe("full");
  });

  it("follows a drag of the handle, settles on the nearest height, and the click that ends it is not a tap", () => {
    screen(PHONE);
    mount();
    pointer("pointerdown", 400);
    pointer("pointermove", 150);
    expect(panel().style.getPropertyValue("--sheet-height")).toBe(`${Math.round(0.56 * 844 + 250)}px`);
    pointer("pointerup", 150);
    act(() => handle().click());
    expect(panel().dataset.sheetHeight).toBe("full");
    expect(panel().style.getPropertyValue("--sheet-height")).toBe("92dvh");
    expect(localStorage.getItem(SHEET_HEIGHT_KEY)).toBe("full");
  });

  it("closes when pulled well below peek, and keeps the height it had", () => {
    screen(PHONE);
    localStorage.setItem(SHEET_HEIGHT_KEY, "peek");
    mount();
    pointer("pointerdown", 600);
    pointer("pointermove", 780);
    pointer("pointerup", 780);
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: false });
    expect(localStorage.getItem(SHEET_HEIGHT_KEY)).toBe("peek");
  });
});
