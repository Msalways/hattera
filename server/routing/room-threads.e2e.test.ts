// Phase 1b acceptance, end to end: room thread records (1b-01) on the real
// harness with the routing spine and features.taskThreads on, and a fake
// engine. A second server with task threads off answers 409 and sends no
// new fields.
//
// Turns on the gated fake Claude are held open until the test writes their
// gate (keyed by the room thread), so "a live run" is observed, not raced.
// Rows are read straight from hattera.db (read-only). Same POSIX gating as
// the other fake-engine e2e tests (shebang scripts).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: ["Which formats?"] };

let on: SpineHarness;
let off: SpineHarness;

beforeAll(async () => {
  [on, off] = await Promise.all([
    startSpineHarness({ prefix: "omb-room-threads-", seededInstances: 1, instances: () => ({}), features: { taskThreads: true } }),
    startSpineHarness({ prefix: "omb-room-threads-off-", seededInstances: 1, instances: () => ({}) }),
  ]);
}, 90_000);

afterAll(async () => {
  await Promise.all([on?.stop(), off?.stop()]);
});

/** A room of two bots with two threads, the second one shown. */
async function fixtureRoom(h: SpineHarness) {
  const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated" && entry.status === "in_pool").model as string;
  const alpha = await h.createBot("Alpha", "gated", model);
  const bravo = await h.createBot("Bravo", "gated", model);
  const created = await h.api("POST", "/api/groups", {
    name: "Feature room", memberIds: [alpha.id, bravo.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const groupId = created.body.group.id as string;
  const second = await h.api("POST", `/api/groups/${groupId}/tasks`, { title: "Second" });
  expect(second.status).toBe(201);
  return { groupId, alpha, bravo, shown: second.body.group.threadId as string };
}
const groupOf = async (h: SpineHarness, groupId: string) => ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);

posixOnly("room thread records (1b-01)", () => {
  it("reports existing threads as open overviews, creates a task thread without moving the owner, edits, closes and reopens", async () => {
    const { groupId, shown } = await fixtureRoom(on);
    const room = await groupOf(on, groupId);
    expect(room.threadId).toBe(shown);
    expect(room.tasks.map((task: any) => [task.kind, task.status, task.hasCard])).toEqual([["overview", "open", false], ["overview", "open", false]]);
    const listed = await on.api("GET", `/api/routing/rooms/${groupId}/threads`);
    expect(listed.body.threads.map((thread: any) => [thread.kind, thread.status, thread.recorded])).toEqual([["overview", "open", false], ["overview", "open", false]]);
    expect(on.query("SELECT * FROM room_threads")).toEqual([]);

    // A task thread with no done check is refused, naming the field; nothing is made.
    const refused = await on.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: { brief: "x" } });
    expect(refused).toEqual({ status: 400, body: { error: "A task thread needs a done check (card.doneCheck).", field: "card.doneCheck" } });
    expect((await groupOf(on, groupId)).tasks).toHaveLength(2);

    const created = await on.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: CARD });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const taskThread = created.body.thread.threadId as string;
    const after = await groupOf(on, groupId);
    expect(after.threadId).toBe(shown);
    expect(after.tasks).toHaveLength(3);
    expect(after.tasks.find((task: any) => task.threadId === taskThread)).toMatchObject({ title: "Export", kind: "task", status: "open", hasCard: true, cardVersion: 1 });
    expect(on.query("SELECT thread_id, group_id, kind, status, card_version, created_by FROM room_threads")).toEqual([
      { thread_id: taskThread, group_id: groupId, kind: "task", status: "open", card_version: 1, created_by: "owner" },
    ]);

    // A card edit bumps the version and adds one activity line.
    const edited = await on.api("PATCH", `/api/routing/rooms/${groupId}/threads/${taskThread}`, { card: { ...CARD, brief: "Add the CSV export button" } });
    expect(edited.body.thread).toMatchObject({ cardVersion: 2, card: { brief: "Add the CSV export button" } });
    expect((await on.messages(taskThread)).map((message) => message.tool?.name)).toEqual(["Card updated (version 2)"]);

    // Close is refused while a room run is live in the thread.
    rmSync(join(on.gates, `${taskThread}.gate`), { force: true });
    const sent = await on.api("POST", `/api/groups/${groupId}/messages`, { text: "@Alpha start on the export", threadId: taskThread });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    await expect.poll(() => on.query("SELECT status FROM runs WHERE kind = 'room_turn' AND thread_id = ?", taskThread).map((run) => run.status), { timeout: 20_000 }).toEqual(["running"]);
    const busy = await on.api("POST", `/api/routing/rooms/${groupId}/threads/${taskThread}/close`, {});
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatch(/stop the turn first/);
    on.release(taskThread);
    on.release("peer");
    await expect.poll(async () => Boolean((await groupOf(on, groupId)).tasks.find((task: any) => task.threadId === taskThread)?.working), { timeout: 20_000 }).toBe(false);

    // Close, then reopen, round-trips.
    const closed = await on.api("POST", `/api/routing/rooms/${groupId}/threads/${taskThread}/close`, { note: "parked" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect((await groupOf(on, groupId)).tasks.find((task: any) => task.threadId === taskThread)).toMatchObject({ status: "closed" });
    const reopened = await on.api("POST", `/api/routing/rooms/${groupId}/threads/${taskThread}/reopen`);
    expect(reopened.body.thread).toMatchObject({ status: "open", cardVersion: 2, closedAt: null });
    expect((await groupOf(on, groupId)).threadId).toBe(shown);

    // Deleting the thread from the room removes its row.
    expect((await on.api("DELETE", `/api/groups/${groupId}/tasks/${taskThread}`)).status).toBe(200);
    expect(on.query("SELECT * FROM room_threads WHERE thread_id = ?", taskThread)).toEqual([]);
  }, 120_000);

  it("with task threads off, the routes answer 409 and the wire group has no new fields", async () => {
    const { groupId } = await fixtureRoom(off);
    const room = await groupOf(off, groupId);
    for (const task of room.tasks) {
      for (const field of ["kind", "status", "hasCard", "cardVersion"]) expect(task).not.toHaveProperty(field);
    }
    expect(room).not.toHaveProperty("roomThreadsError");
    const listed = await off.api("GET", `/api/routing/rooms/${groupId}/threads`);
    expect(listed.status).toBe(409);
    expect(listed.body.error).toMatch(/Task threads are off/);
    expect((await off.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: CARD })).status).toBe(409);
    expect((await groupOf(off, groupId)).tasks).toHaveLength(2);
    expect(off.query("SELECT * FROM room_threads")).toEqual([]);
  }, 60_000);
});
