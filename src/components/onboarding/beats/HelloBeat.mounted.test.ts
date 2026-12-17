// @vitest-environment happy-dom
// UI-53, screen 1: the welcome. One optional field, the name bots call the
// person by; no email. Continue and Enter move on, saving the name when
// there is one; a failed save never holds the person on this screen.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), api: store.api }));
vi.mock("@/components/Avatar", () => ({ MausAvatar: () => null }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { HelloBeat } = await import("./HelloBeat");

let root: Root;
let host: HTMLDivElement;
let onNext: ReturnType<typeof vi.fn<() => void>>;

function mount(hosted = false) {
  const value = { state: initialState, dispatch: store.dispatch } as never;
  act(() => root.render(createElement(BotEditorStore, { value, children: createElement(HelloBeat, { onNext, onSkip: vi.fn(), hosted }) })));
}
const button = (text: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text);
const field = () => host.querySelector<HTMLInputElement>("#welcome-your-name")!;
function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  store.dispatch.mockReset();
  onNext = vi.fn<() => void>();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the welcome screen", () => {
  it("says what bots do and asks only for an optional name", () => {
    mount();
    expect(host.querySelector("h1")?.textContent).toBe("Welcome to Hattera");
    expect(host.textContent).toContain("Your bots do real work on this computer: files, the web and your apps.");
    expect(host.querySelector("label")?.textContent).toBe("What should your bots call you?");
    expect(field().placeholder).toBe("Your name (optional)");
    expect(host.querySelectorAll("input")).toHaveLength(1);
    expect(host.querySelector('input[type="email"]')).toBeNull();
  });

  it("moves on at once with no name, saving nothing", () => {
    mount();
    act(() => button("Continue")!.click());
    expect(onNext).toHaveBeenCalledOnce();
    expect(store.api).not.toHaveBeenCalled();
  });

  it("saves the name, then moves on; Enter does the same", async () => {
    store.api.mockResolvedValue({ profile: { name: "Sam" } });
    mount();
    type("  Sam ");
    act(() => field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await settle();
    expect(store.api).toHaveBeenCalledWith("/api/config", expect.objectContaining({ method: "PUT", body: JSON.stringify({ profile: { name: "Sam" } }) }));
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("never holds the person here when the save fails", async () => {
    store.api.mockRejectedValue(new Error("offline"));
    mount();
    type("Sam");
    act(() => button("Continue")!.click());
    await settle();
    expect(onNext).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save your name");
    act(() => button("Continue without it")!.click());
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("asks a hosted workspace for nothing", () => {
    mount(true);
    expect(host.querySelector("input")).toBeNull();
    expect(host.textContent).toContain("shared Hattera");
    act(() => button("Continue")!.click());
    expect(onNext).toHaveBeenCalledOnce();
    expect(store.api).not.toHaveBeenCalled();
  });
});
