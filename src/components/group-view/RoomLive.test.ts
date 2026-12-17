// @vitest-environment happy-dom
// A room's live state (UI-31): the open task's tab says Working, Needs you
// or Done, and each thread in the list carries its own status, the same one
// its sidebar row shows; the Right now strip says, one line per member at
// work, what it is doing, from the ring its sidebar row wears and its live
// presence, and follows the frames.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppStore, StateSourceContext, StoreActionsContext, useAppSelector, type AppStore, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action, type AppState, type Bot, type Group } from "@/state/store";
import type { Presence } from "../../../shared/api/presence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));

const { GroupTaskPicker } = await import("../TaskPicker");
const { RightNowStrip } = await import("./RightNowStrip");
const { roomThreadStatuses } = await import("../sidebar/GroupRows");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `t-${id}`, name, title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fixture", model: "fixture-model" },
  messages: [], tasks: [{ threadId: `t-${id}`, title: `${name} chat`, createdAt: 1 }], ...extra,
});
const thread = (threadId: string, title: string, extra: object = {}) => ({ threadId, title, createdAt: 1, kind: "task" as const, status: "open" as const, hasCard: true, cardVersion: 1, ...extra });
const room = (extra: Partial<Group> = {}): Group => ({
  id: "room-1", name: "Launch", threadId: "thread-site", memberIds: ["scout", "quill", "hazel"], defaultResponder: { kind: "everyone" },
  bulletin: "", createdAt: 1, unread: false, messages: [],
  tasks: [
    thread("thread-site", "Fix the site", { working: true, busyBotId: "scout" }),
    thread("thread-copy", "Write headlines", { working: true, busyBotId: "quill" }),
    thread("thread-tests", "Fix failing test", { working: false, busyBotId: null }),
    thread("thread-old", "Old launch", { status: "closed" }),
  ],
  ...extra,
}) as Group;
const team = (): Bot[] => [
  bot("scout", "Scout", { busy: true, activity: "working" }),
  bot("quill", "Quill", { busy: true, activity: "waiting-on-you" }),
  bot("hazel", "Hazel"),
];
const presence = (botId: string, extra: Partial<Presence>): Presence => ({ botId, state: "idle", since: 1, where: null, last: null, ...extra });

let host: HTMLDivElement;
let root: Root;
let store: AppStore;
let sent: Action[];

function Room() {
  const group = useAppSelector((state) => state.groups[0]!);
  const members = useAppSelector((state) => state.bots);
  return createElement("div", null, createElement(GroupTaskPicker, { group }), createElement(RightNowStrip, { members }));
}

async function render(extra: Partial<AppState> = {}) {
  store = createAppStore(reducer, { ...initialState, bots: team(), groups: [room()], ...extra });
  const actions: StoreActions = {
    dispatch: (action) => { sent.push(action); },
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  await act(async () => root.render(
    createElement(StoreActionsContext.Provider, { value: actions },
      createElement(StateSourceContext.Provider, { value: store }, createElement(Room)))));
}
const frame = (action: Action) => act(async () => store.dispatch(action));
const openStatus = () => host.querySelector<HTMLElement>("[data-open-task-status]");
const strip = () => [...host.querySelectorAll<HTMLElement>("[data-right-now-line]")].map((line) => `${line.dataset.rightNowLine}=${line.textContent}`);

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", (path: string) => Promise.reject(new Error(`no network in this test: ${path}`)));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the room's task tabs (UI-31)", () => {
  it("say the open task's live status and each thread's, as the sidebar does", async () => {
    await render();
    expect(openStatus()?.dataset.openTaskStatus).toBe("working");
    expect(openStatus()?.textContent).toBe("Working");
    await act(async () => host.querySelector<HTMLElement>('[data-roomhead-control="threads"]')!.click());
    const dots = Object.fromEntries([...host.querySelectorAll<HTMLElement>("[data-task-status]")].map((dot) => [dot.nextElementSibling!.textContent, dot.dataset.taskStatus]));
    expect(dots).toEqual({ "Fix the site": "working", "Write headlines": "needs_you" });
    // the sidebar row of the same room reads the same statuses
    const sidebar = roomThreadStatuses(store.getState().groups[0]!, store.getState().bots);
    expect(sidebar.filter((task) => task.busy || task.activity).map((task) => [task.title, task.activity ?? "busy"]))
      .toEqual([["Fix the site", "busy"], ["Write headlines", "waiting-on-you"]]);

    // the open thread's turn ends; then the owner opens the closed one
    await frame({ type: "groupPatched", group: { id: "room-1", tasks: room().tasks!.map((task) => task.threadId === "thread-site" ? { ...task, working: false, busyBotId: null } : task) } });
    expect(openStatus()).toBeNull();
    await frame({ type: "groupPatched", group: { id: "room-1", threadId: "thread-copy" } });
    expect(openStatus()?.textContent).toBe("Needs you");
    await frame({ type: "groupPatched", group: { id: "room-1", threadId: "thread-old" } });
    expect(openStatus()?.textContent).toBe("Done");
    expect(host.querySelector('[data-roomhead-control="threads"]')!.textContent).toContain("Old launch");
  });
});

describe("the Right now strip (UI-31)", () => {
  it("has one line per member at work, from its presence, and follows the frames", async () => {
    await render({
      presence: {
        scout: presence("scout", { state: "working", where: { threadId: "thread-site", roomId: "room-1" }, line: { kind: "tool", tool: "read", subject: "pricing/a.html, pricing/b.html, pricing/c.html" } }),
        quill: presence("quill", { state: "needs_you", where: { threadId: "thread-copy", roomId: "room-1" }, line: { kind: "ask", text: "Which headline?" } }),
      },
    });
    expect(strip()).toEqual(["scout=Scout: Reading a.html, b.html, c.html", "quill=Quill: Asks you: Which headline?"]);
    // the ring each line wears is the sidebar's
    expect([...host.querySelectorAll<HTMLElement>("[data-right-now-line] [data-testid='presence-ring']")].map((ring) => ring.dataset.ring)).toEqual(["working", "needs_you"]);

    // Hazel starts on the failing test; the frame names no step yet
    await frame({ type: "botPatched", bot: { ...team()[2], busy: true, activity: "working" } });
    await frame({ type: "presenceChanged", presence: presence("hazel", { state: "working", where: { threadId: "thread-tests", roomId: "room-1" } }) });
    expect(strip()).toContain("hazel=Hazel in Fix failing test");
    // Scout finishes: its line goes
    await frame({ type: "botPatched", bot: { ...team()[0], busy: false, activity: "idle" } });
    expect(strip().some((line) => line.startsWith("scout="))).toBe(false);

    // a line opens where the member works
    await act(async () => host.querySelector<HTMLElement>('[data-right-now-line="hazel"]')!.click());
    expect(sent).toContainEqual({ type: "revealThread", threadId: "thread-tests" });
  });

  it("shows nothing while every member is idle", async () => {
    await render({ bots: [bot("scout", "Scout"), bot("hazel", "Hazel")] });
    expect(host.querySelector("[data-right-now]")).toBeNull();
  });
});
