// @vitest-environment happy-dom
// UI-01 acceptance: every view is a URL. A pasted URL opens its view, a
// reload keeps the view and the thread, Back returns to the previous view, a
// notification click and a chat link open their thread by URL. The real
// store, its live stream, the real router hook and the real display
// preference, against a fake server that answers as the real one does.
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import type { Action, AppState, WireBot, Group } from "@/state/store";

/** GET /api/bots as every server answers it (shared/api/bots.ts BotsSnapshot):
 * each bot with its page and tasks, and every section the snapshot carries. */
const snapshotOf = (bots: object[], groups: object[] = []) => ({
  bots: bots.map((bot) => ({ tasks: [], messages: [], ...bot })),
  groups: groups.map((group) => ({ messages: [], ...group })),
  sections: [], computerControl: {}, botQueuedMessages: {},
});


class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}
class FixtureNotification {
  static permission = "granted";
  static shown: FixtureNotification[] = [];
  onclick: (() => void) | null = null;
  constructor(readonly title: string) { FixtureNotification.shown.push(this); }
}

const bot = (id: string, name: string, threads: string[]): WireBot => ({ avatarUrl: null, createdAt: 0,
  id, threadId: threads[0]!, name, title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" }, tasks: threads.map((threadId, index) => ({ threadId, title: threadId, createdAt: index + 1 })),
});
const room = (id: string, name: string, threads: string[], dm = false): Omit<Group, "messages"> => ({ working: false,
  id, threadId: threads[0]!, name, memberIds: ["scout", "ada"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, dm,
  ...(dm ? {} : { tasks: threads.map((threadId, index) => ({ threadId, title: threadId, createdAt: index + 1 })) }),
});

/** The server's records: where each bot and room is now. */
let bots: WireBot[];
let groups: Array<Omit<Group, "messages">>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 0));

let state: AppState;
let dispatch: (action: Action) => void;
const { StoreProvider, useStore } = await import("@/state/store");
const { useRouteSync } = await import("./use-route-sync");
const { useShowThreads, setShowThreads } = await import("@/lib/thread-preferences");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { navigate } = await import("@/lib/router/history");
const { openAppLink } = await import("@/lib/app-link");
const { useSettingsSpot } = await import("@/lib/settings-spot");
const { chatLinkRoute } = await import("@/components/ThreadRefs");

/** The project list of Settings: drawn once its data is in. */
let projectsIn: (() => void) | null = null;
function Projects() {
  const [drawn, setDrawn] = useState(false);
  projectsIn = () => setDrawn(true);
  useSettingsSpot(drawn);
  return drawn ? createElement("ul", null, ["p1", "p2"].map((id) => createElement("li", { key: id, id: `routing-project-${id}` }))) : null;
}

/** The shell's wiring: the store, and the router over it. */
function Shell() {
  ({ state, dispatch } = useStore());
  useRouteSync(state, dispatch, useShowThreads());
  return state.appSettingsOpen && state.appSettingsSection === "routing" ? createElement(Projects) : null;
}

let root: Root | null = null;
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened.at(-1)!;
const where = () => `${location.pathname}${location.search}`;
const shownThread = () => state.bots.find((candidate) => candidate.id === state.selectedId)?.threadId ??
  state.groups.find((candidate) => candidate.id === state.selectedId)?.threadId;

/** Open the app at a URL, as a fresh load, a paste or a reload does. */
async function load(url: string) {
  if (root) flushSync(() => root!.unmount());
  history.replaceState(null, "", url);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root!.render(createElement(StoreProvider, null, createElement(Shell))));
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
}

async function back() {
  history.back();
  await settle();
}

beforeAll(() => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("Notification", FixtureNotification);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/bots?")) return Promise.resolve(json(snapshotOf(bots, groups)));
    const botSwitch = path.match(/^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)/);
    if (botSwitch && init?.method === "POST") {
      const owner = bots.find((b) => b.id === botSwitch[1]);
      if (!owner?.tasks?.some((task) => task.threadId === botSwitch[2])) return later(json({ error: "no such task" }, 404));
      owner.threadId = botSwitch[2]!;
      return later(json({ bot: { ...structuredClone(owner), messages: [] } }));
    }
    const roomSwitch = path.match(/^\/api\/groups\/([\w-]+)\/tasks\/([\w-]+)/);
    if (roomSwitch && init?.method === "POST") {
      const owner = groups.find((g) => g.id === roomSwitch[1]);
      if (!owner?.tasks?.some((task) => task.threadId === roomSwitch[2])) return later(json({ error: "no such task" }, 404));
      owner.threadId = roomSwitch[2]!;
      return later(json({ group: { ...structuredClone(owner), messages: [] } }));
    }
    if (path === "/api/routines") return Promise.resolve(json({ routines: [], runs: [] }));
    if (path === "/api/webhooks") return Promise.resolve(json({ webhooks: [], attempts: [] }));
    if (path === "/api/instances") return Promise.resolve(json({ instances: [] }));
    return Promise.resolve(json({}));
  });
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  bots = [bot("scout", "Scout", ["scout-main", "scout-side"]), bot("ada", "Ada", ["ada-main", "ada-side"])];
  groups = [room("standup", "Standup", ["standup-1", "standup-2"]), room("pair", "Scout and Ada", ["pair-chat"], true)];
  localStorage.clear();
  FixtureNotification.shown.length = 0;
  flushSync(() => { setAdvancedMode(true); setShowThreads(true); });
});
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
});

