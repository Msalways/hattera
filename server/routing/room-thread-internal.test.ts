// 1b-02: the lead's room thread tools behind /api/internal, over a real
// hattera.db. The lead creates a task thread with a card (row written, the
// shown thread unchanged, one activity line, no turn); a member not bound
// to the lead role is refused with 403; the 13th open thread and the 5th
// creation in one turn are refused; a closed thread refuses a card edit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRoomThreadInternal, MAX_OPEN_WORK_THREADS, type RoomThreadCaller } from "./room-thread-internal.ts";
import type { DiscussionMark } from "../../shared/routing.ts";
import { createRoomDiscussions, type DiscussionHost } from "./discussions.ts";
import { createRoomAsks } from "./room-asks.ts";
import { createRoomThreads, type RoomInfo, type RoomThreadHost, type RoomThreads } from "./room-threads.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: ["Which formats?"] };

function world(options: { on?: boolean; leads?: string[] } = {}) {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-thread-tools-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const records: RoomThreads | null = options.on === false ? null : createRoomThreads(hdb.db);
  const room: RoomInfo & { tasks: Array<{ threadId: string; title: string }>; shown: string } = {
    id: "room-1", memberIds: ["bot-lead", "bot-b"], tasks: [{ threadId: "thread-a", title: "General" }], shown: "thread-a",
  };
  const lines: Array<[string, string, string]> = [];
  const working = new Set<string>();
  let next = 0;
  const host: RoomThreadHost = {
    records: () => records,
    room: (groupId) => (groupId === room.id ? room : null),
    roomOfThread: (threadId) => (room.tasks.some((task) => task.threadId === threadId) ? room : null),
    createTask: (_groupId, title) => {
      const task = { threadId: `thread-new-${++next}`, title };
      room.tasks.unshift(task);
      return task;
    },
    removeTask: () => {},
    working: (_groupId, threadId) => working.has(threadId),
    cancelQueued: () => 0,
    postActivity: (threadId, text, by) => lines.push([threadId, text, by]),
    changed: () => {},
  };
  const posted: Array<[string, string, string, DiscussionMark]> = [];
  const notified: string[] = [];
  const store = records ? createRoomDiscussions(hdb.db, createRoomAsks(hdb.db, createRouteDecisionStore(hdb))) : null;
  const discussions: DiscussionHost = {
    discussions: () => store,
    postOutcome: (threadId, botId, text, mark) => { posted.push([threadId, botId, text, mark]); return `msg-${posted.length}`; },
    notifyOwner: (_groupId, threadId, _botId, text) => notified.push(`${threadId}: ${text}`),
  };
  const handle = createRoomThreadInternal({ host, discussions, leadBots: () => options.leads ?? ["bot-lead", "bot-outside-lead"], sourceOk: () => true });
  const raw = (caller: RoomThreadCaller, path: string, body: unknown) => handle("POST", path, async () => body, caller);
  const call = async (caller: RoomThreadCaller, path: string, body: unknown) => {
    const reply = await raw(caller, path, body);
    if (!reply) throw new Error(`${path} was not the room thread handler's`);
    return reply;
  };
  return { hdb, room, lines, working, call, raw, posted, notified };
}

const turn = (botId = "bot-lead", threadId = "thread-a"): RoomThreadCaller => ({ botId, threadId });

