// SV-03 acceptance: three bots read working, needs you and idle; a bot in a
// room shows the room; a burst of 50 tool events sends a bounded number of
// frames; a teammate never sees an owner-only line.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Presence } from "../../shared/api/presence.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { V2Frame } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { presenceFor } from "../routes/presence.ts";
import type { StoreChange } from "../store.ts";
import { createLiveFrames } from "./index.ts";
import { PRESENCE_INTERVAL_MS, type PresenceBot } from "./presence.ts";

const ev = (threadId: string, extra: Record<string, unknown>) =>
  ({ eventId: "e", provider: "fake", threadId, createdAt: "", turnId: "turn", ...extra }) as RuntimeEvent;

function fixture() {
  const bots: PresenceBot[] = [
    { id: "pepper", busy: false, unread: false },
    { id: "scout", busy: false, unread: false },
    { id: "hazel", busy: false, unread: false },
  ];
  const threads: Record<string, string> = { "t-pepper": "pepper", "t-scout": "scout", "t-hazel": "hazel" };
  const listeners: Array<(change: StoreChange) => void> = [];
  const frames: V2Frame[] = [];
  const live = createLiveFrames({
    broadcast: (frame) => frames.push(frame),
    // the room thread's speaker is Scout
    botFor: (threadId) => threads[threadId] ?? (threadId === "t-room" ? "scout" : undefined),
    modeFor: () => "edits",
    store: {
      bots,
      bot: (id) => bots.find((bot) => bot.id === id),
      groupByThread: (threadId) => (threadId === "t-room" ? { id: "room-cart" } : undefined),
      group: (id) => (id === "room-cart" ? { memberIds: ["pepper", "scout"] } : undefined),
      onChange: (listener) => listeners.push(listener),
    },
  });
  const patch = (id: string, change: Partial<PresenceBot>) => {
    Object.assign(bots.find((bot) => bot.id === id)!, change);
    for (const listener of listeners) listener({ type: "bot", botId: id });
  };
  const presenceFrames = () => frames.flatMap((frame) => (frame.kind === "presence.changed" ? [frame.presence] : []));
  const latest = (botId: string) => presenceFrames().filter((presence) => presence.botId === botId).at(-1);
  return { live, frames, patch, presenceFrames, latest };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => vi.useRealTimers());