describe("a pasted URL opens its view", () => {
  it("a bot's thread", async () => {
    await load("/bot/ada/thread/ada-side");
    expect(state.selectedId).toBe("ada");
    expect(shownThread()).toBe("ada-side");
    expect(where()).toBe("/bot/ada/thread/ada-side");
  });

  it("a bot, at the thread it is on, written out in full", async () => {
    await load("/bot/ada");
    expect(state.selectedId).toBe("ada");
    expect(where()).toBe("/bot/ada/thread/ada-main");
  });

  it("a room's thread", async () => {
    await load("/room/standup/thread/standup-2");
    expect(state.selectedId).toBe("standup");
    expect(shownThread()).toBe("standup-2");
    expect(state.groups.find((g) => g.id === "standup")!.switchingTo).toBeUndefined();
    expect(where()).toBe("/room/standup/thread/standup-2");
  });

  it("a bot-to-bot channel as a room", async () => {
    await load("/room/pair");
    expect(state.selectedId).toBe("pair");
    expect(where()).toBe("/room/pair/thread/pair-chat");
  });

  it("the routines page and the team map", async () => {
    await load("/routines");
    expect(state.activeView).toBe("routines");
    expect(where()).toBe("/routines");
    await load("/team-map");
    expect(state.activeView).toBe("team-map");
    expect(where()).toBe("/team-map");
  });

  it("a Settings section over a view", async () => {
    await load("/bot/scout/thread/scout-side?settings=engines");
    expect(shownThread()).toBe("scout-side");
    expect(state.appSettingsOpen).toBe(true);
    expect(state.appSettingsSection).toBe("engines");
    expect(where()).toBe("/bot/scout/thread/scout-side?settings=engines");
  });

  it("/ as the conversation this device had open, written out", async () => {
    localStorage.setItem("openmausbot.lastConversation.v1", "ada");
    await load("/");
    expect(state.selectedId).toBe("ada");
    expect(where()).toBe("/bot/ada/thread/ada-main");
  });

  it("a thread that is gone as its bot, says so, and corrects the URL in place", async () => {
    await load("/bot/ada/thread/deleted");
    expect(state.selectedId).toBe("ada");
    expect(state.notice).toEqual({ kind: "thread-gone", botName: "Ada" });
    expect(where()).toBe("/bot/ada/thread/ada-main");
  });

  it("keeps a one-shot desktop request for its own reader", async () => {
    await load("/team-map?desktop-settings=phone");
    expect(where()).toBe("/team-map?desktop-settings=phone");
  });
});

describe("reload", () => {
  it("keeps the view and the thread, even after another device moved the bot", async () => {
    await load("/bot/scout/thread/scout-side");
    expect(shownThread()).toBe("scout-side");
    bots.find((b) => b.id === "scout")!.threadId = "scout-main";
    await load(where());
    expect(state.selectedId).toBe("scout");
    expect(shownThread()).toBe("scout-side");
    expect(where()).toBe("/bot/scout/thread/scout-side");
  });

  it("keeps a room thread and an open Settings section", async () => {
    await load("/room/standup/thread/standup-2?settings=appearance");
    await load(where());
    expect(shownThread()).toBe("standup-2");
    expect(state.appSettingsSection).toBe("appearance");
    expect(where()).toBe("/room/standup/thread/standup-2?settings=appearance");
  });
});