describe("lead room thread tools (1b-02)", () => {
  it("the lead creates a task thread with a card: the row exists, the shown thread is unchanged, one line, no turn", async () => {
    const w = world();
    const reply = await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: "Export", card: CARD });
    expect(reply).toEqual({ status: 201, body: { threadId: "thread-new-1", title: "Export", kind: "task", groupId: "room-1" } });
    expect(w.hdb.db.prepare("SELECT thread_id, kind, created_by, card_version FROM room_threads").all()).toEqual([
      { thread_id: "thread-new-1", kind: "task", created_by: "bot-lead", card_version: 1 },
    ]);
    expect(w.room.shown).toBe("thread-a");
    expect(w.lines).toEqual([["thread-new-1", "Lead opened this task thread", "bot-lead"]]);
    // A named room works too, from outside it.
    expect((await w.call(turn("bot-lead", "thread-elsewhere"), "/api/internal/room-threads", { groupId: "room-1", kind: "question", title: "Formats?", card: { brief: "Which formats?" } })).status).toBe(201);
  });

  it("refuses a member that is not bound to the lead role, and a lead that is not a member, with 403", async () => {
    const w = world();
    const member = await w.call(turn("bot-b"), "/api/internal/room-threads", { kind: "task", title: "Export", card: CARD });
    expect(member.status).toBe(403);
    expect(member.body.error).toMatch(/Only the room's lead/);
    const outsider = await w.call(turn("bot-outside-lead", "thread-elsewhere"), "/api/internal/room-threads", { groupId: "room-1", kind: "task", title: "Export", card: CARD });
    expect(outsider.status).toBe(403);
    expect(w.room.tasks).toHaveLength(1);
  });

  it("refuses a task card with no done check, and an overview, naming the tool's fields", async () => {
    const w = world();
    expect(await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: "Export", card: { brief: "x" } })).toEqual({
      status: 400, body: { error: "A task thread needs a done check (card.done_check).", field: "card.done_check" },
    });
    expect((await w.call(turn(), "/api/internal/room-threads", { kind: "overview", title: "Chat" })).status).toBe(400);
  });

  it("refuses the 13th open thread with the count, and the 5th creation in one turn", async () => {
    const w = world();
    for (let index = 0; index < MAX_OPEN_WORK_THREADS; index += 1) {
      // A fresh turn object each time: the per-turn cap counts per turn.
      expect((await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: `T${index}`, card: CARD })).status).toBe(201);
    }
    const thirteenth = await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: "One more", card: CARD });
    expect(thirteenth.status).toBe(409);
    expect(thirteenth.body.error).toMatch(/already has 12 open task, decision or question threads \(the cap is 12\)/);

    const v = world();
    const one = turn();
    for (let index = 0; index < 4; index += 1) expect((await v.call(one, "/api/internal/room-threads", { kind: "task", title: `T${index}`, card: CARD })).status).toBe(201);
    const fifth = await v.call(one, "/api/internal/room-threads", { kind: "task", title: "Fifth", card: CARD });
    expect(fifth.status).toBe(429);
    expect(fifth.body.error).toMatch(/already opened 4 threads this turn/);
  });

  it("updates an open card, closes the thread, and then refuses update_task_card", async () => {
    const w = world();
    const { body } = await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: "Export", card: CARD });
    const threadId = body.threadId as string;
    expect(await w.call(turn(), `/api/internal/room-threads/${threadId}/card`, { card: { ...CARD, brief: "CSV only" } }))
      .toEqual({ status: 200, body: { threadId, title: "Export", cardVersion: 2 } });
    w.working.add(threadId);
    expect((await w.call(turn(), `/api/internal/room-threads/${threadId}/close`, {})).status).toBe(409);
    w.working.delete(threadId);
    expect(await w.call(turn(), `/api/internal/room-threads/${threadId}/close`, { note: "shipped" })).toEqual({ status: 200, body: { threadId, title: "Export", status: "closed" } });
    const refused = await w.call(turn(), `/api/internal/room-threads/${threadId}/card`, { card: CARD });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/closed/);
    expect(w.lines.map((line) => line[1])).toEqual(["Lead opened this task thread", "Card updated (version 2)", "Thread closed: shipped"]);
    expect((await w.call(turn("bot-b"), `/api/internal/room-threads/${threadId}/close`, {})).status).toBe(403);
    expect((await w.call(turn(), "/api/internal/room-threads/thread-zz/card", { card: CARD })).status).toBe(404);
  });

  it("close_discussion (1b-05): only the lead; decided posts the decision, ask_owner posts the question and notifies; an overview is refused", async () => {
    const w = world();
    const threadId = (await w.call(turn(), "/api/internal/room-threads", { kind: "decision", title: "Formats", card: { brief: "CSV or JSON?" } })).body.threadId as string;
    const path = `/api/internal/room-threads/${threadId}/discussion`;
    expect((await w.call(turn("bot-b"), path, { outcome: "decided", text: "CSV." })).status).toBe(403);
    expect((await w.call(turn(), path, { outcome: "maybe", text: "CSV." })).body).toMatchObject({ field: "outcome" });
    expect((await w.call(turn(), path, { outcome: "decided", text: " " })).body).toMatchObject({ field: "text" });
    expect((await w.call(turn(), "/api/internal/room-threads/thread-a/discussion", { outcome: "decided", text: "CSV." })).status).toBe(409);
    expect(w.posted).toEqual([]);

    const asked = await w.call(turn(), path, { outcome: "ask_owner", text: "CSV or JSON?" });
    expect(asked).toMatchObject({ status: 200, body: { threadId, title: "Formats", outcome: "ask_owner", status: "waiting_owner", roundsUsed: 0, budget: 3 } });
    expect(w.notified).toEqual([`${threadId}: CSV or JSON?`]);
    const decided = await w.call(turn(), path, { outcome: "decided", text: "CSV, as the owner said." });
    expect(decided).toMatchObject({ status: 200, body: { outcome: "decided", status: "decided" } });
    expect(w.posted.map(([thread, bot, text, mark]) => [thread, bot, text, mark.outcome])).toEqual([
      [threadId, "bot-lead", "CSV or JSON?", "ask_owner"], [threadId, "bot-lead", "CSV, as the owner said.", "decided"],
    ]);
    // One discussion: the question and the decision carry the same id.
    expect(w.posted[0]![3].discussionId).toBe(w.posted[1]![3].discussionId);
    expect(w.notified).toHaveLength(1);
  });

  it("answers 409 while task threads are off, and passes other paths", async () => {
    const w = world({ on: false });
    expect((await w.call(turn(), "/api/internal/room-threads", { kind: "task", title: "Export", card: CARD })).status).toBe(409);
    expect(await w.raw(turn(), "/api/internal/route-preview", {})).toBeNull();
  });

  it("lets a roles store failure surface instead of treating the caller as a lead or not", async () => {
    const w = world();
    const broken = createRoomThreadInternal({
      host: { records: () => createRoomThreads(w.hdb.db), room: () => w.room, roomOfThread: () => w.room, createTask: () => null, removeTask: () => {}, working: () => false, cancelQueued: () => 0, postActivity: () => {}, changed: () => {} },
      discussions: { discussions: () => null, postOutcome: () => "", notifyOwner: () => {} },
      leadBots: () => { throw new Error("roles unreadable"); },
      sourceOk: () => true,
    });
    await expect(broken("POST", "/api/internal/room-threads", async () => ({ kind: "task", title: "Export", card: CARD }), turn())).rejects.toThrow(/roles unreadable/);
  });
});
