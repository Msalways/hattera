// UI-07 acceptance: each source yields an item with a deep link the router
// opens; an item answered elsewhere leaves the list and a frame says so;
// approvals a restart dropped are listed once as closed by restart, then go
// once seen; a teammate never sees an item of a bot they may not see, nor
// the owner-only text; setup items (engines and models) open and leave with
// their condition and reach only the owner.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NeedsYouItem } from "../../shared/api/needs-you.ts";
import { botPath, roomPath, ROUTINES_PATH } from "../../shared/app-paths.ts";
import type { RoutineRun } from "../../shared/routines.ts";
import type { OptionCardData, V2Frame, WireMessage } from "../../shared/wire.ts";
import { clientPayload } from "../live/audience.ts";
import { frameForMember, VisibleSet, type FrameContext, type StreamSeen, type Viewer } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createNeedsYouRoutes, needsYouFor } from "../routes/needs-you.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import type { StoreChange } from "../store.ts";
import { NEEDS_YOU_INTERVAL_MS } from "./index.ts";
import { createServerNeedsYou } from "./server.ts";
import type { SetupFacts } from "./setup-notices.ts";
import type { OpenCutTurn, WaitingDiscussion } from "./sources.ts";
import type { EngineEnforcementView, PoolEntry } from "../../shared/routing.ts";

// Pepper everyone sees; Scout only Ada. Pepper's own room is open to all;
// the cart room holds Scout, so only Ada sees it.
const bots: Array<{ id: string; threadId: string; tasks: Array<{ threadId: string }>; visibility?: { people: string[] }; showsIn?: "personal" | "code" }> = [
  { id: "pepper", threadId: "t-pepper", tasks: [{ threadId: "t-pepper" }, { threadId: "t-pepper-2" }] },
  { id: "scout", threadId: "t-scout", visibility: { people: ["ada@example.test"] }, tasks: [{ threadId: "t-scout" }] },
];
const groups: Array<{ id: string; threadId: string; memberIds: string[]; tasks: Array<{ threadId: string }>; showsIn?: "personal" | "code" }> = [
  { id: "room-home", threadId: "t-home", memberIds: ["pepper"], tasks: [{ threadId: "t-home-task" }] },
  { id: "room-cart", threadId: "t-cart", memberIds: ["pepper", "scout"], tasks: [{ threadId: "t-cart-task" }] },
];
const BOB: Viewer = { kind: "member", email: "bob@example.test" };
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const PEER = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

const permission = (requestId: string, subtitle: string): OptionCardData =>
  ({ title: "Approval needed", subtitle, options: ["Allow", "Deny"], requestId, requestType: "permission", tool: "Bash" });
const question = (requestId: string, subtitle: string): OptionCardData =>
  ({ title: "Your bot has a question", subtitle, options: [], requestId, requestType: "question" });
const card = (id: string, data: OptionCardData, extra: Partial<WireMessage> = {}): WireMessage =>
  ({ id, role: "bot", kind: "options", at: 1_000, card: data, ...extra }) as WireMessage;
const run = (id: string, extra: Partial<RoutineRun> = {}): RoutineRun => ({
  id, routineId: `routine-${id}`, routineName: "Morning brief", target: "bot", botId: "pepper", runOn: "local" as RoutineRun["runOn"],
  scheduledFor: 2_000, status: "failed", manual: false, createdAt: 2_000, finishedAt: 2_500, error: "the model refused the key sk-fixturefixturefixture1234", ...extra,
}) as RoutineRun;

