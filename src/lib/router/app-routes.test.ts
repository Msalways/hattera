import { describe, expect, it } from "vitest";
import { initialState, reducer, type AppState, type Bot, type Group } from "@/state/store";
import { routeForNotification, routeOfState } from "./app-routes";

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
