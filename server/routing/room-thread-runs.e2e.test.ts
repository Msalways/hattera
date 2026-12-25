// 1b-07 acceptance, end to end: the lead's `delegate` from a room task
// thread on the real harness with the routing spine and features.taskThreads
// on, and the gated fake Claude (each turn held until the test writes its
// gate, keyed by thread).
//
// The task thread gets one start line and one result card, nothing is
// mirrored into the room's shown thread, and the card wakes the room's lead
// once in the thread, as a one-to-one lead is woken with its result. A
// handoff dropped because the lead's own turn failed posts its card and wakes
// no one, as in a one-to-one conversation; one the owner stopped with the
// thread is told in one line, by the cancel cascade (P2-13). A recovered run
// (P1-16) wakes the lead once, on its final outcome.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const BRIEF = { goal: "Add the export button", scope_in: "src/export.ts", done_check: "pnpm test passes" };
let on: SpineHarness;

// Worker accounts whose turns fail on a usage limit, switched by files as in
// failures.e2e.test.ts, for the recovery cases (P1-16).
const SWITCHED = ["later", "soon"] as const;
const modeFile = (account: string) => join(on.home, `${account}.mode`);
/** The account's next turns fail on its usage limit, which resets at `resetsAt`. */
const hitLimit = (account: string, resetsAt: number) => {
  writeFileSync(modeFile(account), "usage-limit");
  writeFileSync(join(on.home, `${account}.limit`), JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: Math.ceil(resetsAt / 1000) }));
};

