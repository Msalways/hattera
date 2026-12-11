// 1b-05 unit tests: the discussion budget over a real hattera.db. A lead's
// accepted ask opens a discussion; a round counts once an asked bot ran; the
// 4th ask is refused (asks still out count too, an ask whose bots never
// started does not); close_discussion decides or asks the owner; the owner's
// grant adds 3 rounds; a new ask after a decision opens a fresh discussion.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { DiscussionMark } from "../../shared/routing.ts";
import {
  BUDGET_SPENT_LINE, closeDiscussion, createRoomDiscussions, decisionsOf, threadDecisionsFrom, discussionState, grantRounds, type DiscussionHost, type RoomDiscussions,
} from "./discussions.ts";
import { createModelChangeLedger } from "./model-changes.ts";
import { createRoomAsks, leadAskOf, type RoomAsks } from "./room-asks.ts";
import { createRoomThreads, RoomThreadError, withRoomThreadFields, type RoomInfo, type RoomThreadHost, type RoomThreads } from "./room-threads.ts";
import { createRoomTurns, type RoomTurns } from "./room-turns.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { createRunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const SELECTION = { instanceId: "engine-a", model: "mid-a" };
const CARD = { brief: "Pick the export format", doneCheck: "", openQuestions: [] };

function open() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-discussions-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const now = { at: 1_000 };
  const clock = () => now.at;
  const runs = createRunStore(hdb);
  const asks: RoomAsks = createRoomAsks(hdb.db, createRouteDecisionStore(hdb), clock);
  const turns: RoomTurns = createRoomTurns({ db: hdb.db, runs, ledger: createModelChangeLedger(hdb), askStarted: (nodeId, runId) => asks.noteStarted(nodeId, runId) });
  const discussions: RoomDiscussions = createRoomDiscussions(hdb.db, asks, clock);
  const records: RoomThreads = createRoomThreads(hdb.db, clock);
  records.insert({ threadId: "thread-t", groupId: "room-1", kind: "decision", card: CARD, createdBy: "owner" });
  let nodes = 0;
  const live = new Set<string>();
  /** The lead asks: the gate, then the rows (as the coordinate_bots handler does). */
  const askNow = (bots = ["builder"]) => {
    const refusal = discussions.askRefusal("thread-t", (id) => live.has(id));
    if (refusal) return { refusal, nodeIds: [] as string[] };
    discussions.noteAsk("thread-t");
    const askId = `ask-${++nodes}`;
    const nodeIds = bots.map((botId) => {
      const nodeId = `${askId}-${botId}`;
      asks.record({ nodeId, askId, groupId: "room-1", threadId: "thread-t", botId, askedBy: "lead", selection: SELECTION, selectionSource: "lead", reason: null }, null);
      live.add(nodeId);
      return nodeId;
    });
    return { refusal: null, nodeIds };
  };
  /** The asked bot's turn starts (its run notes the ask), then it settles. */
  const run = (nodeId: string) => {
    const ask = asks.get(nodeId)!;
    turns.start("thread-t", ask.botId, turns.plan("thread-t", ask.botId, { kind: "bot_default", selection: SELECTION }, leadAskOf(ask)));
    live.delete(nodeId);
  };
  const fail = (nodeId: string) => live.delete(nodeId);
  return { hdb, now, asks, discussions, records, askNow, run, fail, live };
}

