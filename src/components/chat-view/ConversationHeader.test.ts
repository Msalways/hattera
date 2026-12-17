// @vitest-environment happy-dom
// SB1, SB5, F16: the header names the open conversation (the bot's thread)
// beside the bot, and renames it in place; More holds the conversation's own
// actions (Rename, New thread, Archive) and no longer Usage, which lives in
// Details; archiving the open thread opens the newest other one, or a new
// one. SB2: the shortcut sheet names ⌘N a new thread and ⌘⇧N a new bot.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fixedSource, StateSourceContext, StoreActionsContext, type StoreActions } from "@/state/app-store";
import { initialState, type Action, type Bot } from "@/state/store";
import { archiveOpenConversation, openConversationTitle, recentConversations } from "@/lib/conversations";
import { SHORTCUT_GROUPS } from "@/lib/keyboard-shortcuts";
import type { ChatViewController } from "./useChatViewController";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { renderChatViewHeader } = await import("./ChatViewHeader");

const NOW = 1_800_000_000_000;
const task = (threadId: string, title: string, updatedAt: number, extra: Record<string, unknown> = {}) =>
  ({ threadId, title, createdAt: updatedAt, updatedAt, ...extra });
const pepper = {
  id: "pepper", name: "Pepper", threadId: "t-open", title: "", description: "", color: "green", messages: [],
  modelSelection: { instanceId: "claude", model: "m" }, busy: false, unread: false, notifications: true, avatarUrl: null, createdAt: 0,
  tasks: [
    task("t-open", "Fix the cart total", NOW),
    task("t-old", "Plan the trip", NOW - 3_000),
    task("t-newer", "Draft the email", NOW - 1_000),
    task("t-archived", "Old idea", NOW - 500, { archivedAt: NOW - 400 }),
    task("t-routine", "Morning brief", NOW - 200, { routineRunId: "run-1" }),
  ],
} as unknown as Bot;

let host: HTMLDivElement;
let root: Root;
let sent: Action[];

function Header({ bot, rename }: { bot: Bot; rename: number }) {
  const controller = {
    bot, state: initialState, dispatch: (action: Action) => sent.push(action), showThreads: false, remoteClient: false,
    headerDragProps: {}, headerNoDragStyle: {}, controlsShiftStyle: {}, advanced: true, mascotMotion: null,
    findOpen: false, setFindOpen: () => {}, messages: [], headerAnimated: false,
    titleRename: rename, setTitleRename: (next: (count: number) => number) => { renameCount = next(renameCount); },
  } as unknown as ChatViewController;
  return renderChatViewHeader(controller);
}
let renameCount = 0;

