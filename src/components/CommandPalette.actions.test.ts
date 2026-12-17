// @vitest-environment happy-dom
// F1: the command palette lists Actions first (new thread with the open bot,
// new bot, Needs you, Routines, Team map, Settings, appearance, shortcuts),
// filtered by what is typed; picking one does it and closes the palette.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), selectedId: "pepper", activeView: "chat" as string }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [{ id: "pepper", name: "Pepper", title: "" }], groups: [], selectedId: fixture.selectedId, activeView: fixture.activeView },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => false }));

const { CommandPalette, openCommandPalette } = await import("./CommandPalette");
const { paletteActions } = await import("@/lib/palette-actions");
const { readWorkMode, setWorkMode } = await import("@/lib/work-mode");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  fixture.dispatch.mockClear();
  fixture.selectedId = "pepper";
  fixture.activeView = "chat";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(CommandPalette)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
const type = (text: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("palette actions", () => {
  it("lists the actions first, then bots", async () => {
    await act(async () => openCommandPalette());
    const labels = rows().map((row) => row.textContent ?? "");
    expect(host.textContent).toContain("Actions");
    expect(labels[0]).toContain("New thread with this bot");
    expect(labels.some((label) => label.startsWith("Open Needs you"))).toBe(true);
    expect(labels.at(-1)).toBe("Pepper");
  });

  it("filters by what is typed, and picking one does it and closes", async () => {
    await act(async () => openCommandPalette());
    await type("theme");
    expect(rows().map((row) => row.textContent)).toEqual(["Change theme and appearance"]);
    await act(async () => rows()[0]!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "appearance" });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("New thread starts one with the open bot", async () => {
    await act(async () => openCommandPalette());
    await act(async () => rows()[0]!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "pepper" });
  });

  it("switches Personal / Code, named for where it goes (UI-21)", async () => {
    setWorkMode("personal");
    await act(async () => openCommandPalette());
    await type("code");
    expect(rows().map((row) => row.textContent)).toEqual([expect.stringMatching(/^Switch to Code/)]);
    await act(async () => rows()[0]!.click());
    expect(readWorkMode()).toBe("code");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(paletteActions("personal", { botOpen: false, workMode: "code" }).map((action) => action.label)).toEqual(["Switch to Personal"]);
  });

  it("leaves out New thread with no bot on screen", () => {
    expect(paletteActions("", { botOpen: false }).map((action) => action.id)).not.toContain("new-conversation");
    expect(paletteActions("", { botOpen: true })[0]?.id).toBe("new-conversation");
    expect(paletteActions("routines", { botOpen: true }).map((action) => action.id)).toEqual(["routines"]);
  });
});
