// @vitest-environment happy-dom
// UI-53: the tour is three coach marks, each on something Simple mode shows
// (the message box, the mode and model chips, the sidebar), and ends on
// Start chatting. With the welcome's three screens that is 6 before the
// first message, the limit. Clicking the pointed-at control counts as Next
// and the click still reaches the control.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { beatsFor, EMPTY_ONBOARDING, WELCOME_VERSION } from "@/lib/onboarding";
import * as stubbedStore from "@/state/store";

type Action = { label: string; onClick: () => void };
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", () => ({ api: store.api, useStore: () => ({ state: store.state, dispatch: store.dispatch }) }));
vi.mock("./Spotlight", async () => {
  const { createElement: h } = await import("react");
  return {
    Spotlight: ({ anchor, children, progress, primary, secondary }: { anchor: string | null; children: ReactNode; progress?: string; primary?: Action; secondary?: Action }) =>
      h("div", { "data-testid": "tip", "data-anchor": anchor ?? "" }, h("small", null, progress), h("p", null, children),
        secondary && h("button", { onClick: secondary.onClick }, secondary.label),
        primary && h("button", { onClick: primary.onClick }, primary.label)),
  };
});
const { GuidedTour, TOUR_STEPS } = await import("./GuidedTour");

let host: HTMLDivElement;
let anchors: HTMLDivElement;
let root: Root;
const record = { ...EMPTY_ONBOARDING, completedAt: "2026-12-17T00:00:00.000Z", version: WELCOME_VERSION, outcome: "finished" as const, hintsSeen: [] as string[] };
const render = () => act(() => root.render(createElement(GuidedTour)));
const tip = () => host.querySelector<HTMLElement>('[data-testid="tip"]');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.state = { config: { onboarding: { ...record, hintsSeen: [] } }, welcomeOpen: false, tourOpen: true, selectedId: "pepper", bots: [{ id: "pepper", name: "Pepper", messages: [] }] };
  // the server saves the hint list and answers with the new config
  store.api.mockReset();
  store.api.mockImplementation(async (_path: string, options: { body: string }) => {
    const config = store.state.config as { onboarding: typeof record };
    const next = { ...config, onboarding: { ...config.onboarding, ...JSON.parse(options.body).onboarding } };
    return next;
  });
  store.dispatch.mockReset();
  store.dispatch.mockImplementation((action: { type: string; config?: unknown; open?: boolean }) => {
    if (action.type === "configStatus") store.state = { ...store.state, config: action.config };
    if (action.type === "toggleTour") store.state = { ...store.state, tourOpen: action.open };
  });
  // the three things the tour points at, as the app renders them
  anchors = document.createElement("div");
  anchors.innerHTML = '<aside data-tour="sidebar"><button>Routines</button></aside><div data-tour="composer"><textarea></textarea></div><span data-tour="mode-model"><button id="chip">Auto</button></span>';
  document.body.append(anchors);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  anchors.remove();
  vi.unstubAllGlobals();
});

describe("the guided tour, walked", () => {
  it("is three coach marks in Simple mode's words, ending on Start chatting", async () => {
    const steps: Array<{ anchor: string; text: string }> = [];
    render();
    for (let i = 0; i < 10 && tip(); i++) {
      steps.push({ anchor: tip()!.dataset.anchor!, text: tip()!.textContent ?? "" });
      const buttons = Array.from(tip()!.querySelectorAll("button"));
      act(() => buttons.at(-1)!.click());
      await settle();
      render();
    }
    expect(steps.map((s) => s.anchor)).toEqual(["composer", "mode-model", "sidebar"]);
    expect(steps[0]!.text).toContain("Tour, 1 of 3");
    expect(steps[0]!.text).toContain("Talk to Pepper here. Tap a first task to put it in the message box");
    expect(steps[1]!.text).toContain("Pepper asks before it runs commands or edits files.");
    expect(steps[1]!.text).toContain("Auto picks a good model");
    expect(steps[2]!.text).toContain("Needs you collects what waits on you. Rooms put several bots on one task.");
    expect(steps[2]!.text).toMatch(/Start chatting$/);
    expect(store.state.tourOpen).toBe(false);
  });

  it("keeps the first message at most 6 screens away: 3 welcome screens and 3 coach marks", () => {
    expect(beatsFor().length + TOUR_STEPS.length).toBe(6);
    expect(beatsFor().length + TOUR_STEPS.length).toBeLessThanOrEqual(6);
  });

  it("counts a click on the pointed-at control as Next, and lets the click through", async () => {
    store.state = { ...store.state, config: { onboarding: { ...record, hintsSeen: ["tour.composer"] } } };
    render();
    expect(tip()!.dataset.anchor).toBe("mode-model");
    const chip = document.getElementById("chip")!;
    const reached = vi.fn();
    chip.addEventListener("click", reached);
    act(() => chip.click());
    await settle();
    render();
    expect(reached).toHaveBeenCalledOnce();
    expect(tip()!.dataset.anchor).toBe("sidebar");
  });

  it("centres the card when the control is not on screen, instead of waiting on it", async () => {
    vi.useFakeTimers();
    try {
      anchors.querySelector("aside")!.remove();
      store.state = { ...store.state, config: { onboarding: { ...record, hintsSeen: ["tour.composer", "tour.model"] } } };
      render();
      act(() => vi.advanceTimersByTime(500));
      expect(tip()!.dataset.anchor).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});
