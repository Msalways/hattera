// @vitest-environment happy-dom
// UI-21: the Personal / Code switch as a device preference. A first run takes
// its mode from Simple/Advanced once; a choice is kept; the root carries the
// mode for the accent; another window's choice follows; Cmd Shift M.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function load() {
  vi.resetModules();
  return await import("./work-mode");
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.mode;
});
afterEach(() => localStorage.clear());

describe("the Personal / Code mode", () => {
  it("starts a fresh Simple install in Personal and an Advanced one in Code, once", async () => {
    let mode = await load();
    localStorage.setItem("omb-advanced-mode", "0");
    mode.settleWorkModeDefault();
    expect(mode.readWorkMode()).toBe("personal");
    expect(document.documentElement.dataset.mode).toBe("personal");

    localStorage.clear();
    mode = await load();
    localStorage.setItem("omb-advanced-mode", "1");
    mode.settleWorkModeDefault();
    expect(mode.readWorkMode()).toBe("code");
    expect(localStorage.getItem("omb-work-mode")).toBe("code");
    // Simple/Advanced changing later never moves the person between modes
    localStorage.setItem("omb-advanced-mode", "0");
    mode = await load();
    mode.settleWorkModeDefault();
    expect(mode.readWorkMode()).toBe("code");
  });

  it("keeps a choice, marks the root for the accent, and toggles", async () => {
    const mode = await load();
    mode.setWorkMode("code");
    expect(localStorage.getItem("omb-work-mode")).toBe("code");
    expect(document.documentElement.dataset.mode).toBe("code");
    expect(mode.toggleWorkMode()).toBe("personal");
    expect(mode.readWorkMode()).toBe("personal");
    expect(document.documentElement.dataset.mode).toBe("personal");
  });

  it("follows another window's choice", async () => {
    const mode = await load();
    mode.setWorkMode("personal");
    const seen: string[] = [];
    const { createElement, act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    function Probe() { seen.push(mode.useWorkMode()); return null; }
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    localStorage.setItem("omb-work-mode", "code");
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: "omb-work-mode", storageArea: localStorage })));
    expect(seen.at(-1)).toBe("code");
    expect(document.documentElement.dataset.mode).toBe("code");
    await act(async () => root.unmount());
  });

  it("knows Cmd Shift M on a Mac and Ctrl Shift M elsewhere, and nothing else", async () => {
    const { isWorkModeShortcut } = await load();
    const key = (extra: Partial<KeyboardEvent>) => ({ key: "M", metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, isComposing: false, defaultPrevented: false, ...extra });
    expect(isWorkModeShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isWorkModeShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isWorkModeShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isWorkModeShortcut(key({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(isWorkModeShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isWorkModeShortcut(key({ metaKey: true, defaultPrevented: true }), true)).toBe(false);
    expect(isWorkModeShortcut(key({ metaKey: true, key: "n" }), true)).toBe(false);
  });
});
