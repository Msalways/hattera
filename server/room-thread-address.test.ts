import { describe, expect, it } from "vitest";

import { roomOwnsThread, roomThreadIds, shownThreadForDisplay, shownThreadForLegacyClient } from "./room-thread-address.ts";

const task = (threadId: string) => ({ threadId, title: threadId, createdAt: 1, updatedAt: 1 });
const room = { threadId: "b", tasks: [task("b"), task("a")] };
const channel = { threadId: "dm", dm: true };

describe("room thread addressing", () => {
  it("a team room owns each task's thread and nothing else", () => {
    expect(roomOwnsThread(room, "a")).toBe(true);
    expect(roomOwnsThread(room, "b")).toBe(true);
    expect(roomOwnsThread(room, "elsewhere")).toBe(false);
  });

  it("a bot-to-bot channel owns its one thread", () => {
    expect(roomOwnsThread(channel, "dm")).toBe(true);
    expect(roomOwnsThread(channel, "b")).toBe(false);
    expect(roomThreadIds(channel)).toEqual(["dm"]);
  });

  it("lists every thread once, the shown one first", () => {
    expect(roomThreadIds(room)).toEqual(["b", "a"]);
    expect(roomThreadIds({ threadId: "b", tasks: [task("a"), task("b")] })).toEqual(["b", "a"]);
  });

  it("the shown thread is only ever named for display or a legacy client", () => {
    expect(shownThreadForDisplay(room)).toBe("b");
    expect(shownThreadForLegacyClient(room)).toBe("b");
  });
});
