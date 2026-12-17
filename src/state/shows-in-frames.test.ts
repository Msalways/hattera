// SV-10 / UI-21: a bot or room frame is complete, so a tag it no longer
// carries (the record is back in both modes) leaves this window's copy too.
import { describe, expect, it } from "vitest";
import { initialState, reducer, type Bot, type Group } from "./store";

const bot = { avatarUrl: null, createdAt: 0, id: "pepper", threadId: "t-pepper", name: "Pepper", title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fixture", model: "m" }, messages: [], showsIn: "code" } as Bot;
const room = { id: "home", threadId: "t-home", name: "Home", memberIds: [], defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 0, working: false, messages: [], showsIn: "personal" } as Group;

describe("tag frames", () => {
  it("a bot frame without the tag clears it, and one with a tag sets it", () => {
    let state = { ...initialState, bots: [bot] };
    const { showsIn: _gone, messages: _messages, ...untagged } = bot;
    state = reducer(state, { type: "botPatched", bot: untagged });
    expect(state.bots[0]!.showsIn).toBeUndefined();
    state = reducer(state, { type: "botPatched", bot: { ...untagged, showsIn: "personal" } });
    expect(state.bots[0]!.showsIn).toBe("personal");
  });

  it("a complete room frame without the tag clears it; a partial one leaves it", () => {
    let state = { ...initialState, groups: [room] };
    state = reducer(state, { type: "groupPatched", group: { id: "home", unread: true } });
    expect(state.groups[0]!.showsIn).toBe("personal");
    const { showsIn: _gone, ...untagged } = room;
    state = reducer(state, { type: "groupPatched", group: untagged });
    expect(state.groups[0]!.showsIn).toBeUndefined();
  });
});