describe("moving around", () => {
  it("records each move and Back returns to the previous view", async () => {
    await load("/bot/scout/thread/scout-main");
    flushSync(() => dispatch({ type: "select", id: "ada" }));
    await settle();
    expect(where()).toBe("/bot/ada/thread/ada-main");
    flushSync(() => dispatch({ type: "switchTask", botId: "ada", threadId: "ada-side" }));
    await settle();
    expect(where()).toBe("/bot/ada/thread/ada-side");
    flushSync(() => dispatch({ type: "showTeamMap" }));
    await settle();
    expect(where()).toBe("/team-map");

    await back();
    expect(state.activeView).toBe("chat");
    expect(state.selectedId).toBe("ada");
    expect(shownThread()).toBe("ada-side");
    await back();
    expect(shownThread()).toBe("ada-main");
    expect(where()).toBe("/bot/ada/thread/ada-main");
    await back();
    expect(state.selectedId).toBe("scout");
    expect(where()).toBe("/bot/scout/thread/scout-main");
  });

  it("Back closes Settings; a section change inside it is not a step of its own", async () => {
    await load("/team-map");
    flushSync(() => dispatch({ type: "toggleAppSettings", open: true, section: "general" }));
    await settle();
    expect(where()).toBe("/team-map?settings=general");
    flushSync(() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }));
    await settle();
    expect(where()).toBe("/team-map?settings=engines");
    await back();
    expect(state.appSettingsOpen).toBe(false);
    expect(state.activeView).toBe("team-map");
    expect(where()).toBe("/team-map");
  });

  it("follows the thread the window moves to when another device deletes the one on screen, without a step of its own", async () => {
    await load("/bot/ada/thread/ada-main");
    flushSync(() => dispatch({ type: "select", id: "scout" }));
    await settle();
    const before = history.length;
    const scout = structuredClone(bots[0]!);
    const moved = { ...scout, threadId: "scout-side", tasks: scout.tasks!.filter((task) => task.threadId !== "scout-main") };
    stream().send({ kind: "bot", bot: moved });
    await settle();
    expect(where()).toBe("/bot/scout/thread/scout-side");
    expect(history.length).toBe(before);
  });

  it("records a new thread made here as a step of its own", async () => {
    await load("/room/standup/thread/standup-1");
    const before = history.length;
    // The server answers a new room thread with the room on it (newGroupTask).
    const made = { ...structuredClone(groups[0]!), threadId: "standup-3", tasks: [...groups[0]!.tasks!, { threadId: "standup-3", title: "standup-3", createdAt: 3 }] };
    flushSync(() => dispatch({ type: "groupPatched", group: { ...made, messages: [] } }));
    await settle();
    expect(where()).toBe("/room/standup/thread/standup-3");
    expect(history.length).toBe(before + 1);
    await back();
    expect(shownThread()).toBe("standup-1");
  });
});

describe("opened from outside the view", () => {
  it("a notification click opens its thread by URL, and Back returns", async () => {
    await load("/bot/ada/thread/ada-main");
    // a question: news such as "finished" raises no banner by default (UI-22)
    stream().send({ kind: "notify", notification: { kind: "question", botId: "scout", botName: "Scout", threadId: "scout-side", title: "Scout asks", body: "Which one?" } } satisfies ServerFrame, "run:1");
    await settle();
    FixtureNotification.shown[0]!.onclick!();
    await settle();
    expect(state.selectedId).toBe("scout");
    expect(shownThread()).toBe("scout-side");
    expect(where()).toBe("/bot/scout/thread/scout-side");
    await back();
    expect(state.selectedId).toBe("ada");
    expect(where()).toBe("/bot/ada/thread/ada-main");
  });

  it("a room's notification opens the room's thread by URL", async () => {
    await load("/team-map");
    stream().send({ kind: "notify", notification: { kind: "question", botId: "scout", botName: "Scout", threadId: "standup-2", title: "Scout asks", body: "?" } } satisfies ServerFrame, "run:1");
    await settle();
    FixtureNotification.shown[0]!.onclick!();
    await settle();
    expect(state.selectedId).toBe("standup");
    expect(shownThread()).toBe("standup-2");
    expect(where()).toBe("/room/standup/thread/standup-2");
  });

  it("a chat link opens through the router, over open Settings", async () => {
    await load("/bot/ada/thread/ada-main?settings=general");
    flushSync(() => navigate(chatLinkRoute("openmausbot://thread/scout-side?bot=scout", state)!));
    await settle();
    expect(state.appSettingsOpen).toBe(false);
    expect(shownThread()).toBe("scout-side");
    expect(where()).toBe("/bot/scout/thread/scout-side");
  });
});

describe("a spot in Settings", () => {
  const LINK = "/?settings=routing#routing-project-p2";
  const marked = () => [...document.querySelectorAll("[data-settings-spot]")].map((element) => element.id);
  const drawProjects = async () => {
    projectsIn!();
    await settle();
  };

  it("named by the address is brought into view once the projects are in, on a reload too", async () => {
    for (let visit = 0; visit < 2; visit += 1) {
      await load(visit === 0 ? LINK : `${location.pathname}${location.search}${location.hash}`);
      expect(state.appSettingsSection).toBe("routing");
      expect(marked()).toEqual([]);
      await drawProjects();
      expect(marked()).toEqual(["routing-project-p2"]);
      expect(location.hash).toBe("#routing-project-p2");
    }
  });

  it("clicked in the app takes the same way, and the address forgets an older one", async () => {
    await load(LINK);
    await drawProjects();
    openAppLink("/?settings=routing#routing-project-p1");
    await settle();
    expect(marked()).toContain("routing-project-p1");
    expect(location.hash).toBe("");
  });

  it("leaves the address with its section", async () => {
    await load(LINK);
    dispatch({ type: "toggleAppSettings", open: true, section: "usage" });
    await settle();
    expect(`${location.search}${location.hash}`).toBe("?settings=usage");
  });
});