function fixture(options: { dir?: string; openAtStart?: Array<{ threadId: string; message: WireMessage }>; setup?: { facts: SetupFacts | null } } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "omb-needs-you-"));
  const listeners: Array<(change: StoreChange) => void> = [];
  const frames: V2Frame[] = [];
  const runs: RoutineRun[] = [];
  const waiting: WaitingDiscussion[] = [];
  const setupListeners: Array<() => void> = [];
  const cut: OpenCutTurn[] = [];
  const owners = (threadId: string) => bots.find((bot) => bot.tasks.some((task) => task.threadId === threadId));
  const needsYou = createServerNeedsYou({
    store: {
      bot: (id) => bots.find((bot) => bot.id === id),
      group: (id) => groups.find((group) => group.id === id),
      botByThread: owners,
      groupByThread: (threadId) => groups.find((group) => group.threadId === threadId || group.tasks.some((task) => task.threadId === threadId)),
      onChange: (listener) => listeners.push(listener),
    },
    file: join(dir, "needs-you.json"),
    openCardsAtStart: () => options.openAtStart ?? [],
    routineRuns: () => runs,
    routineReportsTo: (routineRun) => routineRun.sourceThreadId,
    waitingOwner: () => waiting,
    cutTurns: { open: () => [...cut], seen: (turn) => void cut.splice(cut.findIndex((open) => open.threadId === turn.threadId), 1) },
    setupFacts: () => options.setup?.facts ?? null,
    onSetupFactsChanged: (listener) => setupListeners.push(listener),
    broadcast: (frame) => frames.push(frame),
  });
  const setupChanged = () => { for (const listener of setupListeners) listener(); };
  const change = (event: StoreChange) => { for (const listener of listeners) listener(event); };
  const message = (threadId: string, value: WireMessage, type: "message" | "message.patch" = "message") => change({ type, threadId, message: value });
  const needsYouFrames = () => frames.flatMap((frame) => (frame.kind === "needs_you.changed" ? [frame] : []));
  const settle = () => vi.advanceTimersByTime(NEEDS_YOU_INTERVAL_MS);
  const byKind = (kind: NeedsYouItem["kind"]) => needsYou.list().filter((item) => item.kind === kind);
  return { dir, needsYou, runs, waiting, cut, message, change, frames, needsYouFrames, settle, byKind, setupChanged };
}

/** The link the router reads for an item's place (shared/app-paths.ts; the
 * app side of these links is src/state/needs-you.test.ts). */
const linkOf = (item: NeedsYouItem) => item.where?.roomId ? roomPath(item.where.roomId, item.where.threadId)
  : item.where ? botPath(item.botId!, item.where.threadId) : ROUTINES_PATH;
