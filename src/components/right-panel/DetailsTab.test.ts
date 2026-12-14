// @vitest-environment happy-dom
// UI-16: the Details tab. Model, mode, always allowed, context with its
// actions, one usage line in the figures Settings shows, who works here,
// routines, notifications, folder, and the request route under Advanced.
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type AppState, type Bot, type Message, type useStore } from "@/state/store";
import { botUsage, formatUsd } from "@/lib/usage";

const fixture = vi.hoisted(() => ({ advanced: false, request: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: fixture.request }));
vi.mock("../ModelPicker", () => ({ ModelPicker: () => createElement("span", { "data-test-model": "" }) }));
vi.mock("../ThreadModeControl", () => ({ ThreadModeControl: () => createElement("span", { "data-test-mode": "" }) }));
vi.mock("../usePlanUsageReport", () => ({
  usePlanUsageReport: () => ({ report: null, loading: false, error: "", now: 0, load: vi.fn(async () => {}) }),
}));
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { host: { homeDir: "/Users/me", packaged: true, platform: "darwin" } } }),
}));

const { DetailsTab, usageLine } = await import("./DetailsTab");
const { botRoutes } = await import("../../../shared/api/bots");

const usage = (costUsd: number, turns = 2) => ({ input: 1000, output: 200, costUsd, turns, context: { tokens: 400, window: 1000 } });
const said = (id: string, text: string, parentId?: string): Message => ({ id, role: "bot", kind: "text", text, at: 1, parentId } as Message);
const bot = {
  id: "pepper", threadId: "t1", name: "Pepper", notifications: true, busy: false, messages: [said("m1", "Hi"), said("m2", "Done", "m1")],
  activeLeafId: "m2", modelSelection: { instanceId: "claude", model: "m" }, alwaysAllow: ["Bash(pnpm test)"],
  tasks: [{ threadId: "t1", title: "Now", createdAt: 1, usage: usage(0.38) }, { threadId: "t0", title: "Before", createdAt: 0, usage: usage(0.82) }],
} as unknown as Bot;

let root: Root;
let container: HTMLDivElement;
let dispatch: ReturnType<typeof vi.fn>;
async function render(state: Partial<AppState> = {}, forBot: Bot = bot) {
  dispatch = vi.fn();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const value = { state: { ...initialState, ...state }, dispatch } as unknown as ReturnType<typeof useStore>;
  await act(async () => { root.render(createElement(BotEditorStore, { value, children: createElement(DetailsTab, { bot: forBot }) })); });
  return container;
}
const headings = (node: HTMLElement) => [...node.querySelectorAll("h3")].map((h) => h.textContent);
const click = async (selector: string) => { await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); }); };

beforeEach(() => { fixture.advanced = false; fixture.request.mockReset(); fixture.request.mockResolvedValue({ ok: true, threadId: "t1" }); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("Details tab", () => {
  it("lists the conversation's settings in one column, in the plan's order", async () => {
    const node = await render();
    expect(headings(node)).toEqual(["Model", "Permission mode", "Always allowed here", "Context", "Usage", "Who works here", "Routines", "Notifications", "Folder"]);
    expect(node.querySelector("[data-test-model]")).not.toBeNull();
    expect(node.querySelector("[data-test-mode]")).not.toBeNull();
    expect(node.querySelector("[data-always-allowed]")!.textContent).toContain("Bash(pnpm test)");
    expect(node.querySelector("[data-working-folder]")).not.toBeNull();
  });

  it("reads the open thread's own settings, not only the bot's defaults", async () => {
    const thread = { ...bot, tasks: [{ ...bot.tasks![0]!, alwaysAllow: ["WebFetch"] }, bot.tasks![1]!] } as Bot;
    const node = await render({}, thread);
    expect(node.querySelector("[data-always-allowed]")!.textContent).toBe("WebFetch");
  });

  it("adds the request route under Advanced, in Advanced mode only", async () => {
    fixture.advanced = true;
    const node = await render();
    expect(headings(node).at(-1)).toBe("Advanced");
    expect(node.querySelector("[data-chat-route]")).not.toBeNull();
  });

  it("says usage in one line, in the same figures as Settings > Usage", async () => {
    const node = await render();
    const line = node.querySelector("[data-details-usage]")!.textContent!;
    expect(line).toBe(`This chat about ${formatUsd(0.38)}. Pepper in total ${formatUsd(botUsage(bot).costUsd ?? 0)}.`);
    expect(line).toContain(formatUsd(1.2));
    expect(usageLine({ ...bot, tasks: [{ threadId: "t1", title: "", createdAt: 1 }] } as Bot)).toBe("No usage in this chat yet.");
  });

  it("compacts this thread through the compact route", async () => {
    await render();
    await click("[data-details-compact]");
    expect(fixture.request).toHaveBeenCalledWith(botRoutes.compact, { params: { botId: "pepper" }, body: { threadId: "t1" } });
  });

  it("waits to compact while a reply runs", async () => {
    const node = await render({}, { ...bot, busy: true } as Bot);
    expect(node.querySelector<HTMLButtonElement>("[data-details-compact]")!.disabled).toBe(true);
  });

  it("starts a fresh thread and says what is in this one", async () => {
    const node = await render();
    await click("[data-details-fresh]");
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "pepper" });
    await click("[data-details-parts]");
    expect(node.textContent).toContain("2 messages in this thread");
    expect(node.textContent).toContain("Pepper's instructions and memory");
  });

  it("names the helpers the bot started in this chat", async () => {
    const helper = { id: "h1", itemId: "h1", turnId: "x", status: "done", type: "helper", task: "check the tests", agent: "Hazel" };
    const node = await render({ toolEvents: { t1: [helper] } } as unknown as Partial<AppState>);
    expect(node.textContent).toContain("Pepper, with helpers: Hazel");
  });

  it("turns notifications off for this bot", async () => {
    const node = await render();
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="Notifications"]')!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "pepper", patch: { notifications: false } });
  });
});
