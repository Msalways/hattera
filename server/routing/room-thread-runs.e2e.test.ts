// 1b-07 acceptance, end to end: the lead's `delegate` from a room task
// thread on the real harness with the routing spine and features.taskThreads
// on, and the gated fake Claude (each turn held until the test writes its
// gate, keyed by thread).
//
// The return-path question of the plan (does a delegated result reach a room
// turn?) is settled here: it does not. A run delegated from a room thread
// never wakes the lead; before 1b-07 its result landed as a plain reply line
// in the source thread and was mirrored, with the brief, into the room's
// shown thread. Now the task thread gets one start line and one result card,
// nothing is mirrored, and the lead reads the card in its next turn there.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const BRIEF = { goal: "Add the export button", scope_in: "src/export.ts", done_check: "pnpm test passes" };
let on: SpineHarness;

beforeAll(async () => {
  on = await startSpineHarness({ prefix: "omb-room-thread-runs-", seededInstances: 1, instances: () => ({}), features: { taskThreads: true } });
}, 90_000);

afterAll(async () => {
  await on?.stop();
});

const models = async () => ((await on.pool()).entries as any[]).filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool").map((entry) => entry.model as string);

/** A room of Lead and Builder, Lead bound to the lead role, with a task thread; the overview stays shown. */
async function fixtureRoom() {
  const [home, worker] = await models();
  const lead = await on.createBot("Lead", "gated", home!);
  const builder = await on.createBot("Builder", "gated", home!);
  const created = await on.api("POST", "/api/groups", {
    name: "Feature room", memberIds: [lead.id, builder.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const groupId = created.body.group.id as string;
  const overview = created.body.group.threadId as string;
  const bound = await on.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }] });
  expect(bound.status, JSON.stringify(bound.body)).toBe(200);
  const task = await on.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: { brief: "Add export", doneCheck: "pnpm test passes" } });
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  return { groupId, overview, taskThread: task.body.thread.threadId as string, lead, builder, selection: { instance_id: "gated", model: worker ?? home! } };
}

