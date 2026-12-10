// @vitest-environment happy-dom
// UI-05 acceptance: a frame for one bot re-renders the views that show that
// bot, and a streamed delta for one thread re-renders that thread's view. The
// real store is driven through its one live stream, as in the app; the views
// are the real team map and thought slots. Five bots, each with a thread.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { ServerFrame, WireBot } from "../../shared/wire";

/** Renders per view, counted at a call each view makes once per render. */
const cardRenders = vi.hoisted(() => new Map<string, number>());
const renders = vi.hoisted(() => new Map<string, number>());
const count = vi.hoisted(() => (id: string) => renders.set(id, (renders.get(id) ?? 0) + 1));
vi.mock("@/components/Avatar", () => ({
  BotAvatar: ({ bot }: { bot: { id: string } }) => {
    cardRenders.set(bot.id, (cardRenders.get(bot.id) ?? 0) + 1);
    return null;
  },
}));
// The team map page asks for its caption chrome once per render.
vi.mock("@/components/DesktopCapabilities", () => ({ useCaptionChrome: () => { count("teamMap"); return { dragProps: {} }; } }));
// A thought slot reads its thread's turn once per render; the fixture names
// each turn after its bot.
vi.mock("@/lib/live-turn", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/live-turn")>();
  return { ...original, visibleLiveTurn: (live: Parameters<typeof original.visibleLiveTurn>[0]) => {
    if (live?.turnId) count(`thoughts:${live.turnId.replace("turn-", "")}`);
    return original.visibleLiveTurn(live);
  } };
});
vi.mock("@/components/CanvasComputers", () => ({ CanvasComputers: () => null }));

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}
class FixtureResizeObserver { observe() {} unobserve() {} disconnect() {} }

const IDS = ["b0", "b1", "b2", "b3", "b4"];
const wireBot = (id: string, overrides: Partial<WireBot> = {}): WireBot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `thread-${id}`, name: id, title: "", description: "",
  notifications: true, unread: false, color: "green", modelSelection: { instanceId: "fake", model: "m" },
  tasks: [{ threadId: `thread-${id}`, title: "Thread", createdAt: 1 }], ...overrides,
});
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const answers: Record<string, unknown> = {
  "/api/instances": { instances: [] },
  "/api/config": {
    composio: { configured: false, mode: "unavailable" }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1, idleTimeoutMinutes: 30 },
  },
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
  "/api/team-map": { collaborations: [], queued: [], running: [] },
  "/api/presence": { presence: [] },
};

const { StoreProvider, useStore } = await import("./store");
const { TeamMapPage } = await import("@/components/TeamMapPage");
const { ThoughtSlot } = await import("@/components/ThoughtBlock");

/** A view not moved off useStore() yet: the compatibility layer hears every change. */
function LegacyConsumer() {
  useStore();
  count("legacy");
  return null;
}

let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened[0]!;
let cursor = 0;
const send = async (frame: ServerFrame) => {
  stream().send(frame, `run:${++cursor}`);
  await settle();
};
const reasoning = (botId: string, delta: string): ServerFrame => ({
  kind: "runtime",
  event: { type: "content.delta", streamKind: "reasoning_text", delta, eventId: `e-${botId}-${cursor}`, provider: "codex",
    threadId: `thread-${botId}`, turnId: `turn-${botId}`, createdAt: "2026-12-10T00:00:00.000Z" } as RuntimeEvent,
});

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("ResizeObserver", FixtureResizeObserver);
  vi.stubGlobal("fetch", (path: string) => path.startsWith("/api/bots?")
    ? json({ bots: IDS.map((id) => ({ ...wireBot(id), messages: [] })), groups: [], sections: [], computerControl: {}, botQueuedMessages: {} })
    : json(answers[path] ?? {}));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null,
    createElement(TeamMapPage),
    ...IDS.map((id) => createElement(ThoughtSlot, { key: id, threadId: `thread-${id}`, afterId: null, resolveAnchor: () => null })),
    createElement(LegacyConsumer),
  )));
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
  // Every thread has a turn under way, so every thought slot is on screen.
  for (const id of IDS) await send(reasoning(id, "thinking"));
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  renders.clear();
  cardRenders.clear();
});

describe("render counts (UI-05)", () => {
  it("draws all five bots before the frames", () => {
    expect(document.querySelectorAll("[data-bot-id]")).toHaveLength(5);
  });

  it("a presence frame for one bot re-renders that bot's card and nothing that shows another bot", async () => {
    await send({ kind: "bot", bot: wireBot("b2", { busy: true, activity: "working" }) });
    expect(Object.fromEntries(cardRenders)).toEqual({ b2: 1 });
    // The map shows the bot, so it re-renders; no thought slot does.
    expect(renders.get("teamMap")).toBe(1);
    expect(IDS.map((id) => renders.get(`thoughts:${id}`) ?? 0)).toEqual([0, 0, 0, 0, 0]);
    // What every view paid before: the compatibility layer still re-renders.
    expect(renders.get("legacy")).toBe(1);
  });

  it("a reasoning delta for one thread re-renders that thread's slot and no team map view", async () => {
    await send(reasoning("b3", " more"));
    // b3's slot renders for the delta, then once more for its throttled copy
    // of the text (useFrameValue); the other four not at all.
    expect(IDS.map((id) => renders.get(`thoughts:${id}`) ?? 0)).toEqual([0, 0, 0, 2, 0]);
    expect(renders.get("teamMap") ?? 0).toBe(0);
    expect(cardRenders.size).toBe(0);
    expect(renders.get("legacy")).toBe(1);
  });
});
