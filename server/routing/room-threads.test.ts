// 1b-01: room thread records over a real hattera.db. A thread with no row
// is an open overview and reading writes nothing; a task thread needs a
// brief and a done check; a card edit bumps the version and posts one line;
// closing is refused while the thread works; close and reopen round-trip;
// a failed row write removes the thread it created; a closed thread is
// read-only for bots (roomThreadWritable) and closing cancels the work
// queued in it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import {
  checkCard,
  closedBeforeStartText,
  closedForBotsText,
  closedForOwnerText,
  closeThread,
  createRoomThreads,
  createThread,
  editCard,
  listThreads,
  openWorkThreads,
  OWNER_ACTOR,
  reopenThread,
  RoomThreadError,
  roomThreadWritable,
  TOOL_FIELDS,
  withRoomThreadFields,
  type RoomInfo,
  type RoomThreadHost,
  type RoomThreads,
} from "./room-threads.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function world() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-threads-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const records = createRoomThreads(hdb.db);
  const room: RoomInfo & { tasks: Array<{ threadId: string; title: string }> } = {
    id: "room-1", memberIds: ["bot-lead", "bot-b"], tasks: [{ threadId: "thread-a", title: "General" }, { threadId: "thread-b", title: "Second" }],
  };
  let shown = "thread-a";
  let next = 0;
  const lines: Array<[string, string, string]> = [];
  const working = new Set<string>();
  /** Hand-offs queued per thread that have not started; closing cancels them. */
  const queued = new Map<string, number>();
  const cancelled: Array<[string, string]> = [];
  const changed: string[] = [];
  const host: RoomThreadHost = {
    records: () => records,
    room: (groupId) => (groupId === room.id ? room : null),
    roomOfThread: (threadId) => (room.tasks.some((task) => task.threadId === threadId) ? room : null),
    createTask: (_groupId, title) => {
      const task = { threadId: `thread-new-${++next}`, title };
      room.tasks.unshift(task);
      return task;
    },
    removeTask: (_groupId, threadId) => {
      room.tasks = room.tasks.filter((task) => task.threadId !== threadId);
    },
    working: (_groupId, threadId) => working.has(threadId),
    cancelQueued: (_groupId, threadId, reason) => {
      const count = queued.get(threadId) ?? 0;
      queued.delete(threadId);
      if (count) cancelled.push([threadId, reason]);
      return count;
    },
    postActivity: (threadId, text, by) => lines.push([threadId, text, by]),
    changed: (groupId) => changed.push(groupId),
  };
  const rowCount = () => Number((hdb.db.prepare("SELECT COUNT(*) AS n FROM room_threads").get() as { n: number }).n);
  return { hdb, records, room, host, lines, working, queued, cancelled, changed, rowCount, shown: () => shown, show: (id: string) => (shown = id) };
}

const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: ["Which formats?"] };

