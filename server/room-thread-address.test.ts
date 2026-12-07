import { describe, expect, it } from "vitest";

import { botRoomThread, ROOM_THREADS_LISTED, roomOwnsThread, roomThreadIds, roomThreadListing, shownThreadForDisplay, shownThreadForLegacyClient } from "./room-thread-address.ts";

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

describe("a bot names a room's thread", () => {
  const off = { taskThreads: false, listTool: "list_rooms" } as const;
  const on = { taskThreads: true, listTool: "list_rooms" } as const;

  it("with task threads off, a missing thread is the shown one", () => {
    expect(botRoomThread(room, undefined, off)).toEqual({ ok: true, threadId: "b" });
  });

  it("with task threads on, a missing thread is refused with where to find one", () => {
    expect(botRoomThread(room, undefined, on)).toEqual({ ok: false, status: 400, error: "name the thread: list_rooms shows each room's threads" });
    expect(botRoomThread(room, undefined, { taskThreads: true, listTool: "list_room_targets" }))
      .toMatchObject({ error: "name the thread: list_room_targets shows each room's threads" });
  });

  it("a named thread must be the room's, whatever the flag", () => {
    for (const options of [off, on]) {
      expect(botRoomThread(room, "a", options)).toEqual({ ok: true, threadId: "a" });
      expect(botRoomThread(room, "elsewhere", options)).toMatchObject({ ok: false, status: 404 });
      expect(botRoomThread(room, "../x", options)).toMatchObject({ ok: false, status: 404 });
    }
  });

  it("lists a room's threads newest first, with a kind only when one is known", () => {
    expect(roomThreadListing(room)).toEqual([{ id: "b", title: "b" }, { id: "a", title: "a" }]);
    expect(roomThreadListing(room, (id) => (id === "a" ? "task" : undefined))).toEqual([{ id: "b", title: "b" }, { id: "a", title: "a", kind: "task" }]);
    expect(roomThreadListing(channel)).toEqual([]);
    const many = { threadId: "t0", tasks: Array.from({ length: ROOM_THREADS_LISTED + 5 }, (_, index) => task(`t${index}`)) };
    expect(roomThreadListing(many)).toHaveLength(ROOM_THREADS_LISTED);
  });
});