describe("the discussion store (1b-05)", () => {
  it("an accepted ask opens one discussion with budget 3; a thread holds one open or waiting at a time", () => {
    const w = open();
    expect(w.discussions.current("thread-t")).toBeNull();
    w.askNow();
    expect(w.discussions.current("thread-t")).toMatchObject({ threadId: "thread-t", budget: 3, roundsUsed: 0, status: "open", openedAt: 1_000 });
    w.askNow();
    expect(w.hdb.db.prepare("SELECT COUNT(*) AS n FROM room_discussions").get()).toEqual({ n: 1 });
    expect(() => w.hdb.db.prepare("INSERT INTO room_discussions (id, thread_id, opened_at, budget, status) VALUES ('x', 'thread-t', 1, 3, 'waiting_owner')").run())
      .toThrow(/UNIQUE/);
  });

  it("three rounds run: the 4th ask is refused with the budget line; a round counts once however many bots ran", () => {
    const w = open();
    for (let round = 0; round < 3; round += 1) {
      const { refusal, nodeIds } = w.askNow(["builder", "critic"]);
      expect(refusal).toBeNull();
      for (const nodeId of nodeIds) w.run(nodeId);
    }
    expect(w.discussions.current("thread-t")).toMatchObject({ roundsUsed: 3, budget: 3 });
    expect(w.askNow().refusal).toBe(BUDGET_SPENT_LINE);
    expect(w.hdb.db.prepare("SELECT COUNT(DISTINCT ask_id) AS n FROM room_asks").get()).toEqual({ n: 3 });
  });

  it("an ask whose bots all failed to start does not count; asks still out hold their round", () => {
    const w = open();
    const failed = w.askNow();
    w.fail(failed.nodeIds[0]!);
    expect(w.discussions.current("thread-t")!.roundsUsed).toBe(0);
    // Three asks still out: the ceiling holds before any of them starts.
    const out = [w.askNow(), w.askNow(), w.askNow()];
    expect(out.map((ask) => ask.refusal)).toEqual([null, null, null]);
    expect(w.askNow().refusal).toBe(BUDGET_SPENT_LINE);
    // One of them never starts: its round is free again.
    w.fail(out[2]!.nodeIds[0]!);
    w.run(out[0]!.nodeIds[0]!);
    expect(w.discussions.current("thread-t")!.roundsUsed).toBe(1);
    expect(w.askNow().refusal).toBeNull();
  });

  it("decided: the row keeps the outcome, the thread lists the decision, and the next ask opens a fresh discussion with budget 3", () => {
    const w = open();
    for (let round = 0; round < 3; round += 1) w.run(w.askNow().nodeIds[0]!);
    w.now.at = 5_000;
    const decided = w.discussions.close("thread-t", "decided", "CSV first.", "lead", "msg-1");
    expect(decided).toMatchObject({ status: "decided", roundsUsed: 3, outcomeText: "CSV first.", outcomeBy: "lead", outcomeAt: 5_000, outcomeMessageId: "msg-1" });
    expect(w.discussions.current("thread-t")).toBeNull();
    expect(w.discussions.decisions("thread-t")).toEqual([{ discussionId: decided.id, text: "CSV first.", by: "lead", at: 5_000, messageId: "msg-1" }]);
    expect(decisionsOf(w.discussions, "thread-t")).toHaveLength(1);
    expect(decisionsOf(null, "thread-t")).toEqual([]);

    w.now.at = 6_000;
    expect(w.askNow().refusal).toBeNull();
    const fresh = w.discussions.current("thread-t")!;
    expect(fresh).toMatchObject({ budget: 3, roundsUsed: 0, status: "open", openedAt: 6_000 });
    expect(fresh.id).not.toBe(decided.id);
  });

  it("the speaker context reads the stored decisions, oldest first; an off store gives none; a failing store throws", () => {
    const w = open();
    w.run(w.askNow().nodeIds[0]!);
    w.now.at = 5_000;
    w.discussions.close("thread-t", "decided", "CSV first.", "lead", "msg-1");
    w.now.at = 6_000;
    w.run(w.askNow().nodeIds[0]!);
    w.now.at = 7_000;
    w.discussions.close("thread-t", "decided", "Then JSON.", "lead", "msg-2");
    let store: RoomDiscussions | null = w.discussions;
    const reader = threadDecisionsFrom(() => store);
    expect(reader.decided("thread-t")).toEqual([{ decidedAt: 5_000, decision: "CSV first." }, { decidedAt: 7_000, decision: "Then JSON." }]);
    expect(reader.decided("other-thread")).toEqual([]);
    store = null;
    expect(reader.decided("thread-t")).toEqual([]);
    store = { ...w.discussions, decisions: () => { throw new Error("disk gone"); } };
    expect(() => reader.decided("thread-t")).toThrow(/disk gone/);
  });

  it("ask_owner waits for the owner; the owner's grant adds 3 rounds and opens it again", () => {
    const w = open();
    for (let round = 0; round < 3; round += 1) w.run(w.askNow().nodeIds[0]!);
    const waiting = w.discussions.close("thread-t", "ask_owner", "CSV or JSON?", "lead", "msg-q");
    expect(waiting).toMatchObject({ status: "waiting_owner", outcomeText: "CSV or JSON?", roundsUsed: 3 });
    expect(discussionState(w.discussions.current("thread-t"))).toEqual({ discussionId: waiting.id, status: "waiting_owner", roundsUsed: 3, budget: 3 });
    expect(w.askNow().refusal).toBe(BUDGET_SPENT_LINE);
    expect(w.discussions.decisions("thread-t")).toEqual([]);
    expect(w.discussions.waitingOwner().map((discussion) => discussion.id)).toEqual([waiting.id]);

    const granted = w.discussions.grant("thread-t", 3);
    expect(granted).toMatchObject({ id: waiting.id, status: "open", budget: 6, roundsUsed: 3 });
    // needs-you: the discussion moved on, so nothing waits for the owner
    expect(w.discussions.waitingOwner()).toEqual([]);
    for (let round = 0; round < 3; round += 1) {
      const { refusal, nodeIds } = w.askNow();
      expect(refusal).toBeNull();
      w.run(nodeIds[0]!);
    }
    expect(w.askNow().refusal).toBe(BUDGET_SPENT_LINE);
  });

  it("refuses a grant with no open discussion", () => {
    const w = open();
    expect(() => w.discussions.grant("thread-t", 3)).toThrow(RoomThreadError);
  });

  it("the room's wire tasks carry a live discussion, never on an overview", () => {
    const w = open();
    w.run(w.askNow().nodeIds[0]!);
    const tasks = [{ threadId: "thread-t", title: "Formats" }, { threadId: "thread-o", title: "General" }];
    const fields = withRoomThreadFields(w.records, "room-1", tasks, (threadId) => discussionState(w.discussions.current(threadId))).tasks;
    expect(fields[0]).toMatchObject({ kind: "decision", discussion: { status: "open", roundsUsed: 1, budget: 3 } });
    expect(fields[1]).not.toHaveProperty("discussion");
  });
});

