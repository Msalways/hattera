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

const fixture = vi.hoisted(() => ({ advanced: false, request: vi.fn(), api: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), request: fixture.request, api: fixture.api }));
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
const { contextRoutes } = await import("../../../shared/api/context");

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

beforeEach(() => {
  fixture.advanced = false;
  fixture.request.mockReset();
  fixture.request.mockResolvedValue({ ok: true, threadId: "t1" });
  fixture.api.mockReset();
  fixture.api.mockResolvedValue({ rules: [], context: { providerInstanceId: "claude", cwd: null }, supported: true });
});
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

  it("links the usage line to the one Usage page (UI-55)", async () => {
    await render();
    await click("[data-details-usage-open]");
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "usage" });
  });

  it("has no Usage link on a remote client, which has no Usage page", async () => {
    const before = window.ogb;
    window.ogb = { ...before, remoteClient: { active: true } } as typeof window.ogb;
    try {
      const node = await render();
      expect(node.querySelector("[data-details-usage]")).not.toBeNull();
      expect(node.querySelector("[data-details-usage-open]")).toBeNull();
    } finally {
      window.ogb = before;
    }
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

  it("starts a fresh thread from a summary of this one, and opens it", async () => {
    fixture.request.mockResolvedValueOnce({ botId: "pepper", threadId: "t-fresh" });
    await render();
    await click("[data-details-fresh]");
    expect(fixture.request).toHaveBeenCalledWith(contextRoutes.fresh, { params: { threadId: "t1" }, body: {} });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "pepper", threadId: "t-fresh" });
  });

  it("says why a fresh thread could not start", async () => {
    fixture.request.mockRejectedValueOnce(new Error("A fresh thread can be started from a bot's own conversation, not a room yet."));
    const node = await render();
    await click("[data-details-fresh]");
    expect(node.querySelector("[role=alert]")!.textContent).toContain("not a room yet");
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask" }));
  });

  it("What is in it: each part's estimated size, and how far it is from what the engine measured", async () => {
    fixture.request.mockResolvedValueOnce({
      parts: [
        { part: "instructions", tokens: 2_000 }, { part: "memory", tokens: 400 }, { part: "files", tokens: 0 },
        { part: "transcript", tokens: 1_200 }, { part: "tools", tokens: 400 },
      ],
      estimatedTokens: 4_000, measured: { tokens: 4_400, window: 200_000 }, differsByPercent: 9, promptKnown: true,
    });
    const node = await render();
    await click("[data-details-parts]");
    expect(fixture.request).toHaveBeenCalledWith(contextRoutes.breakdown, { params: { threadId: "t1" } });
    const parts = [...node.querySelectorAll("[data-context-part]")].map((row) => row.textContent);
    expect(parts).toEqual(["Instructionsabout 2k", "Memoryabout 400", "Filesabout 0", "Messagesabout 1.2k", "Tool steps and resultsabout 400"]);
    expect(node.querySelector("[data-details-breakdown]")!.textContent).toContain("An estimate from what Hattera sent, 9% off the size the engine measured.");
    // Closed again, it hides; open again, it counts again.
    await click("[data-details-parts]");
    expect(node.querySelector("[data-details-breakdown]")).toBeNull();
  });

  it("What is in it says when the engine has not measured, and when the prompt is not known yet", async () => {
    fixture.request.mockResolvedValueOnce({
      parts: [{ part: "instructions", tokens: 0 }, { part: "memory", tokens: 0 }, { part: "files", tokens: 0 }, { part: "transcript", tokens: 30 }, { part: "tools", tokens: 0 }],
      estimatedTokens: 30, measured: null, differsByPercent: null, promptKnown: false,
    });
    const node = await render();
    await click("[data-details-parts]");
    const note = node.querySelector("[data-details-breakdown]")!.textContent!;
    expect(note).toContain("the engine has not measured this chat yet.");
    expect(note).toContain("Instructions and memory are counted after the next reply.");
  });

  it("lists the commands this bot runs without asking, with their folder", async () => {
    fixture.api.mockResolvedValue({ rules: [{ id: "rule-1", command: "pnpm test cart", cwd: "/work/shop", providerInstanceId: "claude" }],
      context: { providerInstanceId: "claude", cwd: "/work/shop" }, supported: true });
    const node = await render();
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/pepper/command-allowlist?threadId=t1", expect.anything());
    const rule = node.querySelector("[data-command-rule='rule-1']")!;
    expect(rule.textContent).toBe("pnpm test cartin /work/shop");
    expect(node.querySelector("[data-always-allowed]")!.textContent).toContain("Bash(pnpm test)");
  });

  it("reads the rules again once a card in this chat was answered with Always allow", async () => {
    await render();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    const remembered = { id: "card", role: "bot", kind: "options", at: 2, parentId: "m2",
      card: { title: "Approval needed", subtitle: "pnpm test cart", options: [], tool: "Bash", requestId: "r1", answered: "allow",
        commandAllowlist: { command: "pnpm test cart", cwd: "/work/shop", providerInstanceId: "claude" } } } as unknown as Message;
    const value = { state: { ...initialState }, dispatch } as unknown as ReturnType<typeof useStore>;
    const after = { ...bot, messages: [...bot.messages, remembered], activeLeafId: "card" } as Bot;
    await act(async () => { root.render(createElement(BotEditorStore, { value, children: createElement(DetailsTab, { bot: after }) })); });
    expect(fixture.api).toHaveBeenCalledTimes(2);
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

// UI-60: on a phone-sized screen (390x844) the sections are rows, each a
// page of its own; a tablet (834x1194) keeps the one column.
describe("Details on a phone", () => {
  const viewport = (width: number) => vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query)?.[1];
    const max = /max-width:\s*([\d.]+)px/.exec(query)?.[1];
    return { matches: (min === undefined || width >= Number(min)) && (max === undefined || width <= Number(max)), addEventListener: () => {}, removeEventListener: () => {} };
  });
  afterEach(() => vi.unstubAllGlobals());
  const rows = (node: HTMLElement) => [...node.querySelectorAll("[data-details-row]")].map((row) => row.getAttribute("data-details-row"));

  it("lists every section as a row with a short summary, and no section body", async () => {
    viewport(390);
    const node = await render();
    expect(rows(node)).toEqual(["model", "mode", "allowed", "context", "usage", "lineage", "routines", "notifications", "folder"]);
    expect(headings(node)).toEqual([]);
    expect(node.querySelector("[data-test-model]")).toBeNull();
    const summary = (id: string) => node.querySelector(`[data-details-row="${id}"]`)!.textContent;
    expect(summary("allowed")).toBe("Always allowed here1 allowed");
    expect(summary("notifications")).toBe("NotificationsOn");
    expect(summary("usage")).toContain(formatUsd(0.38));
  });

  it("opens a row as its own page, and Back returns to the row", async () => {
    viewport(390);
    const node = await render();
    await click('[data-details-row="context"]');
    expect(node.querySelector("[data-details-tab]")!.getAttribute("data-details-page")).toBe("context");
    expect(headings(node)).toEqual(["Context"]);
    expect(node.querySelector("[data-details-compact]")).not.toBeNull();
    expect(node.querySelector("[data-details-index]")).toBeNull();
    expect(document.activeElement).toBe(node.querySelector("[data-details-back]"));
    // A control on the page works as it does in the column.
    await click("[data-details-compact]");
    expect(fixture.request).toHaveBeenCalledWith(botRoutes.compact, { params: { botId: "pepper" }, body: { threadId: "t1" } });

    await click("[data-details-back]");
    expect(node.querySelector("[data-details-index]")).not.toBeNull();
    expect(document.activeElement).toBe(node.querySelector('[data-details-row="context"]'));
  });

  it("adds Advanced as a row in Advanced mode", async () => {
    viewport(390);
    fixture.advanced = true;
    const node = await render();
    expect(rows(node).at(-1)).toBe("advanced");
  });

  it("keeps the one column on a tablet", async () => {
    viewport(834);
    const node = await render();
    expect(node.querySelector("[data-details-index]")).toBeNull();
    expect(headings(node)).toEqual(["Model", "Permission mode", "Always allowed here", "Context", "Usage", "Who works here", "Routines", "Notifications", "Folder"]);
  });
});
