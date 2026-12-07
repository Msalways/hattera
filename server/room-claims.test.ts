// P1-22: a bot's room claims, one per thread, each holding one session.
import { describe, expect, it } from "vitest";

import { RoomClaims } from "./room-claims.ts";

describe("room claims (P1-22)", () => {
  it("holds one claim per thread, keyed by its session once dispatched, and says what a release left", () => {
    const claims = new RoomClaims();
    const released: string[] = [];
    claims.onRelease((botId) => released.push(botId));
    claims.claim("builder", "room-1");
    claims.claim("builder", "room-2");
    expect(claims.sessions("builder")).toEqual(["room:room-1", "room:room-2"]);
    claims.bindSession("builder", "room-1", "run-1");
    // A turn no longer claimed binds nothing.
    claims.bindSession("builder", "room-9", "run-9");
    expect(claims.sessions("builder")).toEqual(["run-1", "room:room-2"]);
    expect(claims.held("builder", "room-1")).toBe(true);
    expect(claims.threads("builder")).toEqual(["room-1", "room-2"]);
    expect(claims.release("builder", "room-1")).toBe("more");
    expect(claims.release("builder", "room-1")).toBe("none");
    expect(claims.held("builder", "room-1")).toBe(false);
    expect(claims.release("builder", "room-2")).toBe("last");
    expect(claims.sessions("builder")).toEqual([]);
    expect(claims.release("other", "room-1")).toBe("none");
    expect(released).toEqual(["builder", "builder"]);
  });
});