const render = (bot: Bot = pepper, state = initialState) => act(async () => {
  const actions: StoreActions = { dispatch: (action) => { sent.push(action); }, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  root.render(createElement(StoreActionsContext.Provider, { value: actions },
    createElement(StateSourceContext.Provider, { value: fixedSource(state) }, createElement(Header, { bot, rename: renameCount }))));
});

beforeEach(() => {
  sent = [];
  renameCount = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const openMore = async () => {
  const trigger = host.querySelector<HTMLElement>('[data-testid="chat-more"]')!.closest("button")!;
  await act(async () => trigger.click());
};
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const menuItem = (label: string) => menuItems().find((item) => item.textContent?.includes(label))!;

describe("the phone's one row (UI-61)", () => {
  it("keeps menu room, the bot, its status and the needs-you count on one row", async () => {
    const waiting = { id: "card:t-open:a1", kind: "approval", botId: "pepper", where: { threadId: "t-open" }, link: "/bot/pepper/thread/t-open",
      createdAt: NOW, mode: "both", blocking: true, durable: false, read: "new", requestId: "a1" } as const;
    await render({ ...pepper, busy: true } as Bot, { ...initialState, needsYou: [waiting] });
    const row = host.querySelector("[data-chathead-row]")!;
    // the status says Needs you over Working, and hides from md up
    expect(row.querySelector("[data-phone-status]")?.getAttribute("data-phone-status")).toBe("needsYou");
    expect(row.querySelector("[data-phone-status]")!.className).toContain("md:hidden");
    expect(row.querySelector("[data-phone-needs-you]")?.getAttribute("aria-label")).toBe("Needs you: 1 waiting");
    // idle with nothing waiting: neither shows
    await render(pepper);
    expect(host.querySelector("[data-phone-status]")).toBeNull();
    expect(host.querySelector("[data-phone-needs-you]")).toBeNull();
  });
});

describe("the open conversation in the header", () => {
  it("names the thread beside the bot, with a pencil that renames it in place", async () => {
    await render();
    const title = host.querySelector("[data-chathead-conversation]")!;
    expect(title.textContent).toContain("Fix the cart total");
    await act(async () => title.querySelector<HTMLButtonElement>('button[aria-label="Rename Fix the cart total"]')!.click());
    const input = title.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "Fix the cart total, again");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(sent).toContainEqual({ type: "renameTask", botId: "pepper", threadId: "t-open", title: "Fix the cart total, again" });
  });

  it("an untitled thread reads New thread; a server without thread lists shows none", async () => {
    await render({ ...pepper, tasks: [task("t-open", "", NOW)] } as unknown as Bot);
    expect(host.querySelector("[data-chathead-conversation]")!.textContent).toContain("New thread");
    await render({ ...pepper, tasks: undefined } as unknown as Bot);
    expect(host.querySelector("[data-chathead-conversation]")).toBeNull();
  });
});

describe("More (F16)", () => {
  it("leads with Rename, New thread and Archive, and has no Usage row", async () => {
    await render();
    await openMore();
    const labels = menuItems().map((item) => item.textContent ?? "");
    expect(labels.slice(0, 3).map((label, index) => label.startsWith(["Rename this thread", "New thread", "Archive this thread"][index]!))).toEqual([true, true, true]);
    expect(labels.some((label) => label.includes("Usage"))).toBe(false);
  });

  it("New thread starts one with the bot; Rename opens the title editor", async () => {
    await render();
    await openMore();
    await act(async () => menuItem("New thread").click());
    expect(sent).toContainEqual({ type: "newTask", botId: "pepper" });
    await openMore();
    await act(async () => menuItem("Rename this thread").click());
    expect(renameCount).toBe(1);
    await render();
    expect(host.querySelector('[data-chathead-conversation] input[aria-label="Rename thread"]')).not.toBeNull();
  });

  it("Archive archives the open thread and opens the newest other one", async () => {
    await render();
    await openMore();
    vi.spyOn(Date, "now").mockReturnValue(NOW + 5);
    await act(async () => menuItem("Archive this thread").click());
    expect(sent.filter((action) => action.type === "switchTask" || action.type === "updateTask")).toEqual([
      { type: "switchTask", botId: "pepper", threadId: "t-newer" },
      { type: "updateTask", botId: "pepper", threadId: "t-open", patch: { archivedAt: NOW + 5 } },
    ]);
  });
});

describe("a bot's conversations", () => {
  it("recent ones are the others, newest first, never archived or a routine run's", () => {
    expect(recentConversations(pepper, 3).map((entry) => entry.threadId)).toEqual(["t-newer", "t-old"]);
    expect(recentConversations(pepper, 1).map((entry) => entry.threadId)).toEqual(["t-newer"]);
    expect(openConversationTitle(pepper)).toBe("Fix the cart total");
  });

  it("archiving the only thread opens a new one", () => {
    const actions: Action[] = [];
    archiveOpenConversation((action) => actions.push(action), { id: "solo", threadId: "t1", tasks: [task("t1", "Only", NOW)] } as unknown as Bot);
    expect(actions.map((action) => action.type)).toEqual(["newTask", "updateTask"]);
  });
});

describe("shortcuts (SB2)", () => {
  it("⌘N is a new thread with the open bot and ⌘⇧N a new bot", () => {
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    expect(items.find((item) => item.id === "new-conversation")?.macKeys).toEqual(["⌘", "N"]);
    expect(items.find((item) => item.id === "new-bot")?.macKeys).toEqual(["⌘", "⇧", "N"]);
  });
});