describe("the discussion flows (1b-05)", () => {
  function flows() {
    const w = open();
    w.records.insert({ threadId: "thread-closed", groupId: "room-1", kind: "task", card: { ...CARD, doneCheck: "done" }, createdBy: "owner" });
    w.records.close("thread-closed", "room-1", "owner", null);
    const room: RoomInfo = { id: "room-1", memberIds: ["lead", "builder"], tasks: [
      { threadId: "thread-t", title: "Formats" }, { threadId: "thread-o", title: "General" }, { threadId: "thread-closed", title: "Old" },
    ] };
    const lines: Array<[string, string, string]> = [];
    const posted: Array<{ threadId: string; botId: string; text: string; mark: DiscussionMark }> = [];
    const notified: Array<[string, string, string, string]> = [];
    let store: RoomDiscussions | null = w.discussions;
    const threads: RoomThreadHost = {
      records: () => w.records, room: () => room, roomOfThread: () => room, createTask: () => null, removeTask: () => {}, working: () => false, cancelQueued: () => 0,
      postActivity: (threadId, text, by) => lines.push([threadId, text, by]), changed: () => {},
    };
    const host: DiscussionHost = {
      discussions: () => store,
      postOutcome: (threadId, botId, text, mark) => { posted.push({ threadId, botId, text, mark }); return `msg-${posted.length}`; },
      notifyOwner: (groupId, threadId, botId, text) => notified.push([groupId, threadId, botId, text]),
    };
    return { ...w, room, lines, posted, notified, threads, host, setStore: (next: RoomDiscussions | null) => { store = next; } };
  }

  it("decided: one message from the lead with the decision mark, stored, no notification", () => {
    const f = flows();
    f.run(f.askNow().nodeIds[0]!);
    const decided = closeDiscussion(f.threads, f.host, f.records, f.room, "thread-t", "decided", "CSV first.", "lead");
    expect(f.posted).toEqual([{ threadId: "thread-t", botId: "lead", text: "CSV first.", mark: { discussionId: decided.id, outcome: "decided" } }]);
    expect(decided).toMatchObject({ status: "decided", outcomeMessageId: "msg-1" });
    expect(f.notified).toEqual([]);
  });

  it("ask_owner: the question posted, one notification, waiting_owner; with no discussion open one is opened for it", () => {
    const f = flows();
    const waiting = closeDiscussion(f.threads, f.host, f.records, f.room, "thread-t", "ask_owner", "CSV or JSON?", "lead");
    expect(waiting).toMatchObject({ status: "waiting_owner", roundsUsed: 0, budget: 3 });
    expect(f.posted.map((post) => post.mark)).toEqual([{ discussionId: waiting.id, outcome: "ask_owner" }]);
    expect(f.notified).toEqual([["room-1", "thread-t", "lead", "CSV or JSON?"]]);
  });

  it("refuses an overview, a closed thread, a thread of another room, and a store that is off", () => {
    const f = flows();
    const refused = (threadId: string) => {
      try {
        closeDiscussion(f.threads, f.host, f.records, f.room, threadId, "decided", "x", "lead");
      } catch (error) {
        return error instanceof RoomThreadError ? error.status : error;
      }
      return "accepted";
    };
    expect(refused("thread-o")).toBe(409);
    expect(refused("thread-closed")).toBe(409);
    expect(refused("thread-elsewhere")).toBe(404);
    f.setStore(null);
    expect(refused("thread-t")).toBe(409);
    expect(f.posted).toEqual([]);
  });

  it("a store that fails after the post says so in the thread and to the lead", () => {
    const f = flows();
    f.setStore({ ...f.discussions, close: () => { throw new Error("disk full"); } });
    expect(() => closeDiscussion(f.threads, f.host, f.records, f.room, "thread-t", "decided", "CSV first.", "lead")).toThrow(/could not be stored: disk full/);
    expect(f.lines).toEqual([["thread-t", "The decision above could not be stored: disk full", "lead"]]);
  });

  it("the owner's grant: 3 more rounds and one activity line", () => {
    const f = flows();
    for (let round = 0; round < 3; round += 1) f.run(f.askNow().nodeIds[0]!);
    const granted = grantRounds(f.threads, f.host, f.records, f.room, "thread-t");
    expect(granted).toMatchObject({ budget: 6, roundsUsed: 3, status: "open" });
    expect(f.lines).toEqual([["thread-t", "Owner granted 3 more discussion rounds (3 of 6 used)", "owner"]]);
  });
});