beforeAll(async () => {
  on = await startSpineHarness({
    prefix: "omb-room-thread-runs-",
    seededInstances: 1 + SWITCHED.length,
    features: { taskThreads: true },
    instances: (home) => Object.fromEntries(SWITCHED.map((account) => [account, {
      driver: "claudeAgent",
      displayName: `Switched fixture ${account}`,
      environment: { FAKE_CLAUDE_MODE_FILE: join(home, `${account}.mode`), FAKE_CLAUDE_RATE_LIMIT_FILE: join(home, `${account}.limit`) },
      config: { cli: FAKE_CLAUDE },
    }])),
  });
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
const roomTurnsIn = (threadId: string) => on.query("SELECT bot_id, status FROM runs WHERE kind = 'room_turn' AND thread_id = ? ORDER BY created_at, id", threadId);
/** Nothing runs or waits in the room's thread: no turn, no queued wake. */
const quiet = async (groupId: string, threadId: string) => expect.poll(async () => ((await on.api("GET", "/api/bots?messages=0")).body.groups as any[])
  .find((group) => group.id === groupId)?.tasks.find((task: any) => task.threadId === threadId)?.working, { timeout: 20_000 }).toBeFalsy();
/** The prompt of the latest turn held in `key`. */
const lastPrompt = (key: string): string => promptsOf(key).trim().split("\n").at(-1) ?? "";
const REVIVED = "[A delegated task just completed]";
const FAILED = "[A delegated task failed]";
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

    // The card wakes the lead once in the task thread, and that turn reads
    // the card's report; it is no ask, so it spends no discussion round.
    await expect.poll(() => promptsOf(room.taskThread).includes(REVIVED), { timeout: 20_000 }).toBe(true);
    expect(lastPrompt(room.taskThread)).toContain(REVIVED);
    expect(lastPrompt(room.taskThread)).toContain(`[run id: ${runId}]`);
    await quiet(room.groupId, room.taskThread);
    expect(roomTurnsIn(room.taskThread)).toEqual([{ bot_id: room.lead.id, status: "succeeded" }, { bot_id: room.lead.id, status: "succeeded" }]);
    expect(on.query("SELECT id FROM runs WHERE kind = 'room_turn'")).toHaveLength(roomTurnsBefore + 2);
    expect(promptsOf(room.taskThread).split(REVIVED)).toHaveLength(2);
    expect(on.query("SELECT * FROM room_asks WHERE thread_id = ?", room.taskThread)).toEqual([]);
    expect(on.query("SELECT * FROM room_discussions WHERE thread_id = ?", room.taskThread)).toEqual([]);
    expect(on.query("SELECT id FROM runs WHERE kind = 'room_turn' AND thread_id = ?", room.overview)).toEqual([]);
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
    // The lead is woken, as a one-to-one lead is for a worker's own
    // too_big report, and reads the re-split hint on the card.
    await expect.poll(() => promptsOf(room.taskThread).includes(REVIVED), { timeout: 20_000 }).toBe(true);
    expect(lastPrompt(room.taskThread)).toContain(REVIVED);
    expect(lastPrompt(room.taskThread)).toContain(`delegate again with previous_run ${runId}`);
    await quiet(room.groupId, room.taskThread);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(2);
  }, 120_000);

  it("the owner's Stop on the lead's turn cancels a run that has not started: the thread is told once, in one line, and no one is woken (P2-13)", async () => {
    const room = await fixtureRoom();
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    const delegated = await on.proxyCall(room.taskThread, "delegate", { bot_id: room.builder.id, title: "Export button", brief: BRIEF, selection: room.selection });
    expect(delegated.isError, delegated.text).toBe(false);
    const runId = runIdIn(delegated.text);
    expect((await on.api("POST", `/api/groups/${room.groupId}/interrupt`, { threadId: room.taskThread })).status).toBe(200);
    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId), { timeout: 20_000 }).toEqual([{ status: "cancelled" }]);
    const told = async () => (await on.messages(room.taskThread)).filter((message) => message.tool?.name?.includes(`Stopped run ${runId}`));
    await expect.poll(async () => (await told()).length, { timeout: 20_000 }).toBe(1);
    await quiet(room.groupId, room.taskThread);
    expect(await told()).toHaveLength(1);
    expect((await on.messages(room.taskThread)).filter((message) => message.runCard)).toEqual([]);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(1);
    expect(promptsOf(room.taskThread)).not.toContain(FAILED);
    on.release(room.taskThread);
  }, 120_000);

  it("a run whose handoff is dropped before it starts (the lead's own turn fails) still posts its card, and wakes no one", async () => {
    const room = await fixtureRoom();
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    const delegated = await on.proxyCall(room.taskThread, "delegate", { bot_id: room.builder.id, title: "Export button", brief: BRIEF, selection: room.selection });
    expect(delegated.isError, delegated.text).toBe(false);
    const runId = runIdIn(delegated.text);
    // The engine ends the lead's turn with an error.
    writeFileSync(join(on.gates, `${room.taskThread}.gate`), "fail");
    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId), { timeout: 20_000 }).toEqual([{ status: "cancelled" }]);
    const cards = async () => (await on.messages(room.taskThread)).filter((message) => message.runCard);
    await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(1);
    const [card] = await cards();
    expect(card.runCard).toMatchObject({ runId, runStatus: "cancelled", outcome: null, summary: "" });
    expect(card.runCard.blockers).toHaveLength(1);
    expect(card.runCard.report).toContain(`Delegated run cancelled before it started [run id: ${runId}]`);
    // A wake would be queued as the card lands: the thread is idle and the
    // failed turn is its only one, as a one-to-one lead is not woken either.
    await quiet(room.groupId, room.taskThread);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(1);
    expect(promptsOf(room.taskThread)).not.toContain(FAILED);
  }, 120_000);

  it("a lead at capacity when the run ends: the wake waits for a free slot, then runs once", async () => {
    const room = await fixtureRoom();
    const { workerThread, runId } = await delegateAndStart(room, "Export button");
    await quiet(room.groupId, room.taskThread);
    // Both of the lead's slots are taken: its own chat and the overview.
    await on.holdLead(room.lead, "Hold on.");
    await holdRoomTurn(room.groupId, room.overview, "Lead");

    expect((await on.proxyCall(workerThread, "submit_result", { status: "done", summary: "Built it." })).isError).toBe(false);
    on.release(workerThread);
    await expect.poll(async () => (await on.messages(room.taskThread)).some((message) => message.runCard?.runId === runId), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await on.messages(room.taskThread)).some((message) => (message.tool?.name ?? "").startsWith("Lead is finishing another conversation")), { timeout: 20_000 }).toBe(true);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(1);
    expect(promptsOf(room.taskThread)).not.toContain(REVIVED);

    on.release(room.lead.threadId);
    await expect.poll(() => promptsOf(room.taskThread).includes(REVIVED), { timeout: 20_000 }).toBe(true);
    await quiet(room.groupId, room.taskThread);
    expect(roomTurnsIn(room.taskThread)).toEqual([{ bot_id: room.lead.id, status: "succeeded" }, { bot_id: room.lead.id, status: "succeeded" }]);
    on.release(room.overview);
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

  it("a run a recovery moves to a new run (P1-16): one start line per run, one card and one wake, on the final outcome", async () => {
    hitLimit("later", Date.now() + 3 * 3_600_000);
    const room = await fixtureRoom();
    const model = ((await on.pool()).entries as any[]).find((entry) => entry.instanceId === "later").model as string;
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    const delegated = await on.proxyCall(room.taskThread, "delegate", {
      bot_id: room.builder.id, role: "builder", title: "Export button", brief: BRIEF, selection: { instance_id: "later", model }, reason: "the test's account",
    });
    expect(delegated.isError, delegated.text).toBe(false);
    const runId = runIdIn(delegated.text);
    on.release(room.taskThread);

    const runs = () => on.query("SELECT id, status, thread_id FROM runs WHERE kind = 'delegation' AND bot_id = ? ORDER BY created_at, id", room.builder.id);
    await expect.poll(() => runs().length, { timeout: 30_000 }).toBe(2);
    const [first, second] = runs();
    expect(first).toMatchObject({ id: runId, status: "failed" });
    // The failed run posts no card and wakes no one; the new run is announced.
    await expect.poll(async () => (await on.messages(room.taskThread)).some((message) => message.tool?.name === `Builder took run ${second.id} on its own thread`), { timeout: 20_000 }).toBe(true);
    expect((await on.messages(room.taskThread)).filter((message) => message.runCard)).toEqual([]);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(1);

    on.release(second.thread_id);
    await expect.poll(() => runs()[1]?.status, { timeout: 30_000 }).toBe("succeeded");
    await expect.poll(() => promptsOf(room.taskThread).includes(REVIVED), { timeout: 20_000 }).toBe(true);
    await quiet(room.groupId, room.taskThread);
    const cards = (await on.messages(room.taskThread)).filter((message) => message.runCard);
    expect(cards.map((message) => message.runCard.runId)).toEqual([second.id]);
    expect(lastPrompt(room.taskThread)).toContain(`[run id: ${second.id}]`);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(2);
    expect(promptsOf(room.taskThread).split(REVIVED)).toHaveLength(2);
  }, 120_000);

  it("a run that waits for its quota reset: one start line and one resume line, then one card and one wake", async () => {
    hitLimit("soon", Date.now() + 8_000);
    const room = await fixtureRoom();
    const model = ((await on.pool()).entries as any[]).find((entry) => entry.instanceId === "soon").model as string;
    await holdRoomTurn(room.groupId, room.taskThread, "Lead");
    const delegated = await on.proxyCall(room.taskThread, "delegate", {
      bot_id: room.builder.id, role: "builder", title: "Export button", brief: BRIEF, selection: { instance_id: "soon", model }, reason: "the test's account",
    });
    expect(delegated.isError, delegated.text).toBe(false);
    const runId = runIdIn(delegated.text);
    on.release(room.taskThread);

    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId)[0]?.status, { timeout: 30_000 }).toBe("waiting");
    writeFileSync(modeFile("soon"), "happy");
    await expect.poll(() => on.query("SELECT status FROM runs WHERE id = ?", runId)[0]?.status, { timeout: 30_000 }).toBe("succeeded");
    await expect.poll(() => promptsOf(room.taskThread).includes(REVIVED), { timeout: 20_000 }).toBe(true);
    await quiet(room.groupId, room.taskThread);
    const runLines = (await on.messages(room.taskThread)).filter((message) => message.from?.botId === room.lead.id && message.tool?.name?.includes(`run ${runId}`));
    expect(runLines.map((message) => message.tool.name)).toEqual([`Builder took run ${runId} on its own thread`, `Builder resumed run ${runId} after its account's quota reset`]);
    expect((await on.messages(room.taskThread)).filter((message) => message.runCard).map((message) => message.runCard.runId)).toEqual([runId]);
    expect(roomTurnsIn(room.taskThread)).toHaveLength(2);
  }, 120_000);
});