/** A room turn of `name` held open in the thread; its agents proxy is that bot's tools. */
async function holdRoomTurn(groupId: string, threadId: string, name: string) {
  await expect.poll(async () => ((await on.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId)?.tasks
    .find((task: any) => task.threadId === threadId)?.working, { timeout: 20_000 }).toBeFalsy();
  rmSync(join(on.gates, `${threadId}.gate`), { force: true });
  rmSync(join(on.gates, `${threadId}.json`), { force: true });
  const sent = await on.api("POST", `/api/groups/${groupId}/messages`, { text: `@${name} plan the work`, threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  await expect.poll(() => on.dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 20_000 }).toBeTruthy();
}

const threadIdIn = (text: string) => /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "";
const runIdIn = (text: string) => /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "";
const promptsOf = (key: string): string => {
  try {
    return readFileSync(join(on.gates, `${key}.prompts.jsonl`), "utf8");
  } catch {
    return "";
  }
};

/** Delegate from the held lead turn, end that turn, and wait for the worker's turn. */
async function delegateAndStart(room: Awaited<ReturnType<typeof fixtureRoom>>, title: string) {
  await holdRoomTurn(room.groupId, room.taskThread, "Lead");
  const delegated = await on.proxyCall(room.taskThread, "delegate", { bot_id: room.builder.id, title, brief: BRIEF, selection: room.selection });
  expect(delegated.isError, delegated.text).toBe(false);
  expect(delegated.text).toContain("its result card is posted in this thread");
  const workerThread = threadIdIn(delegated.text);
  const runId = runIdIn(delegated.text);
  on.release(room.taskThread);
  await expect.poll(async () => (await on.taskOf(room.builder.id, workerThread))?.busy, { timeout: 20_000 }).toBe(true);
  return { workerThread, runId };
}

posixOnly("delegate from a room task thread (1b-07)", () => {
  it("links the run to the task thread with one start line, and its end posts one result card the lead reads there; nothing reaches another thread", async () => {
    const room = await fixtureRoom();
    const roomTurnsBefore = on.query("SELECT id FROM runs WHERE kind = 'room_turn'").length;
    const { workerThread, runId } = await delegateAndStart(room, "Export button");

    // A worker thread exists on Builder, and its run is linked to the task thread.
    expect((await on.taskOf(room.builder.id, workerThread))?.title).toBe("Export button");
    expect(on.query("SELECT thread_id FROM runs WHERE id = ?", runId)).toEqual([{ thread_id: workerThread }]);
    expect(on.query("SELECT run_id, thread_id FROM room_thread_runs")).toEqual([{ run_id: runId, thread_id: room.taskThread }]);
    const startLines = (await on.messages(room.taskThread)).filter((message) => message.threadRef?.threadId === workerThread);
    expect(startLines.map((message) => [message.kind, message.tool?.name, message.from?.name])).toEqual([["activity", `Builder took run ${runId} on its own thread`, "Lead"]]);

    // The worker works and submits done; its own words stay in its thread.
    const submitted = await on.proxyCall(workerThread, "submit_result", { status: "done", summary: "Built the export button.", open_questions: ["CSV only?"] });
    expect(submitted.isError, submitted.text).toBe(false);
    on.release(workerThread);
    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId), { timeout: 20_000 }).toEqual([{ status: "succeeded" }]);
    const cards = async () => (await on.messages(room.taskThread)).filter((message) => message.runCard);
    await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(1);
    const [card] = await cards();
    const model = room.selection.model;
    expect(card.threadRef).toMatchObject({ botId: room.builder.id, threadId: workerThread });
    expect(card.runCard).toMatchObject({
      runId, runStatus: "succeeded", outcome: "done", summary: "Built the export button.", truncated: false,
      requested: { instanceId: "gated", model }, actualModel: model, blockers: ["CSV only?"], failureClass: null,
    });
    expect(card.runCard.report).toContain(`[run id: ${runId}]`);

    // No transcript line in the task thread: the start line, the card and
    // the lead's own turn only. Nothing was mirrored into the shown overview.
    expect((await on.messages(workerThread)).some((message) => message.kind === "text" && message.role === "bot")).toBe(true);
    const taskLines = await on.messages(room.taskThread);
    expect(taskLines.some((message) => (message.text ?? "").includes(`[Delegated run ${runId}`))).toBe(false);
    expect(taskLines.filter((message) => message.from?.botId === room.builder.id).map((message) => message.id)).toEqual([card.id]);
    expect(taskLines.some((message) => (message.text ?? "").includes("replied to the delegated task"))).toBe(false);
    expect(taskLines.some((message) => message.tool?.name?.startsWith("Messaged @"))).toBe(false);
    expect((await on.messages(room.overview)).filter((message) => message.role === "bot")).toEqual([]);

    // The return path does not reach a room turn: the lead is not woken.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(on.query("SELECT id FROM runs WHERE kind = 'room_turn'")).toHaveLength(roomTurnsBefore + 1);
    // The lead's next turn in the thread reads the card's report.
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    await expect.poll(() => promptsOf(room.taskThread).includes(`[run id: ${runId}]`), { timeout: 20_000 }).toBe(true);
    on.release(room.taskThread);
  }, 120_000);

  it("a worker that reports too_big: the card shows it, and the lead reads the re-split hint", async () => {
    const room = await fixtureRoom();
    const { workerThread, runId } = await delegateAndStart(room, "Whole export");
    const submitted = await on.proxyCall(workerThread, "submit_result", {
      status: "too_big", summary: "Three formats in one run is too much.", proposed_split: [{ title: "CSV", goal: "CSV export" }, { title: "JSON", goal: "JSON export" }],
    });
    expect(submitted.isError, submitted.text).toBe(false);
    on.release(workerThread);
    const cards = async () => (await on.messages(room.taskThread)).filter((message) => message.runCard);
    await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(1);
    const [card] = await cards();
    expect(card.runCard).toMatchObject({ runId, runStatus: "failed", outcome: "too_big", summary: "Three formats in one run is too much." });
    expect(card.tool).toMatchObject({ name: `Builder: run ${runId} too_big`, ok: false });
    expect(card.runCard.report).toContain(`hint: re-split the task or sharpen the brief, then delegate again with previous_run ${runId}.`);
    expect(card.runCard.report).toContain("proposed split: 1. CSV: CSV export 2. JSON: JSON export");
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    await expect.poll(() => promptsOf(room.taskThread).includes(`delegate again with previous_run ${runId}`), { timeout: 20_000 }).toBe(true);
    on.release(room.taskThread);
  }, 120_000);

  it("a run whose handoff is dropped before it starts (the owner stops the lead's turn) still posts its card", async () => {
    const room = await fixtureRoom();
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    const delegated = await on.proxyCall(room.taskThread, "delegate", { bot_id: room.builder.id, title: "Export button", brief: BRIEF, selection: room.selection });
    expect(delegated.isError, delegated.text).toBe(false);
    const runId = runIdIn(delegated.text);
    expect((await on.api("POST", `/api/groups/${room.groupId}/interrupt`, { threadId: room.taskThread })).status).toBe(200);
    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId), { timeout: 20_000 }).toEqual([{ status: "cancelled" }]);
    const cards = async () => (await on.messages(room.taskThread)).filter((message) => message.runCard);
    await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(1);
    const [card] = await cards();
    expect(card.runCard).toMatchObject({ runId, runStatus: "cancelled", outcome: null, summary: "" });
    expect(card.runCard.blockers).toHaveLength(1);
    expect(card.runCard.report).toContain(`Delegated run cancelled before it started [run id: ${runId}]`);
    on.release(room.taskThread);
  }, 120_000);

  it("refuses delegate from the overview thread and from a member who is not the lead, naming task threads", async () => {
    const room = await fixtureRoom();
    await holdRoomTurn(room.groupId, room.overview, "Lead");
    const fromOverview = await on.proxyCall(room.overview, "delegate", { bot_id: room.builder.id, title: "Export", brief: BRIEF, selection: room.selection });
    expect(fromOverview).toEqual({ isError: true, text: "Couldn't delegate that: delegate from a room works only in a task thread, not in the room's overview thread. Open a task thread with create_room_thread and delegate from there." });
    on.release(room.overview);

    await holdRoomTurn(room.groupId, room.taskThread, "Builder");
    const notLead = await on.proxyCall(room.taskThread, "delegate", { bot_id: room.lead.id, title: "Export", brief: BRIEF, selection: room.selection });
    expect(notLead).toEqual({ isError: true, text: "Couldn't delegate that: Only the room's lead (a member bound to the lead role) can delegate from a room, and only from a task thread. Use coordinate_bots to ask the lead." });
    on.release(room.taskThread);
    expect(on.query("SELECT id FROM runs WHERE kind = 'delegation' AND bot_id IN (?, ?)", room.builder.id, room.lead.id)).toEqual([]);
    expect(on.query("SELECT run_id FROM room_thread_runs WHERE thread_id IN (?, ?)", room.overview, room.taskThread)).toEqual([]);
  }, 120_000);
});
