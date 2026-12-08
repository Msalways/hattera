// A4, end to end, on the real harness with the routing spine and
// features.taskThreads on and a gated fake engine: deleting a room removes
// its thread records and discussions from hattera.db and keeps its asks
// (append-only history); the delete still refuses while a thread works.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: [] };

let h: SpineHarness;

beforeAll(async () => {
  h = await startSpineHarness({ prefix: "omb-room-housekeeping-", seededInstances: 1, instances: () => ({}), features: { taskThreads: true } });
}, 90_000);

afterAll(async () => {
  await h?.stop();
});

/** A room of two bots with an overview thread and a task thread. */
async function fixtureRoom(names: [string, string]) {
  const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated" && entry.status === "in_pool").model as string;
  const alpha = await h.createBot(names[0], "gated", model);
  const bravo = await h.createBot(names[1], "gated", model);
  const created = await h.api("POST", "/api/groups", {
    name: "Feature room", memberIds: [alpha.id, bravo.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const groupId = created.body.group.id as string;
  const overview = created.body.group.threadId as string;
  const task = await h.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: CARD });
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  return { groupId, alpha, bravo, overview, task: task.body.thread.threadId as string };
}

/** hattera.db, writable, for rows the test plants beside the server's. */
const writable = () => new DatabaseSync(join(h.home, ".openmausbot", "hattera.db"), { timeout: 5_000 });

posixOnly("deleting a room (A4)", () => {
  it("removes its room_threads and room_discussions rows, keeps its room_asks rows, and still refuses while a thread works", async () => {
    const room = await fixtureRoom(["Alpha", "Bravo"]);
    const other = await fixtureRoom(["Charlie", "Delta"]);
    // The overview gets a row too once closed; a discussion and an ask in the task thread.
    expect((await h.api("POST", `/api/routing/rooms/${room.groupId}/threads/${room.overview}/close`, {})).status).toBe(200);
    const db = writable();
    try {
      for (const threadId of [room.task, other.task]) {
        db.prepare("INSERT INTO room_discussions (id, thread_id, opened_at, budget, rounds_used, status) VALUES (?, ?, 1, 3, 0, 'open')").run(`d-${threadId}`, threadId);
      }
      db.prepare(`INSERT INTO room_asks (node_id, ask_id, group_id, thread_id, bot_id, asked_by, selection_json, selection_source, created_at)
        VALUES ('node-1', 'ask-1', ?, ?, ?, ?, '{"instanceId":"gated","model":"m"}', 'lead', 1)`).run(room.groupId, room.task, room.bravo.id, room.alpha.id);
    } finally {
      db.close();
    }
    expect(h.query("SELECT thread_id FROM room_threads WHERE group_id = ? ORDER BY thread_id", room.groupId).map((row) => row.thread_id)).toEqual([room.overview, room.task].sort());

    // A working thread: the delete is refused and nothing is removed.
    rmSync(join(h.gates, `${room.task}.gate`), { force: true });
    const sent = await h.api("POST", `/api/groups/${room.groupId}/messages`, { text: "@Alpha start on the export", threadId: room.task });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    await expect.poll(() => h.query("SELECT status FROM runs WHERE kind = 'room_turn' AND thread_id = ?", room.task).map((run) => run.status), { timeout: 20_000 }).toEqual(["running"]);
    const busy = await h.api("DELETE", `/api/groups/${room.groupId}`);
    expect(busy.status).toBe(409);
    expect(h.query("SELECT thread_id FROM room_threads WHERE group_id = ?", room.groupId)).toHaveLength(2);
    h.release(room.task);
    h.release("peer");
    await expect.poll(async () => (await h.api("DELETE", `/api/groups/${room.groupId}`)).status, { timeout: 20_000 }).toBe(200);

    expect(h.query("SELECT thread_id FROM room_threads WHERE group_id = ?", room.groupId)).toEqual([]);
    expect(h.query("SELECT thread_id FROM room_discussions WHERE thread_id IN (?, ?)", room.overview, room.task)).toEqual([]);
    expect(h.query("SELECT node_id, group_id FROM room_asks")).toEqual([{ node_id: "node-1", group_id: room.groupId }]);
    // The other room keeps its rows.
    expect(h.query("SELECT thread_id FROM room_threads WHERE group_id = ?", other.groupId)).toEqual([{ thread_id: other.task }]);
    expect(h.query("SELECT thread_id FROM room_discussions WHERE thread_id = ?", other.task)).toEqual([{ thread_id: other.task }]);
  }, 120_000);
});