describe("presence", () => {
  it("reads working, needs you and idle for three bots", () => {
    const { live, patch } = fixture();
    patch("pepper", { busy: true });
    live.runtimeEvent(ev("t-pepper", { type: "turn.started" }));
    live.runtimeEvent(ev("t-pepper", { type: "item.started", itemType: "tool", itemId: "c1", title: "Edit", tool: { type: "edit", path: "total.ts", added: 1, removed: 1, hunks: [] } }));
    patch("scout", { busy: true, activity: "waiting-on-you" });
    live.runtimeEvent(ev("t-scout", { type: "request.opened", requestId: "r1", requestType: "permission", tool: "Bash", summary: "git push origin main" }));
    vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
    const now = Object.fromEntries(live.presence().map((presence) => [presence.botId, presence]));
    expect(now.pepper).toMatchObject({ state: "working", where: { threadId: "t-pepper" }, line: { kind: "tool", tool: "edit", subject: "total.ts" } });
    expect(now.scout).toMatchObject({ state: "needs_you", line: { kind: "ask", text: "git push origin main" } });
    expect(now.hazel).toMatchObject({ state: "idle", where: null, line: null });
  });

  it("names the room a bot is working in", () => {
    const { live, patch, latest } = fixture();
    patch("scout", { busy: true });
    live.runtimeEvent(ev("t-room", { type: "turn.started" }));
    live.runtimeEvent(ev("t-room", { type: "session.started", sessionId: "s", model: "fixture-large" }));
    vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
    expect(latest("scout")).toMatchObject({ state: "working", where: { threadId: "t-room", roomId: "room-cart" }, model: "fixture-large" });
  });

  it("sends a bounded number of frames for a burst of 50 tool events", () => {
    const { live, patch, presenceFrames, frames } = fixture();
    patch("pepper", { busy: true });
    for (let i = 0; i < 50; i++) {
      live.runtimeEvent(ev("t-pepper", { type: "item.started", itemType: "tool", itemId: `c${i}`, title: "Read", tool: { type: "read", paths: [`f${i}.ts`] } }));
      live.runtimeEvent(ev("t-pepper", { type: "item.completed", itemType: "tool", itemId: `c${i}`, ok: true }));
      vi.advanceTimersByTime(2);
    }
    vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
    // 100 ms of steps: the leading frame and one at the end of the window
    expect(presenceFrames().length).toBeLessThanOrEqual(3);
    expect(presenceFrames().at(-1)).toMatchObject({ line: { subject: "f49.ts" } });
    // every step still has its own tool event
    expect(frames.filter((frame) => frame.kind === "tool.event")).toHaveLength(100);
  });

  it("holds to a few frames a second for a bot that keeps changing", () => {
    const { live, patch, presenceFrames } = fixture();
    patch("pepper", { busy: true });
    for (let i = 0; i < 500; i++) {
      live.runtimeEvent(ev("t-pepper", { type: "item.started", itemType: "tool", itemId: `c${i}`, title: "Bash", tool: { type: "command", command: `step ${i}` } }));
      vi.advanceTimersByTime(10);
    }
    // five seconds of changes every 10 ms
    expect(presenceFrames().length).toBeLessThanOrEqual(5 * (1000 / PRESENCE_INTERVAL_MS) + 1);
  });

  it("sends nothing when the record did not change", () => {
    const { patch, presenceFrames } = fixture();
    patch("hazel", { busy: false });
    vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
    const sent = presenceFrames().length;
    patch("hazel", { busy: false });
    vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 4);
    expect(presenceFrames()).toHaveLength(sent);
  });

  it("reads done and failed from how the last turn ended", () => {
    const { live, patch } = fixture();
    patch("pepper", { busy: true });
    live.runtimeEvent(ev("t-pepper", { type: "turn.started" }));
    live.runtimeEvent(ev("t-pepper", { type: "item.completed", itemType: "assistant_text", text: "Fixed the cart total.\nDetails follow." }));
    live.runtimeEvent(ev("t-pepper", { type: "turn.completed", ok: true }));
    patch("pepper", { busy: false, unread: true });
    expect(live.presence().find((presence) => presence.botId === "pepper")).toMatchObject({ state: "done", last: { ok: true, text: "Fixed the cart total." }, line: { kind: "result", text: "Fixed the cart total." } });
    patch("scout", { busy: true });
    live.runtimeEvent(ev("t-scout", { type: "runtime.error", message: "Engine crashed", terminal: true }));
    live.runtimeEvent(ev("t-scout", { type: "turn.completed", ok: false }));
    patch("scout", { busy: false });
    expect(live.presence().find((presence) => presence.botId === "scout")).toMatchObject({ state: "failed", last: { ok: false } });
  });
});

describe("GET /api/presence answers per caller", () => {
  const owner = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
  const peer = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;
  const everything = { everything: true, bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
  const all: Presence[] = [{
    botId: "pepper", state: "needs_you", since: 1, where: { threadId: "t-pepper" },
    last: { ok: true, at: 1, text: "Pushed fix/cart-total" }, line: { kind: "ask", text: "Email the customer at ada@example.test?" }, model: "fixture-large",
  }];

  it("gives the owner every detail and a teammate never an owner-only line", () => {
    expect(presenceFor(owner, all, everything)).toEqual(all);
    const seen = presenceFor(peer, all, everything);
    expect(seen).toEqual([{ botId: "pepper", state: "needs_you", since: 1, where: { threadId: "t-pepper" }, last: { ok: true, at: 1 } }]);
    expect(JSON.stringify(seen)).not.toMatch(/ada@example|fixture-large|fix\/cart/);
  });

  it("leaves out bots a restricted member may not see", () => {
    const narrow = { everything: false, bot: () => false, thread: () => false, group: () => false } as unknown as VisibleSet;
    expect(presenceFor(peer, all, narrow)).toEqual([]);
  });
});
