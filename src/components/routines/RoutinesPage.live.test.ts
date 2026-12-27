// @vitest-environment happy-dom
// The Routines page in a live DOM. UI-54: a routine picked in the palette
// (showRoutines with its id) opens on the page with its details. UI-52: List
// is the default on a phone; a routine's details have one "Open its thread".
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";
import type { Routine } from "../../../shared/routines";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => ({ state: undefined as AppState | undefined, dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: {}, dictation: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { initialState } = await import("@/state/store");
const { RoutinesPage } = await import("../RoutineCalendarPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = { avatarUrl: null, createdAt: 0, id: "pepper", threadId: "pepper-main", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "test" } } as Bot;
const routine = { id: "r-brief", name: "Morning brief", prompt: "Summarise the news", target: "bot", botId: "pepper", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, createdAt: 1, updatedAt: 1 } as unknown as Routine;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.dispatch.mockClear();
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ calls: [] }))));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (focus: AppState["routinesFocus"]) => {
  fixture.state = { ...initialState, bots: [bot], routines: [routine], routinesFocus: focus };
  return act(async () => root.render(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })));
};

describe("a routine named from the palette (UI-54)", () => {
  it("opens with its details", async () => {
    await render({ view: "list", routineId: "r-brief", nonce: 1 });
    expect(host.textContent).toContain("Summarise the news");
  });

  it("does not open details for the logs' routine filter", async () => {
    await render({ section: "logs", routineId: "r-brief", nonce: 1 });
    expect(host.textContent).not.toContain("Summarise the news");
  });
});

describe("Routines in the layout (UI-52)", () => {
  const phone = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 767.98px") ? matches : false, addEventListener: () => {}, removeEventListener: () => {} }));
  const pressed = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-pressed="true"]')].map((button) => button.textContent).filter((text) => ["Day", "Week", "List"].includes(text ?? ""));

  it("opens on the List on a phone, and on the Week on a wide window", async () => {
    phone(true);
    await render({ nonce: 0 });
    expect(pressed()).toEqual(["List"]);
    await act(async () => root.unmount());
    root = createRoot(host);
    phone(false);
    await render({ nonce: 0 });
    expect(pressed()).toEqual(["Week"]);
  });

  it("gives a routine's details one Open its thread, to where its results go", async () => {
    fixture.state = { ...initialState, bots: [{ ...bot, mainThreadId: "pepper-main" } as Bot], routines: [routine], routinesFocus: { view: "list", routineId: "r-brief", nonce: 1 } };
    await act(async () => root.render(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })));
    const open = [...host.querySelectorAll<HTMLButtonElement>("button")].filter((button) => /^Open .*thread$/.test(button.textContent ?? ""));
    expect(open.map((button) => button.textContent)).toEqual(["Open its thread"]);
    expect(open[0]!.dataset.openItsThread).toBe("results");
    await act(async () => open[0]!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "pepper" });
  });
});

describe("a new routine from the page", () => {
  const scout = { ...bot, id: "scout", threadId: "scout-main", name: "Scout" } as Bot;
  const who = () => [...host.querySelectorAll('[role="dialog"] button[aria-controls]')].find((line) => line.firstElementChild?.textContent === "Who")?.textContent;
  const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

  it("from an empty place in the calendar is for the bot it is filtered by", async () => {
    fixture.state = { ...initialState, bots: [bot, scout], routines: [], routinesFocus: { view: "calendar", botId: "scout", nonce: 1 } };
    await act(async () => root.render(createElement(RoutinesPage, { onBack: vi.fn(), onOpenRoom: vi.fn() })));
    await act(async () => {
      host.querySelector('[role="gridcell"][aria-label$="calendar"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      document.dispatchEvent(new PointerEvent("pointerup"));
    });
    expect(who()).toContain("Scout");
  });

  it("leaves letters alone while a dialog is open", async () => {
    await render({ view: "list", nonce: 1 });
    await press("c");
    const title = () => host.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(title()), "value")!.set!.call(title(), "Mine");
      title().dispatchEvent(new Event("input", { bubbles: true }));
    });
    host.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-controls]')!.focus();
    await press("w");
    await press("c");
    expect(title().value).toBe("Mine");
    expect(host.querySelector('[aria-pressed="true"]')!.textContent).toBe("List");
  });
});
