// @vitest-environment happy-dom
// UI-53: the welcome flow end to end, in one card. Three screens before the
// first message, each with Back, dots and "Step n of 3", and "Skip setup".
// No click is swallowed between screens: a screen changes in the click's
// own event. The old flow swapped screens inside a View Transition, whose
// update waits for the browser; a click in that gap hit the old card. The
// stub below is a transition that never gets to run its update, so a flow
// that waited on one would stay on its first screen here.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { EMPTY_ONBOARDING } from "@/lib/onboarding";
import type { Bot, InstanceInfo } from "@/state/store";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), api: store.api }));
vi.mock("@/lib/analytics", () => ({ setEmailGateDone: vi.fn(), track: vi.fn() }));
vi.mock("@/components/Avatar", () => ({ MausAvatar: () => null }));
vi.mock("@/components/ProviderIcons", () => ({ InstanceProviderMark: () => null }));
vi.mock("@/components/EngineSetup", () => ({ EngineSetup: () => null }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { WelcomeFlow } = await import("./WelcomeFlow");

const pepper = { id: "pepper", name: "Pepper", color: "green", soul: "" } as unknown as Bot;
const readyProvider: InstanceInfo = {
  instanceId: "p1", driverKind: "kind-p1", displayName: "Provider Alpha", install: {},
  snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] },
};

let root: Root;
let host: HTMLDivElement;
type Done = (reason: "completed" | "skipped", options?: { tour: boolean }) => void;
let onDone: ReturnType<typeof vi.fn<Done>>;
const seen: string[] = [];

function mount(options: { hosted?: boolean } = {}) {
  store.api.mockImplementation(async (path: string) => (path === "/api/instances" ? { instances: [readyProvider] } : { onboarding: EMPTY_ONBOARDING }));
  const state = { ...initialState, instances: [readyProvider], config: { onboarding: EMPTY_ONBOARDING } };
  const value = { state, dispatch: store.dispatch } as never;
  act(() => root.render(createElement(BotEditorStore, { value, children: createElement(WelcomeFlow, { bot: pepper, onDone, embedded: true, ...options }) })));
  record();
}
const card = () => host.querySelector<HTMLElement>("[data-welcome-beat]")!;
function record() {
  const beat = card()?.dataset.welcomeBeat;
  if (beat && seen.at(-1) !== beat) seen.push(beat);
}
function click(text: string) {
  const target = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text);
  if (!target) throw new Error(`no button "${text}" on ${card().dataset.welcomeBeat}`);
  expect(target.disabled).toBe(false);
  act(() => target.click());
  record();
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  store.dispatch.mockReset();
  onDone = vi.fn<Done>();
  seen.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  delete (document as { startViewTransition?: unknown }).startViewTransition;
});

describe("the welcome flow (UI-53)", () => {
  it("is three screens to the first message without the tour", async () => {
    mount();
    expect(card().textContent).toContain("Step 1 of 3");
    click("Continue");
    expect(card().textContent).toContain("Step 2 of 3");
    expect(card().querySelector("h1")?.textContent).toBe("You are ready");
    click("Continue");
    expect(card().textContent).toContain("Step 3 of 3");
    click("Start chatting with Pepper");
    await settle();
    expect(seen).toEqual(["hello", "providers", "bot"]);
    expect(onDone).toHaveBeenCalledWith("completed", { tour: false });
  });

  it("asks for the tour on the last screen", async () => {
    mount();
    click("Continue");
    click("Continue");
    click("Show me around first");
    await settle();
    expect(onDone).toHaveBeenCalledWith("completed", { tour: true });
  });

  it("gives a hosted workspace two screens", async () => {
    mount({ hosted: true });
    click("Continue");
    click("Start chatting with Pepper");
    await settle();
    expect(seen).toEqual(["hello", "bot"]);
  });

  it("swallows no click between screens, even while the browser is mid-transition", () => {
    const startViewTransition = vi.fn(() => ({ finished: new Promise(() => {}), ready: new Promise(() => {}), updateCallbackDone: new Promise(() => {}), skipTransition() {} }));
    (document as { startViewTransition?: unknown }).startViewTransition = startViewTransition;
    mount();
    click("Continue");
    // the very next click lands on the screen it was meant for
    expect(card().dataset.welcomeBeat).toBe("providers");
    click("Continue");
    expect(card().dataset.welcomeBeat).toBe("bot");
    click("Back");
    expect(card().dataset.welcomeBeat).toBe("providers");
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it("lets Skip setup and Escape end the flow from any screen", async () => {
    mount();
    click("Continue");
    // The title row's animation makes a layer of its own, which took the
    // clicks in the middle of the button.
    const skip = [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip setup");
    expect(skip?.className).toContain("z-10");
    click("Skip setup");
    await settle();
    expect(onDone).toHaveBeenCalledWith("skipped", { tour: false });

    act(() => root.unmount());
    root = createRoot(host);
    onDone = vi.fn<Done>();
    mount();
    act(() => card().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(onDone).toHaveBeenCalledWith("skipped", { tour: false });
  });

  it("no longer asks for the microphone or an email", () => {
    mount();
    for (let screen = 0; screen < 3; screen++) {
      expect(host.querySelector('input[type="email"]')).toBeNull();
      expect(card().textContent).not.toMatch(/microphone/i);
      if (screen < 2) click("Continue");
    }
    expect(seen).toEqual(["hello", "providers", "bot"]);
  });
});
