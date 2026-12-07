// P1-22 acceptance, end to end: a lock per engine session and a per-bot
// capacity, on the real harness with the routing spine on and fake engines.
//
// - A Builder with capacity 3 runs a delegated slice; the owner @mentions it
//   in a group: its room turn starts at once, with no "busy" line.
// - At capacity, the room turn waits, then runs when a slot frees.
// - A delegated run waiting on quota holds no slot.
// - Two bots on one engine instance in one group thread run as two
//   processes and two sessions (each closed when its run ends, 1b-08);
//   stopping one leaves the other's run; the group's Stop stops the run it
//   started.
// - With features.legacyBotLock the old guard returns: a busy bot waits in
//   rooms and a room turn runs in the thread's session.
//
// Each launch on the gated fake Claude is held until the test writes its
// gate, keyed by <thread>.<bot> so two bots in one thread are held and read
// apart. Runs are read straight from hattera.db (read-only). Same POSIX
// gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const WAITING_CHIP = "is finishing another conversation";
const BUSY_WORDS = /busy in another conversation|finishing another conversation|skipped this round/;

const key = (threadId: string, botId: string) => `${threadId}.${botId}`;
const brief = (goal: string) => ({ goal, scope_in: "the files named", scope_out: "everything else", files: ["src/a.ts"], done_check: "pnpm test passes" });
const idsIn = (text: string) => ({ threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "", runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What every scenario below drives through one harness. */
function driver(h: () => SpineHarness) {
  const runsOf = (botId: string) => h().query("SELECT * FROM runs WHERE bot_id = ? ORDER BY created_at, id", botId);
  const roomRuns = (threadId: string) => h().query("SELECT * FROM runs WHERE kind = 'room_turn' AND thread_id = ? ORDER BY created_at, id", threadId);
  const run = (id: string) => h().query("SELECT * FROM runs WHERE id = ?", id)[0];
  const lines = async (threadId: string) => (await h().messages(threadId)).map((message) => String(message.text ?? message.tool?.name ?? ""));
  const room = async (name: string, members: { id: string }[]) => {
    const created = await h().api("POST", "/api/groups", {
      name, memberIds: members.map((bot) => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0]!.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group as { id: string; threadId: string };
  };
  /** A fresh thread in the room, so each scenario's context holds only its own words. */
  const roomThread = async (groupId: string, title: string) => {
    const created = await h().api("POST", `/api/groups/${groupId}/tasks`, { title });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group.threadId as string;
  };
  const say = async (groupId: string, threadId: string, text: string) => {
    const sent = await h().api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  /** A new direct thread of the bot, its turn held open. */
  const holdDirect = async (bot: { id: string }, title: string) => {
    const created = await h().api("POST", `/api/bots/${bot.id}/tasks`, { title });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const threadId = created.body.task.threadId as string;
    const sent = await h().api("POST", `/api/bots/${bot.id}/messages`, { text: `work on ${title}`, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(async () => Boolean((await h().taskOf(bot.id, threadId))?.busy), { timeout: 15_000 }).toBe(true);
    return threadId;
  };
  const quietRoom = async (groupId: string) => {
    await expect.poll(async () => {
      const state = (await h().api("GET", "/api/bots?messages=0")).body as { groups: any[] };
      const group = state.groups.find((candidate) => candidate.id === groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId);
    }, { timeout: 20_000 }).toBe(false);
  };
  /** The lead's delegate of one builder slice to `worker` on `selection`;
   * the lead's turn then ends and the worker's starts. */
  const delegate = async (lead: { id: string; threadId: string }, worker: { id: string }, name: string, selection: { instance_id: string; model: string }) => {
    await expect.poll(async () => Boolean((await h().botState(lead.id))?.busy), { timeout: 15_000 }).toBe(false);
    // The lead's next turn writes a fresh launch (and agents token) to read.
    for (const file of [`${key(lead.threadId, lead.id)}.gate`, `${key(lead.threadId, lead.id)}.json`]) rmSync(join(h().gates, file), { force: true });
    const sent = await h().api("POST", `/api/bots/${lead.id}/messages`, { text: `Delegate the ${name} slice.`, threadId: lead.threadId });
    expect(sent.status).toBe(202);
    const call = await h().proxyCall(key(lead.threadId, lead.id), "delegate", {
      bot_id: worker.id, role: "builder", title: `${name} slice`, brief: brief(`Build the ${name} slice.`), selection, reason: "the test's account",
    });
    expect(call.isError, call.text).toBe(false);
    h().release(key(lead.threadId, lead.id));
    return idsIn(call.text);
  };
  return { runsOf, roomRuns, run, lines, room, roomThread, say, holdDirect, quietRoom, delegate };
}

posixOnly("per-session lock and per-bot capacity (P1-22)", () => {
  let h: SpineHarness;
  const d = driver(() => h);
  let gatedModel = "";
  let quotaModel = "";
  let lead: { id: string; threadId: string; name: string };
  let builder: { id: string; threadId: string; name: string };

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-session-lock-",
      seededInstances: 2,
      threads: { maxConcurrentPerBot: 3 },
      gateByBot: true,
      instances: (home) => ({
        quota: {
          driver: "claudeAgent",
          displayName: "Quota fixture",
          environment: { FAKE_CLAUDE_MODE_FILE: join(home, "quota.mode"), FAKE_CLAUDE_RATE_LIMIT_FILE: join(home, "quota.limit") },
          config: { cli: FAKE_CLAUDE },
        },
      }),
    });
    // A chained mention runs without the agents server: its gate is "peer".
    h.release("peer");
    const entries = (await h.pool()).entries;
    gatedModel = entries.find((entry: any) => entry.instanceId === "gated").model;
    quotaModel = entries.find((entry: any) => entry.instanceId === "quota").model;
    lead = await h.createBot("Lead", "gated", gatedModel);
    builder = await h.createBot("Builder", "gated", gatedModel);
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("a Builder running a delegated slice answers an @mention in a group at once; at capacity the room turn waits, then runs", async () => {
    const slice = await d.delegate(lead, builder, "busy", { instance_id: "gated", model: gatedModel });
    await expect.poll(() => d.run(slice.runId)?.status, { timeout: 20_000 }).toBe("running");
    expect(d.run(slice.runId).session_key).toBe(slice.threadId);
    const group = await d.room("Feature room", [builder]);

    // Under capacity: the room turn starts while the slice runs, in a session of its own.
    const first = await d.roomThread(group.id, "First question");
    await d.say(group.id, first, "@Builder what is the plan?");
    await expect.poll(() => d.roomRuns(first).map((row) => [row.bot_id, row.status]), { timeout: 20_000 }).toEqual([[builder.id, "running"]]);
    const roomRun = d.roomRuns(first)[0];
    expect(roomRun.session_key).toBe(roomRun.id);
    expect(d.run(slice.runId).status).toBe("running");
    await expect.poll(() => h.dumpOf(key(first, builder.id))?.pid, { timeout: 15_000 }).toBeTruthy();
    h.release(key(first, builder.id));
    await d.quietRoom(group.id);
    expect(d.roomRuns(first).map((row) => row.status)).toEqual(["succeeded"]);
    expect((await d.lines(first)).filter((line) => BUSY_WORDS.test(line))).toEqual([]);

    // At capacity (the slice and two held chats): the room turn waits.
    const chatA = await d.holdDirect(builder, "chat A");
    const chatB = await d.holdDirect(builder, "chat B");
    const second = await d.roomThread(group.id, "Second question");
    await d.say(group.id, second, "@Builder and now?");
    await expect.poll(async () => (await d.lines(second)).some((line) => line.includes(WAITING_CHIP)), { timeout: 20_000 }).toBe(true);
    expect(d.roomRuns(second)).toEqual([]);
    // A slot frees: the turn runs, it is not skipped.
    h.release(key(chatA, builder.id));
    await expect.poll(() => d.roomRuns(second).map((row) => row.status), { timeout: 20_000 }).toEqual(["running"]);
    h.release(key(second, builder.id));
    await d.quietRoom(group.id);
    expect(d.roomRuns(second).map((row) => row.status)).toEqual(["succeeded"]);
    expect((await d.lines(second)).filter((line) => /skipped this round/.test(line))).toEqual([]);

    h.release(key(chatB, builder.id));
    h.release(key(slice.threadId, builder.id));
    await expect.poll(() => d.run(slice.runId)?.status, { timeout: 20_000 }).toBe("succeeded");
  }, 180_000);

  it("a delegated run waiting on quota holds no slot", async () => {
    writeFileSync(join(h.home, "quota.mode"), "usage-limit");
    writeFileSync(join(h.home, "quota.limit"), JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: Math.ceil((Date.now() + 10 * 60_000) / 1000) }));
    const parked = await d.delegate(lead, builder, "parked", { instance_id: "quota", model: quotaModel });
    await expect.poll(() => d.run(parked.runId)?.status, { timeout: 30_000 }).toBe("waiting");
    expect(d.run(parked.runId).wait_kind).toBe("quota");
    // Two held chats and the waiting run: a third slot is still free.
    const chatA = await d.holdDirect(builder, "chat C");
    const chatB = await d.holdDirect(builder, "chat D");
    const group = await d.room("Quota room", [builder]);
    const thread = await d.roomThread(group.id, "Question");
    await d.say(group.id, thread, "@Builder can you look?");
    await expect.poll(() => d.roomRuns(thread).map((row) => row.status), { timeout: 20_000 }).toEqual(["running"]);
    expect((await d.lines(thread)).filter((line) => BUSY_WORDS.test(line))).toEqual([]);
    h.release(key(thread, builder.id));
    await d.quietRoom(group.id);
    h.release(key(chatA, builder.id));
    h.release(key(chatB, builder.id));
    expect(d.run(parked.runId).status).toBe("waiting");
  }, 120_000);

  it("two bots on one engine instance in one thread: two processes, two sessions; stopping one leaves the other; the group's Stop stops its run", async () => {
    const alpha = await h.createBot("Alpha", "gated", gatedModel);
    const bravo = await h.createBot("Bravo", "gated", gatedModel);
    const group = await d.room("Pair room", [alpha, bravo]);
    const thread = await d.roomThread(group.id, "Pair thread");

    await d.say(group.id, thread, "@Alpha your view?");
    await expect.poll(() => h.dumpOf(key(thread, alpha.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    const alphaPid = h.dumpOf(key(thread, alpha.id))!.pid as number;
    h.release(key(thread, alpha.id));
    await d.quietRoom(group.id);

    await d.say(group.id, thread, "@Bravo yours?");
    await expect.poll(() => h.dumpOf(key(thread, bravo.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    const bravoPid = h.dumpOf(key(thread, bravo.id))!.pid as number;
    const [alphaRun, bravoRun] = d.roomRuns(thread).filter((row) => row.bot_id === alpha.id || row.status === "running");
    expect([alphaRun.bot_id, alphaRun.status, bravoRun.bot_id, bravoRun.status]).toEqual([alpha.id, "succeeded", bravo.id, "running"]);
    // Two sessions, two processes: Bravo's turn did not take over Alpha's.
    expect(alphaRun.session_key).toBe(alphaRun.id);
    expect(bravoRun.session_key).toBe(bravoRun.id);
    expect(bravoPid).not.toBe(alphaPid);
    // Alpha's process ended with its run (1b-08), not taken over by Bravo's turn.
    await expect.poll(() => alive(alphaPid), { timeout: 2_000 }).toBe(false);
    expect(alive(bravoPid)).toBe(true);

    // Stopping Bravo stops Bravo's turn only.
    expect((await h.api("POST", `/api/bots/${bravo.id}/interrupt`, {})).status).toBe(200);
    await expect.poll(() => d.run(bravoRun.id)?.status, { timeout: 20_000 }).toBe("cancelled");
    expect(d.run(alphaRun.id).status).toBe("succeeded");
    await d.quietRoom(group.id);

    // The group's Stop: Alpha's turn is stopped and Bravo, next in the round, never starts.
    const both = await d.roomThread(group.id, "Both");
    await d.say(group.id, both, "@Alpha @Bravo both of you?");
    await expect.poll(() => d.roomRuns(both).map((row) => [row.bot_id, row.status]), { timeout: 20_000 }).toEqual([[alpha.id, "running"]]);
    expect((await h.api("POST", `/api/groups/${group.id}/interrupt`, { threadId: both })).status).toBe(200);
    await d.quietRoom(group.id);
    expect(d.roomRuns(both).map((row) => [row.bot_id, row.status])).toEqual([[alpha.id, "cancelled"]]);
    expect(h.query("SELECT count(*) AS n FROM runs WHERE kind = 'room_turn' AND status = 'running'")[0].n).toBe(0);
  }, 120_000);
});

posixOnly("the fallback flag restores the one-turn-per-bot guard (P1-22)", () => {
  let h: SpineHarness;
  const d = driver(() => h);

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-legacy-lock-",
      seededInstances: 1,
      threads: { maxConcurrentPerBot: 3 },
      features: { legacyBotLock: true },
      gateByBot: true,
      instances: () => ({}),
    });
    h.release("peer");
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("a bot busy in a chat waits in the room until it is free, and its room turn runs in the thread's session", async () => {
    const model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
    const builder = await h.createBot("Builder", "gated", model);
    const chat = await d.holdDirect(builder, "chat");
    const group = await d.room("Old room", [builder]);
    const thread = await d.roomThread(group.id, "Question");
    await d.say(group.id, thread, "@Builder are you there?");
    await expect.poll(async () => (await d.lines(thread)).some((line) => line.includes(WAITING_CHIP)), { timeout: 20_000 }).toBe(true);
    expect(d.roomRuns(thread)).toEqual([]);
    h.release(key(chat, builder.id));
    await expect.poll(() => d.roomRuns(thread).map((row) => [row.status, row.session_key]), { timeout: 20_000 }).toEqual([["running", null]]);
    h.release(key(thread, builder.id));
    await d.quietRoom(group.id);
    expect(d.roomRuns(thread).map((row) => row.status)).toEqual(["succeeded"]);
  }, 120_000);
});
