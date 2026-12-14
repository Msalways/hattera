import { describe, expect, it } from "vitest";
import { initialState, reducer, type AppState, type Bot, type Group } from "@/state/store";
import { openRoute, routeForNotification, routeOfState } from "./app-routes";

const scout: Bot = { avatarUrl: null, createdAt: 0,
  id: "scout", threadId: "s1", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false,
  messages: [], modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: "s1", title: "1", createdAt: 1 }, { threadId: "s2", title: "2", createdAt: 2 }],
};
const standup: Group = { working: false,
  id: "standup", threadId: "r1", name: "Standup", memberIds: ["scout"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, messages: [], tasks: [{ threadId: "r1", title: "1", createdAt: 1 }, { threadId: "r2", title: "2", createdAt: 2 }],
};
const ready: AppState = { ...initialState, bots: [scout], groups: [standup], selectedId: "scout", hydrated: true };

describe("routeOfState", () => {
  it("has no route before the first snapshot", () => {
    expect(routeOfState({ ...ready, hydrated: undefined })).toBeNull();
  });

  it("is the shown bot's thread, the shown room's thread, or the page", () => {
    expect(routeOfState(ready)).toEqual({ view: { kind: "bot", botId: "scout", threadId: "s1" } });
    expect(routeOfState({ ...ready, selectedId: "standup" })).toEqual({ view: { kind: "room", roomId: "standup", threadId: "r1" } });
    expect(routeOfState({ ...ready, activeView: "routines" })).toEqual({ view: { kind: "routines" } });
    expect(routeOfState({ ...ready, selectedId: "" })).toEqual({ view: { kind: "home" } });
    expect(routeOfState({ ...ready, appSettingsOpen: true, appSettingsSection: "skills" }))
      .toEqual({ view: { kind: "bot", botId: "scout", threadId: "s1" }, settings: "skills" });
  });

  it("names the right panel's tab while it is open beside a bot", () => {
    const open = reducer(ready, { type: "togglePanel", open: true, tab: "library" });
    expect(routeOfState(open)).toEqual({ view: { kind: "bot", botId: "scout", threadId: "s1" }, panel: "library" });
    expect(routeOfState(reducer(open, { type: "togglePanel", open: false }))).toEqual({ view: { kind: "bot", botId: "scout", threadId: "s1" } });
    expect(routeOfState({ ...open, selectedId: "standup" })).toEqual({ view: { kind: "room", roomId: "standup", threadId: "r1" } });
  });

  it("opens the right panel from a route, and leaves it open for a route without one", () => {
    const dispatched: unknown[] = [];
    openRoute((action) => dispatched.push(action), ready, { view: { kind: "bot", botId: "scout", threadId: "s1" }, panel: "computer" }, false);
    expect(dispatched).toContainEqual({ type: "togglePanel", open: true, tab: "computer" });
    const shown = reducer(ready, { type: "togglePanel", open: true, tab: "details" });
    dispatched.length = 0;
    openRoute((action) => dispatched.push(action), shown, { view: { kind: "bot", botId: "scout", threadId: "s2" } }, false);
    expect(dispatched.some((action) => (action as { type: string }).type === "togglePanel")).toBe(false);
  });

  it("waits while a bot's switch is under way", () => {
    const switching = reducer(ready, { type: "switchTask", botId: "scout", threadId: "s2" });
    expect(routeOfState(switching)).toBeNull();
    expect(routeOfState(reducer(switching, { type: "switchTaskFailed", botId: "scout", threadId: "s2" })))
      .toEqual({ view: { kind: "bot", botId: "scout", threadId: "s1" } });
  });

  it("waits while a room's switch is under way, until the room arrives there or the switch fails", () => {
    const inRoom = { ...ready, selectedId: "standup" };
    const switching = reducer(inRoom, { type: "switchGroupTask", groupId: "standup", threadId: "r2" });
    expect(routeOfState(switching)).toBeNull();
    // News from the thread being left does not end the switch.
    expect(routeOfState(reducer(switching, { type: "groupPatched", group: { id: "standup", threadId: "r1" } }))).toBeNull();
    expect(routeOfState(reducer(switching, { type: "groupPatched", group: { id: "standup", unread: true } }))).toBeNull();
    expect(routeOfState(reducer(switching, { type: "groupPatched", group: { id: "standup", threadId: "r2" } })))
      .toEqual({ view: { kind: "room", roomId: "standup", threadId: "r2" } });
    expect(routeOfState(reducer(switching, { type: "switchGroupTaskFailed", groupId: "standup", threadId: "r2" })))
      .toEqual({ view: { kind: "room", roomId: "standup", threadId: "r1" } });
    // An older failure does not end a newer switch.
    const again = reducer(switching, { type: "switchGroupTask", groupId: "standup", threadId: "r1" });
    expect(routeOfState(reducer(again, { type: "switchGroupTaskFailed", groupId: "standup", threadId: "r2" }))).toBeNull();
  });
});

describe("routeForNotification", () => {
  it("is the room for a room's thread, though the asking bot is named", () => {
    expect(routeForNotification({ botId: "scout", threadId: "r2" }, ready)).toEqual({ view: { kind: "room", roomId: "standup", threadId: "r2" } });
  });

  it("is the thread's own bot, not the bot that ran there", () => {
    expect(routeForNotification({ botId: "runner", threadId: "s2" }, ready)).toEqual({ view: { kind: "bot", botId: "scout", threadId: "s2" } });
  });

  it("is the bot for a thread it no longer has", () => {
    expect(routeForNotification({ botId: "scout", threadId: "gone" }, ready)).toEqual({ view: { kind: "bot", botId: "scout" } });
  });
});
