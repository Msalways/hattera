// @vitest-environment happy-dom
// The Routines page in a live DOM. UI-54: a routine picked in the palette
// (showRoutines with its id) opens on the page with its details.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";
import type { Routine } from "../../../shared/routines";

const fixture = vi.hoisted(() => ({ state: undefined as AppState | undefined, dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/app-store", async (importOriginal) => {
  const stubbed = await import("@/state/store");
  return { ...await importOriginal<typeof import("@/state/app-store")>(), ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbed.useStore()) };
});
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