describe("room thread records (1b-01)", () => {
  it("reports existing threads as open overviews and writes no row", () => {
    const w = world();
    expect(listThreads(w.records, w.room).map((view) => [view.threadId, view.kind, view.status, view.card, view.recorded])).toEqual([
      ["thread-a", "overview", "open", null, false],
      ["thread-b", "overview", "open", null, false],
    ]);
    expect(withRoomThreadFields(w.records, w.room.id, w.room.tasks).tasks.map((task) => [task.threadId, task.kind, task.status, task.hasCard, task.cardVersion])).toEqual([
      ["thread-a", "overview", "open", false, 0],
      ["thread-b", "overview", "open", false, 0],
    ]);
    expect(w.rowCount()).toBe(0);
  });

  it("creates a task thread with its card: one new thread, one row, the shown thread unchanged", () => {
    const w = world();
    const view = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    expect(view).toMatchObject({ kind: "task", status: "open", card: CARD, cardVersion: 1, createdBy: OWNER_ACTOR, recorded: true });
    expect(w.room.tasks).toHaveLength(3);
    expect(w.rowCount()).toBe(1);
    expect(w.shown()).toBe("thread-a");
    expect(w.lines).toEqual([]);
    expect(w.changed).toEqual(["room-1"]);
    expect(openWorkThreads(w.records, w.room)).toBe(1);
  });

  it("refuses a task thread with no done check, naming the field", () => {
    expect(() => checkCard("task", { brief: "x" })).toThrow(expect.objectContaining({ status: 400, field: "card.doneCheck" }));
    expect(() => checkCard("task", { brief: "x" }, TOOL_FIELDS)).toThrow(expect.objectContaining({ field: "card.done_check" }));
    expect(() => checkCard("task", undefined)).toThrow(expect.objectContaining({ field: "card" }));
    expect(() => checkCard("task", { doneCheck: "y" })).toThrow(expect.objectContaining({ field: "card.brief" }));
    expect(() => checkCard("overview", CARD)).toThrow(RoomThreadError);
    expect(() => checkCard("task", { ...CARD, brief: "b".repeat(4_001) })).toThrow(/at most 4,000/);
    expect(() => checkCard("task", { ...CARD, openQuestions: Array.from({ length: 11 }, () => "q") })).toThrow(/at most 10/);
    expect(() => checkCard("task", { ...CARD, openQuestions: ["q".repeat(301)] })).toThrow(/at most 300/);
    expect(checkCard("decision", undefined)).toBeNull();
    expect(checkCard("question", { brief: "Which?" })).toEqual({ brief: "Which?", doneCheck: "", openQuestions: [] });
  });

  it("bumps the card version on an edit and posts one activity line", () => {
    const w = world();
    const { threadId } = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    const edited = editCard(w.host, w.records, w.room, threadId, { ...CARD, brief: "Add the CSV export button" }, "bot-lead");
    expect(edited).toMatchObject({ cardVersion: 2, card: { brief: "Add the CSV export button" } });
    expect(w.lines).toEqual([[threadId, "Card updated (version 2)", "bot-lead"]]);
    expect(() => editCard(w.host, w.records, w.room, "thread-a", CARD, OWNER_ACTOR)).toThrow(/overview thread has no card/);
  });

  it("refuses to close a thread with a live run; close then reopen round-trips", () => {
    const w = world();
    const { threadId } = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    w.working.add(threadId);
    expect(() => closeThread(w.host, w.records, w.room, threadId, null, OWNER_ACTOR)).toThrow(expect.objectContaining({ status: 409, message: expect.stringMatching(/stop the turn first/) }));
    w.working.delete(threadId);
    expect(closeThread(w.host, w.records, w.room, threadId, "shipped", OWNER_ACTOR)).toMatchObject({ status: "closed", closedBy: OWNER_ACTOR, closeNote: "shipped" });
    expect(openWorkThreads(w.records, w.room)).toBe(0);
    expect(() => editCard(w.host, w.records, w.room, threadId, CARD, OWNER_ACTOR)).toThrow(closedForOwnerText("Export"));
    expect(() => editCard(w.host, w.records, w.room, threadId, CARD, "bot-lead")).toThrow(closedForBotsText("Export"));
    expect(reopenThread(w.host, w.records, w.room, threadId, OWNER_ACTOR)).toMatchObject({ status: "open", closedAt: null, closedBy: null, closeNote: null, card: CARD, cardVersion: 1 });
    expect(() => reopenThread(w.host, w.records, w.room, threadId, OWNER_ACTOR)).toThrow(/not closed/);
    // An overview thread with no row gets one when it is closed.
    expect(closeThread(w.host, w.records, w.room, "thread-b", null, OWNER_ACTOR)).toMatchObject({ kind: "overview", status: "closed", recorded: true });
    expect(w.lines.map((line) => line[1])).toEqual(["Thread closed: shipped", "Thread reopened", "Thread closed"]);
  });

  it("removes the new thread when its row cannot be written, and says so", () => {
    const w = world();
    const failing: RoomThreads = { ...w.records, insert: () => { throw new Error("disk full"); } };
    expect(() => createThread(w.host, failing, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR))
      .toThrow(/could not be written, so the new thread was removed again: disk full/);
    expect(w.room.tasks.map((task) => task.threadId)).toEqual(["thread-a", "thread-b"]);
    const stuck: RoomThreadHost = { ...w.host, removeTask: () => { throw new Error("locked"); } };
    expect(() => createThread(stuck, failing, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR))
      .toThrow(/could not be removed again: locked/);
  });

  it("ignores rows of threads the room no longer has, and forgets a deleted thread's row", () => {
    const w = world();
    const { threadId } = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    w.room.tasks = w.room.tasks.filter((task) => task.threadId !== threadId);
    expect(openWorkThreads(w.records, w.room)).toBe(0);
    expect(listThreads(w.records, w.room).map((view) => view.threadId)).toEqual(["thread-a", "thread-b"]);
    w.records.forget(threadId);
    expect(w.rowCount()).toBe(0);
  });

  it("makes a store that cannot be read visible on the wire instead of reading every thread as an overview", () => {
    const w = world();
    const broken: RoomThreads = { ...w.records, forRoom: () => { throw new Error("database is locked"); } };
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      const result = withRoomThreadFields(broken, w.room.id, w.room.tasks);
      expect(result.error).toMatch(/database is locked/);
      expect(result.tasks.every((task) => task.kind === undefined)).toBe(true);
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toMatch(/could not read the thread records of room room-1/);
    // Off: nothing added, nothing read.
    expect(withRoomThreadFields(null, w.room.id, w.room.tasks)).toEqual({ tasks: w.room.tasks });
  });

  it("a closed thread is read-only for bots and refuses the owner until reopened (plan open point 8)", () => {
    const w = world();
    const { threadId } = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    const thread = { threadId, title: "Export" };
    expect(roomThreadWritable(w.records, thread)).toEqual({ ok: true });
    // A thread with no row is an open overview.
    expect(roomThreadWritable(w.records, { threadId: "thread-a" })).toEqual({ ok: true });
    closeThread(w.host, w.records, w.room, threadId, null, OWNER_ACTOR);
    expect(roomThreadWritable(w.records, thread)).toEqual({ ok: false, status: 409,
      error: 'The thread "Export" is closed: bots cannot post, ask or start work in it. The owner can reopen it.' });
    expect(roomThreadWritable(w.records, thread, "owner")).toEqual({ ok: false, status: 409, error: 'The thread "Export" is closed. Reopen it first.' });
    // Without a title the refusal names the thread by its id.
    expect(roomThreadWritable(w.records, { threadId })).toMatchObject({ ok: false, error: closedForBotsText(threadId) });
    // A closed overview thread is read-only too.
    closeThread(w.host, w.records, w.room, "thread-b", null, OWNER_ACTOR);
    expect(roomThreadWritable(w.records, { threadId: "thread-b", title: "Second" })).toMatchObject({ ok: false, error: closedForBotsText("Second") });
    reopenThread(w.host, w.records, w.room, threadId, OWNER_ACTOR);
    expect(roomThreadWritable(w.records, thread)).toEqual({ ok: true });
    // Task threads off: every thread is open, as before.
    expect(roomThreadWritable(null, { threadId: "thread-b" })).toEqual({ ok: true });
    // A record that cannot be read refuses with the store's error.
    const broken: RoomThreads = { ...w.records, get: () => { throw new Error("database is locked"); } };
    expect(roomThreadWritable(broken, thread)).toEqual({ ok: false, status: 503,
      error: 'Hattera could not read whether the thread "Export" is closed (database is locked), so nothing was written.' });
  });

  it("closing cancels the requests queued in the thread, telling each requester why, and says how many", () => {
    const w = world();
    const { threadId } = createThread(w.host, w.records, w.room, { kind: "task", title: "Export", card: checkCard("task", CARD) }, OWNER_ACTOR);
    w.queued.set(threadId, 2);
    closeThread(w.host, w.records, w.room, threadId, "parked", OWNER_ACTOR);
    expect(w.cancelled).toEqual([[threadId, closedBeforeStartText("Export")]]);
    expect(closedBeforeStartText("Export")).toBe('The thread "Export" was closed before this request started, so it was cancelled. The owner can reopen it.');
    expect(w.lines.at(-1)).toEqual([threadId, "Thread closed: parked; 2 queued requests cancelled", OWNER_ACTOR]);
    // A live run still refuses the close, and cancels nothing.
    reopenThread(w.host, w.records, w.room, threadId, OWNER_ACTOR);
    w.queued.set(threadId, 1);
    w.working.add(threadId);
    expect(() => closeThread(w.host, w.records, w.room, threadId, null, OWNER_ACTOR)).toThrow(/stop the turn first/);
    expect(w.queued.get(threadId)).toBe(1);
    w.working.delete(threadId);
    closeThread(w.host, w.records, w.room, threadId, null, OWNER_ACTOR);
    expect(w.lines.at(-1)).toEqual([threadId, "Thread closed; 1 queued request cancelled", OWNER_ACTOR]);
  });
});
