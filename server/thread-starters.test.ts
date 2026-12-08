// Who opened each thread and each room (server-private). A4: a room's opener
// is kept by the room's id, never read through whichever of its threads is
// shown; rooms opened before that take the person of the thread they opened
// with, once.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ThreadStarters } from "./thread-starters.ts";

const key = (name: string) => `p_${name.padEnd(22, "x")}`;
const fileIn = () => join(mkdtempSync(join(tmpdir(), "omb-thread-starters-")), "thread-starters.json");
const saved = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

describe("room openers", () => {
  it("keeps a room's opener by its id, once, across a restart, whatever its threads", () => {
    const file = fileIn();
    const starters = new ThreadStarters(file);
    starters.adoptRoomOpeners([]);
    starters.setRoomOpener("room-1", key("guest"));
    starters.setRoomOpener("room-1", key("other"));
    starters.set("thread-later", key("other"));
    expect(starters.roomOpener("room-1")).toBe(key("guest"));
    const again = new ThreadStarters(file);
    expect(again.roomOpener("room-1")).toBe(key("guest"));
    expect(again.get("thread-later")).toBe(key("other"));
    expect(again.roomOpener("room-2")).toBeUndefined();
  });

  it("adopts each room's opener once from the thread it opened with, for a file kept before rooms were", () => {
    const file = fileIn();
    writeFileSync(file, JSON.stringify({ "thread-first": key("guest"), "thread-later": key("other") }));
    const starters = new ThreadStarters(file);
    starters.adoptRoomOpeners([{ id: "room-1", openedWith: "thread-first" }, { id: "room-2", openedWith: "thread-unknown" }, { id: "room-3", openedWith: undefined }]);
    expect(starters.roomOpener("room-1")).toBe(key("guest"));
    expect(starters.roomOpener("room-2")).toBeUndefined();
    expect(saved(file)).toEqual({ "thread-first": key("guest"), "thread-later": key("other"), rooms: { "room-1": key("guest") } });

    // A later boot keeps what was adopted, and adopts nothing more.
    const later = new ThreadStarters(file);
    later.adoptRoomOpeners([{ id: "room-2", openedWith: "thread-later" }]);
    expect(later.roomOpener("room-2")).toBeUndefined();
    expect(later.roomOpener("room-1")).toBe(key("guest"));
  });

  it("marks a fresh file as keeping rooms, so nothing is adopted on a later boot", () => {
    const file = fileIn();
    new ThreadStarters(file).adoptRoomOpeners([]);
    expect(saved(file)).toEqual({ rooms: {} });
    const later = new ThreadStarters(file);
    later.set("thread-later", key("other"));
    later.adoptRoomOpeners([{ id: "room-1", openedWith: "thread-later" }]);
    expect(later.roomOpener("room-1")).toBeUndefined();
  });

  it("moves room openers with their threads when people are reassigned", () => {
    const file = fileIn();
    const starters = new ThreadStarters(file);
    starters.adoptRoomOpeners([]);
    starters.set("thread-1", key("guest"));
    starters.setRoomOpener("room-1", key("guest"));
    expect(starters.reassign((person) => person === key("guest"), key("nobody"))).toEqual(["thread-1"]);
    expect(starters.roomOpener("room-1")).toBe(key("nobody"));
    expect(new ThreadStarters(file).roomOpener("room-1")).toBe(key("nobody"));
  });
});
