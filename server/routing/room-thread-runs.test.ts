// 1b-07: runs delegated from a room thread over a real hattera.db. A run is
// linked to its thread and a recovery's next run is found through its root;
// who may delegate from a room; the result card a run's end posts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { checkDelegateSource, createRoomThreadRuns, runCardOf, startLine, type DelegateSourceInput } from "./room-thread-runs.ts";
import { createRoomThreads, type RoomInfo } from "./room-threads.ts";
import { createRunStore, type NewRun } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function world() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-thread-runs-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, runs: createRunStore(hdb), links: createRoomThreadRuns(hdb.db, () => 1_000), records: createRoomThreads(hdb.db) };
}

// Neutral placeholders: routing code and its tests name no real engine.
const selection = { instanceId: "instance-a", model: "model-y", effort: "high" } as const;
const delegation = (threadId: string): NewRun => ({ kind: "delegation", requested: selection, selectionSource: "lead", botId: "bot-worker", threadId, sessionKey: threadId });

describe("room thread runs (1b-07)", () => {
  it("links a run to its room thread; a recovery's next run is found through its root; a run from a one-to-one conversation has no thread", () => {
    const { runs, links, hdb } = world();
    const first = runs.create(delegation("worker-1"));
    links.link("room-thread", first.id);
    expect(hdb.db.prepare("SELECT run_id, thread_id, linked_at FROM room_thread_runs").all()).toEqual([{ run_id: first.id, thread_id: "room-thread", linked_at: 1_000 }]);
    expect(links.threadOf(first)).toBe("room-thread");
    runs.transition(first.id, "running");
    runs.transition(first.id, "failed", { failureClass: "unknown_model" });
    const next = runs.retryWith(first.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery", threadId: "worker-2", sessionKey: "worker-2" });
    expect(next.rootRunId).toBe(first.id);
    expect(links.threadOf(next)).toBe("room-thread");
    const direct = runs.create(delegation("worker-3"));
    expect(links.threadOf(direct)).toBeNull();
    // A run is linked once; the link needs a real run.
    expect(() => links.link("other-thread", first.id)).toThrow();
    expect(() => links.link("room-thread", "no-such-run")).toThrow();
    // The thread deleted from its room takes its links along, not the runs.
    links.forget("room-thread");
    expect(links.threadOf(first)).toBeNull();
    expect(runs.get(first.id)?.status).toBe("failed");
  });

  it("lets only the room's lead delegate, and only from an open thread that is not the overview, with messages that name task threads", () => {
    const { records } = world();
    const room: RoomInfo = { id: "room-1", memberIds: ["bot-lead", "bot-b"], tasks: [{ threadId: "overview", title: "General" }, { threadId: "task", title: "Export" }] };
    records.insert({ threadId: "task", groupId: room.id, kind: "task", card: { brief: "b", doneCheck: "d", openQuestions: [] }, createdBy: "owner" });
    records.insert({ threadId: "question", groupId: room.id, kind: "question", card: null, createdBy: "owner" });
    const base: DelegateSourceInput = { group: true, records, room, leadBots: () => ["bot-lead"], botId: "bot-lead", threadId: "task" };

    expect(checkDelegateSource({ ...base, group: false, records: null, room: null })).toEqual({ ok: true, roomThreadId: null });
    expect(checkDelegateSource(base)).toEqual({ ok: true, roomThreadId: "task" });
    expect(checkDelegateSource({ ...base, threadId: "question" })).toEqual({ ok: true, roomThreadId: "question" });
    const refused = (input: Partial<DelegateSourceInput>) => {
      const checked = checkDelegateSource({ ...base, ...input });
      if (checked.ok) throw new Error("expected a refusal");
      return checked.error;
    };
    expect(refused({ threadId: "overview" })).toBe("delegate from a room works only in a task thread, not in the room's overview thread. Open a task thread with create_room_thread and delegate from there.");
    expect(refused({ botId: "bot-b" })).toMatch(/^Only the room's lead .* only from a task thread/);
    expect(refused({ leadBots: () => ["bot-elsewhere", "bot-b"], botId: "bot-elsewhere" })).toMatch(/^Only the room's lead/);
    expect(refused({ records: null })).toMatch(/task threads are off \(features\.taskThreads\)/);
    expect(refused({ room: null })).toMatch(/a room's task thread, not from a bot-to-bot channel/);
    records.close("task", room.id, "owner", null);
    expect(refused({})).toBe("This task thread is closed; delegate works only from an open task thread. Ask the owner to reopen it.");
    expect(() => checkDelegateSource({ ...base, threadId: "question", leadBots: () => { throw new Error("roles unreadable"); } })).toThrow("roles unreadable");
  });

  it("writes the card from the ended run: the worker's result, the models, the blockers; a run that never reported shows why it ended", () => {
    const { runs } = world();
    expect(startLine("Builder", "R1")).toBe("Builder took run R1 on its own thread");
    const done = runs.create(delegation("worker-1"));
    expect(() => runCardOf(done, "report", null)).toThrow(/has not ended/);
    runs.transition(done.id, "running");
    runs.recordActual(done.id, { actualModel: "model-y", actualSource: "engine_reported" });
    const result = { status: "blocked", summary: "Waiting on the API key.", truncated: true, artifacts: [], openQuestions: ["Which key?"], proposedSplit: [] };
    const blocked = runs.transition(done.id, "failed", { failureClass: "worker_blocked", reason: "the worker reported blocked", result });
    expect(runCardOf(blocked, "the lead's report", "the worker reported blocked")).toEqual({
      runId: done.id, runStatus: "failed", outcome: "blocked", failureClass: "worker_blocked", summary: "Waiting on the API key.", truncated: true,
      requested: selection, actualModel: "model-y", blockers: ["Which key?"], report: "the lead's report",
    });

    const engine = runs.create(delegation("worker-2"));
    runs.transition(engine.id, "running");
    const failed = runs.transition(engine.id, "failed", { failureClass: "auth", reason: "signed out" });
    expect(runCardOf(failed, "report", "signed out")).toMatchObject({ outcome: null, failureClass: "auth", summary: "", actualModel: null, blockers: ["signed out"] });
    const cancelled = runs.transition(runs.create(delegation("worker-3")).id, "cancelled", { reason: "handoff expired" });
    expect(runCardOf(cancelled, "report", "handoff expired")).toMatchObject({ runStatus: "cancelled", outcome: null, blockers: ["handoff expired"] });
  });
});
