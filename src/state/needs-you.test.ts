// @vitest-environment happy-dom
// UI-07 in the app: the needs-you list is read on the first load, follows
// needs_you.changed frames (a closed item leaves at once, then the list is
// asked for again, one ask for a burst), and has its own lane after a stream
// gap. The real store is driven through its one live stream, as in the app.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NeedsYouBotItem, NeedsYouItem } from "../../shared/api/needs-you";
import type { ServerFrame, WireBot } from "../../shared/wire";
import { botPath, roomPath, ROUTINES_PATH } from "../../shared/app-paths";
import { viewExists } from "@/lib/router/app-routes";
import { parseRoute } from "@/lib/router/routes";
import { createCoalescedRefetch, needsYouFromList, withoutNeedsYouItem, type NeedsYouList } from "./needs-you";

const item = (id: string, extra: Partial<NeedsYouBotItem> = {}): NeedsYouBotItem => ({
  id, kind: "approval", botId: "bot", where: { threadId: "thread" }, link: "/bot/bot/thread/thread", createdAt: 1,
  mode: "both", blocking: true, durable: false, read: "new", ...extra,
});

describe("needs-you folds", () => {
  it("keep equal items and an equal list as they are", () => {
    const held = [item("a"), item("b")];
    expect(needsYouFromList(held, [item("a"), item("b")])).toBe(held);
    const next = needsYouFromList(held, [item("a"), item("b", { read: "seen" })])!;
    expect(next[0]).toBe(held[0]);
    expect(next[1]).toEqual(item("b", { read: "seen" }));
    expect(needsYouFromList(null, [])).toEqual([]);
  });

  it("drop a closed item, and keep the list when it holds no such item", () => {
    const held = [item("a"), item("b")];
    expect(withoutNeedsYouItem(held, "a")).toEqual([item("b")]);
    expect(withoutNeedsYouItem(held, "zzz")).toBe(held);
    expect(withoutNeedsYouItem(null, "a")).toBeNull();
  });

  it("coalesce asks: a burst while one is out costs one more", async () => {
    let calls = 0;
    const answers: Array<() => void> = [];
    const refetch = createCoalescedRefetch(() => { calls++; return new Promise<void>((resolve) => answers.push(resolve)); });
    const first = refetch();
    for (let i = 0; i < 10; i++) void refetch();
    answers.shift()!();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    answers.shift()!();
    await first;
    expect(calls).toBe(2);
  });
});

describe("needs-you deep links", () => {
  // The links server/needs-you makes for each place (shared/app-paths.ts):
  // a bot's thread, a room's thread, and the routines calendar for a run
  // with no conversation.
  const app = {
    bots: [{ id: "pepper", threadId: "t-pepper", tasks: [{ threadId: "t-pepper" }, { threadId: "t-pepper-2" }] }],
    groups: [{ id: "room-home", threadId: "t-home", dm: false, tasks: [{ threadId: "t-home-task" }] }],
  };
  it.each([
    [botPath("pepper", "t-pepper-2"), { kind: "bot", botId: "pepper", threadId: "t-pepper-2" }],
    [roomPath("room-home", "t-home-task"), { kind: "room", roomId: "room-home", threadId: "t-home-task" }],
    [ROUTINES_PATH, { kind: "routines" }],
  ])("%s opens the view it names", (link, view) => {
    const route = parseRoute(link, "");
    expect(route?.view).toEqual(view);
    expect(viewExists(app as never, route!.view)).toBe(true);
  });

  it("an id with characters a path must escape still opens", () => {
    const link = botPath("pep per", "t/1");
    expect(parseRoute(link, "")?.view).toEqual({ kind: "bot", botId: "pep per", threadId: "t/1" });
  });
});

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const bot: WireBot = { avatarUrl: null, createdAt: 0,
  id: "bot", threadId: "thread", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
};
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const answers: Record<string, unknown> = {
  "/api/instances": { instances: [] },
  "/api/config": {},
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
  "/api/presence": { presence: [] },
};
/** What GET /api/needs-you answers now; asks wait while `hold` is set. */
let serverItems: NeedsYouItem[] = [item("approve", { createdAt: 2 }), item("ask", { kind: "question", createdAt: 1 })];
let needsYouAsks = 0;
let hold: Promise<void> | null = null;

const { StoreProvider } = await import("./store");
const { useNeedsYou } = await import("./resources");

let seen: NeedsYouList = null;
let renders = 0;
function TrayProbe() {
  seen = useNeedsYou();
  renders++;
  return null;
}
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const stream = () => FixtureEventSource.opened[0]!;
let cursor = 0;
const send = (frame: ServerFrame) => stream().send(frame, `run:${++cursor}`);

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.startsWith("/api/bots?")) return json({ bots: [{ ...bot, messages: [] }], groups: [], sections: [], computerControl: {}, botQueuedMessages: {} });
    if (path === "/api/needs-you") {
      needsYouAsks++;
      if (hold) await hold;
      return json({ items: serverItems });
    }
    return json(answers[path] ?? {});
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(TrayProbe))));
  await settle();
  stream().send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("the needs-you resource", () => {
  it("is read on the first load, newest first as the server keeps it", () => {
    expect(seen?.map((entry) => entry.id)).toEqual(["approve", "ask"]);
  });

  it("drops a closed item at once, then takes the server's list", async () => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    serverItems = [item("ask", { kind: "question", createdAt: 1 })];
    send({ kind: "needs_you.changed", itemId: "approve", botId: "bot", threadId: "thread", open: false });
    await settle();
    // the ask for the list is still out; the item is already gone
    expect(seen?.map((entry) => entry.id)).toEqual(["ask"]);
    hold = null;
    release();
    await settle();
    expect(seen?.map((entry) => entry.id)).toEqual(["ask"]);
  });

  it("asks once more for a burst of frames, not once per frame", async () => {
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    const before = needsYouAsks;
    serverItems = [item("new-1", { createdAt: 5 }), item("ask", { kind: "question", createdAt: 1 })];
    for (let i = 0; i < 20; i++) send({ kind: "needs_you.changed", itemId: "new-1", botId: "bot", threadId: "thread", open: true });
    await settle();
    hold = null;
    release();
    await settle();
    expect(needsYouAsks - before).toBe(2);
    expect(seen?.map((entry) => entry.id)).toEqual(["new-1", "ask"]);
  });

  it("asks again after a stream gap, on its own lane", async () => {
    const before = needsYouAsks;
    serverItems = [];
    stream().send({ kind: "hello", resumed: false, cursor: "run:500" });
    await settle();
    expect(needsYouAsks - before).toBe(1);
    expect(seen).toEqual([]);
  });

  it("is not re-rendered by a frame for another resource", async () => {
    const before = renders;
    send({ kind: "presence.changed", presence: { botId: "bot", state: "working", since: 3, where: null, last: null } });
    await settle();
    expect(renders).toBe(before);
  });
});
