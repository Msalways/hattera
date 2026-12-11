// UI-06: a teammate's stream never carries an owner-only part of a v2 frame,
// and a member whose bots are restricted gets only what names visible things.
import { describe, expect, it } from "vitest";
import type { Presence } from "../../shared/api/presence.ts";
import { frameForMember, type FrameContext, type VisibleSet } from "../bot-visibility.ts";
import { clientPayload } from "./audience.ts";

const presence: Presence = {
  botId: "pepper", state: "done", since: 10, where: { threadId: "t-room", roomId: "room" },
  last: { ok: true, at: 9, text: "Fixed the cart total in total.ts" },
  line: { kind: "result", text: "Fixed the cart total in total.ts" }, model: "fixture-large",
};

describe("clientPayload", () => {
  it("strips the now-doing line, the model and the last result's words from presence", () => {
    const frame = { kind: "presence.changed", presence };
    const shared = clientPayload(frame)!;
    expect(shared).toEqual({ kind: "presence.changed", presence: { botId: "pepper", state: "done", since: 10, where: presence.where, last: { ok: true, at: 9 } } });
    expect(JSON.stringify(shared)).not.toContain("total.ts");
    expect(JSON.stringify(shared)).not.toContain("fixture-large");
    // the owner's copy is untouched
    expect(frame.presence.line).toEqual(presence.line);
  });

  it("withholds health frames and passes every other frame as the same object", () => {
    expect(clientPayload({ kind: "health.changed", component: "spine", status: "down" })).toBeNull();
    const tool = { kind: "tool.event", botId: "pepper", threadId: "t", event: { id: "x" } };
    expect(clientPayload(tool)).toBe(tool);
  });
});

describe("frameForMember with v2 frames", () => {
  const visible = {
    everything: false,
    bot: (id: string) => id === "pepper",
    thread: (id: string) => id === "t-pepper",
    group: () => false,
    sections: (names: string[]) => names,
  } as unknown as VisibleSet;
  const ctx: FrameContext = { visible, webhookBot: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
  const seen = () => ({ bots: new Set<string>(), groups: new Set<string>() });

  it("drops a room it may not see from a visible bot's presence, and a hidden bot's presence altogether", () => {
    const shared = clientPayload({ kind: "presence.changed", presence })!;
    expect(frameForMember(shared, ctx, seen())).toMatchObject({ presence: { botId: "pepper", where: null } });
    const own = { kind: "presence.changed", presence: { ...presence, where: { threadId: "t-pepper" } } };
    expect(frameForMember(own, ctx, seen())).toBe(own);
    expect(frameForMember({ kind: "presence.changed", presence: { ...presence, botId: "hr" } }, ctx, seen())).toBeUndefined();
  });

  it("sends thread frames only for threads it may see", () => {
    expect(frameForMember({ kind: "tool.event", botId: "pepper", threadId: "t-hr", event: {} }, ctx, seen())).toBeUndefined();
    const tool = { kind: "tool.event", botId: "pepper", threadId: "t-pepper", event: {} };
    expect(frameForMember(tool, ctx, seen())).toBe(tool);
    expect(frameForMember({ kind: "card.changed", threadId: "t-hr", messageId: "m", open: true }, ctx, seen())).toBeUndefined();
    expect(frameForMember({ kind: "run.changed", runId: "r", status: "running" }, ctx, seen())).toBeUndefined();
    expect(frameForMember({ kind: "health.changed", component: "spine", status: "ok" }, ctx, seen())).toBeUndefined();
  });
});
