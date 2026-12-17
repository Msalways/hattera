// @vitest-environment happy-dom
// The first bot beat. F15: the fields show the bot as it is, even when the
// roster arrives after the beat opened (they used to stay empty, and "Start
// chatting" then changed nothing), and the button names the bot. With no
// bot at all the beat makes one and needs its name. F13: the guided tour is
// offered here, not started.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const store = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: store.api }));
vi.mock("@/components/Avatar", () => ({ MausAvatar: () => null }));
const { MeetYourBotBeat } = await import("./MeetYourBotBeat");

const pepper = { id: "pepper", name: "Pepper", color: "green", soul: "" } as unknown as Bot;
let root: Root;
let host: HTMLDivElement;
let onFinish: ReturnType<typeof vi.fn<(options: { tour: boolean }) => void>>;

function mount(bot: Bot | null) {
  act(() => root.render(createElement(MeetYourBotBeat, { bot, onFinish })));
}
const button = (text: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const nameField = () => host.querySelector<HTMLInputElement>("#welcome-bot-name")!;
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  store.api.mockResolvedValue({});
  onFinish = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the first bot beat", () => {
  it("shows the bot when the roster arrives after the beat opened, and names it on the button", () => {
    mount(null);
    expect(nameField().value).toBe("");
    mount(pepper);
    expect(nameField().value).toBe("Pepper");
    // UI-53: the artboard's title and line
    expect(host.querySelector("h1")?.textContent).toBe("Meet your first bot");
    expect(host.textContent).toContain("Give it a name. The color and the one instruction are optional");
    expect(button("Start chatting with Pepper")).toBeDefined();
  });

  it("keeps the bot's name when the field is cleared, and says so on the button", async () => {
    mount(pepper);
    type(nameField(), "");
    expect(button("Start chatting with Pepper")).toBeDefined();
    act(() => button("Start chatting with Pepper")!.click());
    await settle();
    expect(store.api).not.toHaveBeenCalled();
    expect(onFinish).toHaveBeenCalledWith({ tour: false });
  });

  it("renames the bot to what was typed", async () => {
    mount(pepper);
    type(nameField(), "Juniper");
    act(() => button("Start chatting with Juniper")!.click());
    await settle();
    expect(store.api).toHaveBeenCalledWith("/api/bots/pepper", { method: "PATCH", body: JSON.stringify({ name: "Juniper" }) });
    expect(onFinish).toHaveBeenCalledWith({ tour: false });
  });

  it("makes a bot when there is none, and waits for its name", async () => {
    mount(null);
    expect(button("Name your bot to start")!.disabled).toBe(true);
    expect(button("Show me around first")!.disabled).toBe(true);
    type(nameField(), "Juniper");
    act(() => button("Start chatting with Juniper")!.click());
    await settle();
    expect(store.api).toHaveBeenCalledWith("/api/bots", { method: "POST", body: JSON.stringify({ name: "Juniper", color: "green" }) });
    expect(onFinish).toHaveBeenCalledWith({ tour: false });
  });

  it("offers the tour: Show me around first finishes and asks for it", async () => {
    mount(pepper);
    act(() => button("Show me around first")!.click());
    await settle();
    expect(onFinish).toHaveBeenCalledWith({ tour: true });
  });
});