/** The place names a thread its bot or room holds. */
const held = (item: NeedsYouItem) => !item.where || (item.where.roomId
  ? groups.some((group) => group.id === item.where!.roomId && (group.threadId === item.where!.threadId || group.tasks.some((task) => task.threadId === item.where!.threadId)))
  : bots.some((bot) => bot.id === item.botId && bot.tasks.some((task) => task.threadId === item.where!.threadId)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => {
  vi.useRealTimers();
  for (const record of [...bots, ...groups]) delete record.showsIn;
});

describe("Personal / Code (SV-10, UI-21)", () => {
  it("tags an item with its room's tag, or in a bot's own chat with the bot's, and re-announces when a tag changes", () => {
    const f = fixture();
    bots[0]!.showsIn = "code";
    groups[0]!.showsIn = "personal";
    f.message("t-pepper", card("own", permission("r1", "pnpm test")));
    const from = { from: { botId: "pepper", name: "Pepper", color: "#000" } };
    f.message("t-home-task", card("room", question("q1", "Which card?"), from));
    f.message("t-cart-task", card("cart", question("q2", "Which price?"), from));
    f.settle();
    const mode = () => Object.fromEntries(f.needsYou.list().map((item) => [item.id, item.mode]));
    expect(mode()).toEqual({ "card:t-pepper:own": "code", "card:t-home-task:room": "personal", "card:t-cart-task:cart": "both" });
    f.frames.length = 0;

    // a busy flip is not a new tag: no frame
    f.change({ type: "bot", botId: "pepper" });
    f.settle();
    expect(f.needsYouFrames()).toEqual([]);
    // Pepper back on both sides: its item says so, and a frame tells the app to read again
    delete bots[0]!.showsIn;
    f.change({ type: "bot", botId: "pepper" });
    f.settle();
    expect(mode()["card:t-pepper:own"]).toBe("both");
    expect(f.needsYouFrames().map((frame) => [frame.itemId, frame.open])).toEqual([["card:t-pepper:own", true]]);
    // a room's tag rides its group change
    f.frames.length = 0;
    groups[1]!.showsIn = "code";
    f.change({ type: "group", groupId: "room-cart" });
    f.settle();
    expect(mode()["card:t-cart-task:cart"]).toBe("code");
    expect(f.needsYouFrames().map((frame) => frame.itemId)).toEqual(["card:t-cart-task:cart"]);
  });
});

describe("needs-you sources", () => {
  it("each source yields an item with a deep link the router opens", () => {
    const f = fixture({ openAtStart: [{ threadId: "t-pepper", message: card("q-old", question("q0", "Which export format?")) }] });
    f.message("t-pepper-2", card("approve", permission("r1", "pnpm test cart")));
    f.message("t-cart-task", card("room-approve", permission("r2", "git push"), { from: { botId: "scout", name: "Scout", color: "#000" } }));
    f.runs.push(run("failed", { sourceThreadId: "t-pepper" }), run("missed", { status: "missed", error: undefined }));
    f.waiting.push({ id: "d1", threadId: "t-home-task", openedAt: 500, outcomeBy: "pepper", outcomeAt: 3_000, outcomeText: "CSV or JSON?" });
    f.needsYou.routineRunChanged();
    f.change({ type: "group", groupId: "room-home" });

    const items = f.needsYou.list();
    const shape = (item: NeedsYouItem) => [item.id, item.kind, item.botId, item.link, item.blocking, item.durable];
    expect(items.map(shape)).toEqual([
      ["discussion:d1", "discussion", "pepper", "/room/room-home/thread/t-home-task", true, true],
      ["routine:failed", "routine_failed", "pepper", "/bot/pepper/thread/t-pepper", false, true],
      ["routine:missed", "routine_failed", "pepper", "/routines", false, true],
      ["card:t-cart-task:room-approve", "approval", "scout", "/room/room-cart/thread/t-cart-task", true, false],
      ["card:t-pepper-2:approve", "approval", "pepper", "/bot/pepper/thread/t-pepper-2", true, false],
      ["card:t-pepper:q-old", "question", "pepper", "/bot/pepper/thread/t-pepper", true, false],
    ]);
    for (const entry of items) {
      expect(entry.link).toBe(linkOf(entry));
      expect(held(entry), entry.id).toBe(true);
    }
    expect(items.every((item) => item.read === "new" && item.mode === "both")).toBe(true);
    expect(items.find((item) => item.id === "card:t-pepper-2:approve")?.text).toBe("pnpm test cart");
    expect(items.find((item) => item.id === "routine:failed")?.text).not.toContain("sk-fixturefixturefixture1234");
    // What the tray answers through: the card's own request, and the routine
    // to run again with the run that answers.
    expect(items.map((item) => [item.id, item.requestId, item.routine])).toEqual([
      ["discussion:d1", undefined, undefined],
      ["routine:failed", undefined, { routineId: "routine-failed", runId: "failed" }],
      ["routine:missed", undefined, { routineId: "routine-missed", runId: "missed" }],
      ["card:t-cart-task:room-approve", "r2", undefined],
      ["card:t-pepper-2:approve", "r1", undefined],
      ["card:t-pepper:q-old", "q0", undefined],
    ]);
  });

  it("leaves out a harness proposal, a settled card and a card whose bot is gone", () => {
    const f = fixture();
    f.message("t-pepper", card("routine-proposal", { title: "New routine", subtitle: "Every day", options: ["Create"], requestId: "p1", routineRequest: {} as never }));
    f.message("t-pepper", card("answered", { ...permission("r1", "ls"), answered: "allow" }));
    f.message("t-pepper", card("expired", { ...permission("r2", "ls"), expired: true }));
    f.message("t-gone", card("orphan", permission("r3", "ls")));
    expect(f.needsYou.list()).toEqual([]);
  });
});

describe("edit approvals (SV-06)", () => {
  it("name their turn, so the tray can apply or skip the turn's edits together; a command or a question does not", () => {
    const f = fixture();
    f.message("t-pepper", card("e1", { ...permission("r1", "Edit total.ts"), tool: "Edit" }, { turnId: "turn-1" }));
    f.message("t-pepper", card("e2", { ...permission("r2", "Write total.test.ts"), tool: "Write" }, { turnId: "turn-1" }));
    f.message("t-pepper", card("c1", permission("r3", "pnpm test"), { turnId: "turn-1" }));
    f.message("t-pepper", card("q1", question("r4", "Which file?"), { turnId: "turn-1" }));
    f.message("t-pepper", card("old", { ...permission("r5", "Edit a.ts"), tool: "Edit" }));
    const edits = Object.fromEntries(f.needsYou.list().map((item) => [item.requestId, item.edit]));
    expect(edits).toEqual({ r1: { turnId: "turn-1" }, r2: { turnId: "turn-1" }, r3: undefined, r4: undefined, r5: undefined });
  });

  it("an ask that takes no one-time yes says so, and is not one of the turn's edits", () => {
    const f = fixture();
    f.message("t-pepper", card("e1", { ...permission("r1", "Edit total.ts"), tool: "Edit", allowOnce: false }, { turnId: "turn-1" }));
    const [item] = f.needsYou.list();
    expect(item).toMatchObject({ requestId: "r1", allowOnce: false });
    expect(item).not.toHaveProperty("edit");
  });

  it("only what the provider left: an edit its mode accepted never opens a card, so it is never listed", () => {
    const f = fixture();
    // In Auto-accept edits the engine applies the edit and raises no request:
    // the transcript holds an activity line, not a card.
    f.message("t-pepper", { id: "applied", role: "bot", kind: "activity", at: 1_000, turnId: "turn-1", tool: { name: "Edited total.ts", ok: true } } as WireMessage);
    expect(f.needsYou.list()).toEqual([]);
  });
});

describe("lead review (SV-12)", () => {
  const unsure = (requestId: string): OptionCardData => ({ ...permission(requestId, "pnpm add lodash"),
    leadReview: { outcome: "unsure", leadId: "pepper", leadName: "Pepper", recommendation: "deny", reason: "a large new dependency" } });

  it("lists a card the lead was unsure about as its own kind, once, with the recommendation only the owner reads", () => {
    const f = fixture();
    f.message("t-cart-task", card("lodash", unsure("r1"), { from: { botId: "scout", name: "Scout", color: "#000" } }));
    // A hard stop or a failed review is an ordinary approval.
    f.message("t-cart-task", card("push", { ...permission("r2", "git push"), leadReview: { outcome: "hard_stop", stop: "outbound" } }, { from: { botId: "scout", name: "Scout", color: "#000" } }));
    const items = f.needsYou.list();
    expect(items.map((item) => [item.id, item.kind])).toEqual([
      ["card:t-cart-task:push", "approval"],
      ["lead_review:t-cart-task:lodash", "lead_review"],
    ].sort((a, b) => a[0].localeCompare(b[0])));
    const item = items.find((entry) => entry.kind === "lead_review")!;
    expect(item).toMatchObject({ botId: "scout", blocking: true, link: "/room/room-cart/thread/t-cart-task", requestId: "r1",
      text: "Pepper is unsure and recommends denying it: a large new dependency" });
    expect(needsYouFor(PEER, items, new VisibleSet(bots, groups, { kind: "member", email: "ada@example.test" })).find((entry) => entry.id === item.id)).not.toHaveProperty("text");

    // Answered in its thread, it leaves.
    f.message("t-cart-task", card("lodash", { ...unsure("r1"), answered: "deny" }, { from: { botId: "scout", name: "Scout", color: "#000" } }), "message.patch");
    expect(f.byKind("lead_review")).toEqual([]);
  });

  it("is a restart notice, not a review, when it was open at start", () => {
    const f = fixture({ openAtStart: [{ threadId: "t-pepper", message: card("old", unsure("r9")) }] });
    expect(f.needsYou.list().map((item) => item.kind)).toEqual(["closed_by_restart"]);
  });
});

describe("needs-you frames", () => {
  it("an item answered elsewhere leaves the list, and a frame says so", () => {
    const f = fixture();
    const approval = card("approve", permission("r1", "pnpm test"));
    const ask = card("ask", question("q1", "Which branch?"));
    f.message("t-pepper", approval);
    f.message("t-pepper", ask);
    f.runs.push(run("failed", { sourceThreadId: "t-pepper" }));
    // the lead asks the owner: its question posted in the room thread
    f.waiting.push({ id: "d1", threadId: "t-home-task", openedAt: 500, outcomeBy: "pepper", outcomeAt: 3_000, outcomeText: "CSV or JSON?" });
    f.message("t-home-task", { id: "question", role: "bot", kind: "text", text: "CSV or JSON?", at: 3_000, decision: { discussionId: "d1", outcome: "ask_owner" } } as WireMessage);
    f.needsYou.routineRunChanged();
    f.settle();
    expect(f.needsYouFrames().map((frame) => [frame.itemId, frame.open])).toEqual([
      ["card:t-pepper:approve", true], ["card:t-pepper:ask", true], ["routine:failed", true], ["discussion:d1", true],
    ]);
    expect(f.needsYouFrames()[0]).toEqual({ kind: "needs_you.changed", itemId: "card:t-pepper:approve", botId: "pepper", threadId: "t-pepper", open: true });
    f.frames.length = 0;

    // the approval resolved in its thread, the question answered there
    f.message("t-pepper", { ...approval, card: { ...approval.card!, answered: "allow" } }, "message.patch");
    f.message("t-pepper", { ...ask, card: { ...ask.card!, answered: "answer", answeredText: "main" } }, "message.patch");
    // the owner replied in the room thread: the discussion is open again
    f.waiting.length = 0;
    f.message("t-home-task", { id: "reply", role: "user", kind: "text", text: "CSV", at: 4_000 } as WireMessage);
    // the failed run acknowledged in the routines log
    f.runs[0] = { ...f.runs[0]!, seenAt: 5_000 };
    f.needsYou.routineRunChanged();
    expect(f.needsYouFrames()).toEqual([]);
    f.settle();
    expect(f.needsYouFrames().map((frame) => [frame.itemId, frame.open])).toEqual([
      ["card:t-pepper:approve", false], ["card:t-pepper:ask", false], ["routine:failed", false], ["discussion:d1", false],
    ]);
    expect(f.needsYou.list()).toEqual([]);
  });

  it("coalesces: a burst sends one frame per item, and an item open and closed inside the window sends none", () => {
    const f = fixture();
    for (let index = 0; index < 50; index += 1) f.message("t-pepper", card("approve", permission("r1", `step ${index}`)));
    f.message("t-pepper-2", card("blink", permission("r2", "ls")));
    f.message("t-pepper-2", { ...card("blink", permission("r2", "ls")), card: { ...permission("r2", "ls"), answered: "deny" } }, "message.patch");
    f.settle();
    expect(f.needsYouFrames().map((frame) => frame.itemId)).toEqual(["card:t-pepper:approve"]);
    expect(f.needsYou.list()[0]?.text).toBe("step 49");
  });

  it("a thread deleted takes its items with it", () => {
    const f = fixture();
    f.message("t-pepper-2", card("approve", permission("r1", "ls")));
    f.settle();
    f.change({ type: "thread.deleted", threadId: "t-pepper-2" });
    f.settle();
    expect(f.needsYouFrames().map((frame) => [frame.itemId, frame.open])).toEqual([["card:t-pepper-2:approve", true], ["card:t-pepper-2:approve", false]]);
  });
});

describe("turns a restart cut off", () => {
  it("are listed with the calls nobody knows about, and go when seen or answered in the conversation", () => {
    const f = fixture();
    f.cut.push({ threadId: "t-pepper", botId: "pepper", cutAt: 3_000, calls: ["mail__send: to Eli"] }, { threadId: "t-home-task", botId: "pepper", cutAt: 4_000, calls: [] });
    f.needsYou.cutTurnsChanged();
    f.settle();
    const items = f.needsYou.list();
    expect(items).toMatchObject([
      { id: "cut:t-home-task:pepper:4000", kind: "cut_by_restart", blocking: false, link: roomPath("room-home", "t-home-task") },
      { id: "cut:t-pepper:pepper:3000", kind: "cut_by_restart", blocking: false, text: "mail__send: to Eli", link: botPath("pepper", "t-pepper") },
    ]);
    expect(items[0]).not.toHaveProperty("text");
    f.needsYou.setRead(["cut:t-pepper:pepper:3000"], "seen");
    // Told once: the record itself no longer waits for the person.
    expect(f.cut.map((turn) => turn.threadId)).toEqual(["t-home-task"]);
    expect(f.needsYou.list().map((item) => item.id)).toEqual(["cut:t-home-task:pepper:4000"]);
    f.cut.length = 0;
    f.needsYou.cutTurnsChanged();
    f.settle();
    expect(f.needsYou.list()).toEqual([]);
    expect(f.needsYouFrames().at(-1)).toMatchObject({ itemId: "cut:t-home-task:pepper:4000", open: false });
  });
});

describe("approvals a restart dropped", () => {
  it("are listed once as closed by restart, then go away once seen, across a later restart too", () => {
    const lost = { threadId: "t-pepper", message: card("lost", permission("r1", "rm -rf build")) };
    const first = fixture({ openAtStart: [lost] });
    const [item] = first.needsYou.list();
    expect(item).toMatchObject({ id: "card:t-pepper:lost", kind: "closed_by_restart", blocking: false, durable: false, read: "new", link: "/bot/pepper/thread/t-pepper" });
    expect(held(item!)).toBe(true);
    // Its request did not survive: nothing to answer through.
    expect(item).not.toHaveProperty("requestId");

    first.needsYou.setRead([item!.id], "seen");
    expect(first.needsYou.list()).toEqual([]);
    expect(first.needsYouFrames()).toEqual([{ kind: "needs_you.changed", itemId: "card:t-pepper:lost", botId: "pepper", threadId: "t-pepper", open: false }]);
    expect(JSON.parse(readFileSync(join(first.dir, "needs-you.json"), "utf8")).items["card:t-pepper:lost"].read).toBe("seen");

    // the card is still open in its transcript at the next start: still seen
    const second = fixture({ dir: first.dir, openAtStart: [lost] });
    expect(second.needsYou.list()).toEqual([]);
  });

  it("a question survives the restart as a question; read state of items that are gone is dropped", () => {
    const first = fixture({ openAtStart: [{ threadId: "t-pepper", message: card("ask", question("q1", "Which branch?")) }] });
    first.message("t-pepper-2", card("approve", permission("r1", "ls")));
    first.needsYou.setRead(["card:t-pepper:ask", "card:t-pepper-2:approve"], "later");
    expect(first.needsYou.list().map((item) => [item.kind, item.read])).toEqual([["approval", "later"], ["question", "later"]]);
    // a restart: the live approval is gone from memory and was settled by
    // the turn's end; only the question is still open
    const second = fixture({ dir: first.dir, openAtStart: [{ threadId: "t-pepper", message: card("ask", question("q1", "Which branch?")) }] });
    expect(second.needsYou.list().map((item) => [item.id, item.kind, item.read])).toEqual([["card:t-pepper:ask", "question", "later"]]);
    expect(Object.keys(JSON.parse(readFileSync(join(first.dir, "needs-you.json"), "utf8")).items)).toEqual(["card:t-pepper:ask"]);
  });

  it("writes no file until the owner marks something", () => {
    const f = fixture();
    f.message("t-pepper", card("approve", permission("r1", "ls")));
    f.needsYou.list();
    expect(existsSync(join(f.dir, "needs-you.json"))).toBe(false);
  });
});

describe("what a teammate sees", () => {
  const visibleToBob = new VisibleSet(bots, groups, BOB);
  const allItems = () => {
    const f = fixture();
    f.message("t-pepper", card("pepper-ask", question("q1", "Ship the cart fix?")));
    f.message("t-scout", card("scout-approve", permission("r1", "curl internal.example")));
    f.message("t-cart-task", card("room-approve", permission("r2", "git push"), { from: { botId: "pepper", name: "Pepper", color: "#000" } }));
    f.settle();
    return f;
  };

  it("the list: only items of bots, threads and rooms they may see, without the owner-only text", () => {
    const f = allItems();
    expect(needsYouFor(OWNER, f.needsYou.list(), visibleToBob).map((item) => item.id)).toHaveLength(3);
    const seen = needsYouFor(PEER, f.needsYou.list(), visibleToBob);
    // Scout's own approval is Scout's; the cart room holds Scout, so Bob
    // cannot open it even for Pepper's card
    expect(seen.map((item) => item.id)).toEqual(["card:t-pepper:pepper-ask"]);
    expect(seen[0]).not.toHaveProperty("text");
    expect(JSON.stringify(seen)).not.toContain("Ship the cart fix");
  });

  it("the frames: none for a bot or room they may not see, and none carries text", () => {
    const f = allItems();
    const ctx: FrameContext = { visible: visibleToBob, webhookBot: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
    const seen: StreamSeen = { bots: new Set(), groups: new Set() };
    const delivered = f.needsYouFrames().flatMap((frame) => {
      const shared = clientPayload(frame as unknown as Record<string, unknown>);
      const narrowed = shared ? frameForMember(shared, ctx, seen) : undefined;
      return narrowed ? [narrowed] : [];
    });
    expect(f.needsYouFrames()).toHaveLength(3);
    expect(delivered.map((frame) => frame.itemId)).toEqual(["card:t-pepper:pepper-ask"]);
    expect(JSON.stringify(f.frames)).not.toMatch(/Ship the cart|curl|git push/);
  });

  it("only the owner may change read state", async () => {
    const f = allItems();
    const routes = createNeedsYouRoutes({ needsYou: f.needsYou, visibleFor: () => visibleToBob });
    const answers: Array<{ status: number; body: unknown }> = [];
    const call = (auth: RequestAuth, method: string, path: string, body?: unknown) => routes({
      req: {} as never, res: {} as never, url: new URL(`http://local${path}`), path, method, auth,
      json: ((_res: unknown, status: number, value: unknown) => { answers.push({ status, body: value }); }) as RouteContext["json"],
      readBody: (async () => body) as unknown as RouteContext["readBody"],
    });
    await call(PEER, "PUT", "/api/needs-you/read", { itemIds: ["card:t-pepper:pepper-ask"], read: "seen" });
    expect(answers.pop()?.status).toBe(403);
    await call(OWNER, "PUT", "/api/needs-you/read", { itemIds: ["card:t-pepper:pepper-ask"], read: "nope" });
    expect(answers.pop()?.status).toBe(400);
    await call(OWNER, "PUT", "/api/needs-you/read", { itemIds: ["card:t-pepper:pepper-ask"], read: "seen" });
    const answer = answers.pop() as { status: number; body: { items: NeedsYouItem[] } };
    expect(answer.status).toBe(200);
    expect(answer.body.items.find((item) => item.id === "card:t-pepper:pepper-ask")?.read).toBe("seen");
    await call(PEER, "GET", "/api/needs-you");
    const peerAnswer = answers.pop() as { status: number; body: { items: NeedsYouItem[] } };
    expect(peerAnswer.body.items.map((item) => [item.id, item.read])).toEqual([["card:t-pepper:pepper-ask", "seen"]]);
    expect(await call(OWNER, "GET", "/api/elsewhere")).toBe(PASS);
  });
});

describe("setup items (model facts)", () => {
  const priced = { instanceId: "oc", model: "beta", variant: "", status: "in_pool", priceChange: { from: "free", to: "metered", at: 4_000 }, modelChange: null,
    auth: { value: "unknown", source: "unknown" }, updatedAt: 1 } as unknown as PoolEntry;
  const failing: EngineEnforcementView = { instanceId: "pi", driverKind: "piAgent", displayName: "pi", engineVersion: "1.0.0", ready: true, checking: false,
    probe: { result: "fail", detail: "wrote native.txt", checkedAt: 5_000 }, owner: null, perCallEnforcement: false, source: "probed" };
  const setupFixture = () => {
    const setup: { facts: SetupFacts | null } = { facts: null };
    const f = fixture({ setup });
    const set = (pool: PoolEntry[], engines: EngineEnforcementView[]) => {
      setup.facts = { pool, engines, engineName: (instanceId) => instanceId === "oc" ? "OpenCode" : instanceId };
      f.setupChanged();
      f.settle();
    };
    return { ...f, set };
  };

  it("open with their condition, frame without a bot, and leave once it clears", () => {
    const f = setupFixture();
    // Unreadable (the spine off): nothing, and nothing announced.
    expect(f.needsYou.list()).toEqual([]);
    f.set([priced], [failing]);
    expect(f.needsYou.list().map((item) => [item.id, item.kind, item.botId, item.link, item.read])).toEqual([
      ["setup:permission_check:pi:1.0.0:fail", "permission_check", undefined, "/?settings=routing#routing-enforcement-pi", "new"],
      ["setup:price_change:oc:beta:4000", "price_change", undefined, "/?settings=routing#routing-pool-oc%2Fbeta", "new"],
    ]);
    expect(f.needsYouFrames()).toEqual([
      { kind: "needs_you.changed", itemId: "setup:price_change:oc:beta:4000", open: true },
      { kind: "needs_you.changed", itemId: "setup:permission_check:pi:1.0.0:fail", open: true },
    ]);
    f.frames.length = 0;

    // Seen by the owner: still listed while the condition holds.
    f.needsYou.setRead(["setup:price_change:oc:beta:4000"], "seen");
    f.set([priced], [failing]);
    expect(f.byKind("price_change").map((item) => item.read)).toEqual(["seen"]);

    // Kept at the new price, and the engine passed a check: both leave.
    f.frames.length = 0;
    f.set([{ ...priced, priceChange: null }], [{ ...failing, probe: { result: "pass", detail: "held", checkedAt: 6_000 }, perCallEnforcement: true }]);
    expect(f.needsYou.list()).toEqual([]);
    expect(f.needsYouFrames().map((frame) => [frame.itemId, frame.open])).toEqual([
      ["setup:price_change:oc:beta:4000", false], ["setup:permission_check:pi:1.0.0:fail", false],
    ]);
  });

  it("a failed permission check put aside stays so when its engine is not ready for a while", () => {
    const f = setupFixture();
    f.set([], [failing]);
    f.needsYou.setRead(["setup:permission_check:pi:1.0.0:fail"], "later");
    f.set([], [{ ...failing, ready: false }]);
    expect(f.needsYou.list()).toEqual([]);
    f.set([], [failing]);
    expect(f.byKind("permission_check").map((item) => item.read)).toEqual(["later"]);
  });

  it("reach only the owner: never in a teammate's list or stream", () => {
    const f = setupFixture();
    f.message("t-pepper", card("pepper-ask", question("q1", "Ship the cart fix?")));
    f.set([priced], [failing]);
    const visibleToBob = new VisibleSet(bots, groups, BOB);
    expect(needsYouFor(OWNER, f.needsYou.list(), visibleToBob).map((item) => item.kind).sort()).toEqual(["permission_check", "price_change", "question"]);
    expect(needsYouFor(PEER, f.needsYou.list(), visibleToBob).map((item) => item.kind)).toEqual(["question"]);
    const ctx: FrameContext = { visible: visibleToBob, webhookBot: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
    const seen: StreamSeen = { bots: new Set(), groups: new Set() };
    const delivered = f.needsYouFrames().flatMap((frame) => {
      const shared = clientPayload(frame as unknown as Record<string, unknown>);
      const narrowed = shared ? frameForMember(shared, ctx, seen) : undefined;
      return narrowed ? [narrowed] : [];
    });
    expect(delivered.map((frame) => frame.itemId)).toEqual(["card:t-pepper:pepper-ask"]);
  });
});
