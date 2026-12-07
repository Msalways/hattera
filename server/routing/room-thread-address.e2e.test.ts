// 1b-03 acceptance, end to end: every room path names its thread (C5).
//
// A room's shown thread is the one the owner last switched to. With several
// threads live, a request for thread A must act on A whatever the owner is
// looking at: send, a calendar call, stop and steer, a post and a lead's
// ask. Only an older client that names no thread means the shown one.
//
// Each room keeps two threads: the "working" one the test talks in and the
// "shown" one, created last, so the shown thread is never the working one.
// Launches on the gated fake Claude are held until the test writes their
// gate, keyed <thread>.<bot>. Same POSIX gating as the other fake-engine
// e2e tests (shebang scripts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const key = (threadId: string, botId: string) => `${threadId}.${botId}`;

posixOnly("every room path names its thread (1b-03)", () => {
  let h: SpineHarness;
  let model = "";

  const room = async (name: string, members: { id: string }[]) => {
    const created = await h.api("POST", "/api/groups", {
      name, memberIds: members.map((bot) => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0]!.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group as { id: string; threadId: string };
  };
  /** A new thread in the room; the room then shows it. */
  const newThread = async (groupId: string, title: string) => {
    const created = await h.api("POST", `/api/groups/${groupId}/tasks`, { title });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group.threadId as string;
  };
  /** A room with a working thread and a later, shown one. */
  const twoThreads = async (name: string, members: { id: string }[]) => {
    const group = await room(name, members);
    const working = await newThread(group.id, `${name} work`);
    const shown = await newThread(group.id, `${name} view`);
    expect((await groupState(group.id)).threadId).toBe(shown);
    return { group, working, shown };
  };
  const groupState = async (groupId: string) =>
    ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);
  const texts = async (threadId: string) => (await h.messages(threadId)).map((message) => String(message.text ?? ""));
  const quietRoom = async (groupId: string) => {
    await expect.poll(async () => {
      const group = await groupState(groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId);
    }, { timeout: 20_000 }).toBe(false);
  };

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-room-thread-address-",
      seededInstances: 1,
      threads: { maxConcurrentPerBot: 3 },
      gateByBot: true,
      instances: () => ({}),
    });
    h.release("peer");
    model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("a send names its thread; an older client that names none means the shown one", async () => {
    const alpha = await h.createBot("Alpha", "gated", model);
    const { group, working, shown } = await twoThreads("Send room", [alpha]);

    const sent = await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Alpha in the working thread", threadId: working });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    expect(sent.body.threadId).toBe(working);
    await expect.poll(() => h.dumpOf(key(working, alpha.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    expect(await texts(working)).toContain("@Alpha in the working thread");
    expect(await texts(shown)).not.toContain("@Alpha in the working thread");
    h.release(key(working, alpha.id));
    await quietRoom(group.id);

    const legacy = await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Alpha from an old client" });
    expect(legacy.status, JSON.stringify(legacy.body)).toBeLessThan(300);
    expect(legacy.body.threadId).toBe(shown);
    await expect.poll(() => h.dumpOf(key(shown, alpha.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    expect(await texts(working)).not.toContain("@Alpha from an old client");
    h.release(key(shown, alpha.id));
    await quietRoom(group.id);
  }, 90_000);

  it("a calendar call posts into its own thread, not the one the owner switched to", async () => {
    const alpha = await h.createBot("Cal Alpha", "gated", model);
    const bravo = await h.createBot("Cal Bravo", "gated", model);
    const created = await h.api("POST", "/api/calendar-calls", {
      name: "Standup", description: "Status, please.", botIds: [alpha.id, bravo.id],
      schedule: { type: "once", at: Date.now() - 100 }, durationMinutes: 15, attachments: [],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const callId = created.body.call.id as string;
    const linked = async () => ((await h.api("GET", "/api/calendar-calls")).body.calls as any[]).find((call) => call.id === callId);
    await expect.poll(async () => Boolean((await linked())?.roomThreadId), { timeout: 20_000 }).toBe(true);
    const { roomId, roomThreadId } = await linked();
    for (const bot of [alpha, bravo]) h.release(key(roomThreadId, bot.id));
    await expect.poll(async () => (await h.messages(roomThreadId)).filter((message) => message.sendId?.startsWith(`calendar_${callId}_`)).length, { timeout: 20_000 }).toBe(1);
    await quietRoom(roomId);

    // The owner opens another thread; the next occurrence still lands in the call's.
    const shown = await newThread(roomId, "Something else");
    const again = await h.api("PATCH", `/api/calendar-calls/${callId}`, { schedule: { type: "once", at: Date.now() - 50 } });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    await expect.poll(async () => (await h.messages(roomThreadId)).filter((message) => message.sendId?.startsWith(`calendar_${callId}_`)).length, { timeout: 20_000 }).toBe(2);
    expect((await h.messages(shown)).filter((message) => message.sendId?.startsWith(`calendar_${callId}_`))).toEqual([]);
    expect((await linked()).roomThreadId).toBe(roomThreadId);
    await quietRoom(roomId);
  }, 90_000);

  it("stop and steer act on the thread they name, never on the shown one", async () => {
    const alpha = await h.createBot("Stop Alpha", "gated", model);
    const bravo = await h.createBot("Stop Bravo", "gated", model);
    const { group, working, shown } = await twoThreads("Stop room", [alpha, bravo]);
    const runs = (threadId: string) => h.query("SELECT bot_id, status FROM runs WHERE kind = 'room_turn' AND thread_id = ? ORDER BY created_at, id", threadId)
      .map((row) => [row.bot_id, row.status]);

    await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Stop Alpha work here", threadId: working });
    await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Stop Bravo look here", threadId: shown });
    await expect.poll(() => runs(working), { timeout: 20_000 }).toEqual([[alpha.id, "running"]]);
    await expect.poll(() => runs(shown), { timeout: 20_000 }).toEqual([[bravo.id, "running"]]);

    // A queued line in the working thread steers only with that thread named.
    const queued = await h.api("POST", `/api/groups/${group.id}/messages`, { text: "and check the tests", threadId: working });
    expect(queued.body, JSON.stringify(queued.body)).toMatchObject({ queued: true, threadId: working });
    const legacySteer = await h.api("POST", `/api/groups/${group.id}/queue/${queued.body.queueId}/steer`, {});
    expect(legacySteer.status, JSON.stringify(legacySteer.body)).toBe(404);
    const steered = await h.api("POST", `/api/groups/${group.id}/queue/${queued.body.queueId}/steer`, { threadId: working });
    expect(steered.status, JSON.stringify(steered.body)).toBe(200);
    expect(steered.body).toMatchObject({ steered: true, threadId: working });
    await expect.poll(async () => (await texts(working)).includes("and check the tests"), { timeout: 10_000 }).toBe(true);
    expect(await texts(shown)).not.toContain("and check the tests");

    // Stopping the working thread stops Alpha there; Bravo keeps running in the shown thread.
    expect((await h.api("POST", `/api/groups/${group.id}/interrupt`, { threadId: working })).status).toBe(200);
    await expect.poll(() => runs(working), { timeout: 20_000 }).toEqual([[alpha.id, "cancelled"]]);
    expect(runs(shown)).toEqual([[bravo.id, "running"]]);

    // A room-level Stop from an older client stops every thread that works.
    await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Stop Alpha once more", threadId: working });
    await expect.poll(() => runs(working).at(-1), { timeout: 20_000 }).toEqual([alpha.id, "running"]);
    expect((await h.api("POST", `/api/groups/${group.id}/interrupt`, {})).status).toBe(200);
    await expect.poll(() => [runs(working).at(-1), runs(shown).at(-1)], { timeout: 20_000 })
      .toEqual([[alpha.id, "cancelled"], [bravo.id, "cancelled"]]);
    await quietRoom(group.id);
  }, 120_000);

  it("stopping a bot stops its own room turns, not the thread the room shows", async () => {
    const alpha = await h.createBot("Mirror Alpha", "gated", model);
    const bravo = await h.createBot("Mirror Bravo", "gated", model);
    const { group, working, shown } = await twoThreads("Mirror room", [alpha, bravo]);
    const runs = (threadId: string) => h.query("SELECT bot_id, status FROM runs WHERE kind = 'room_turn' AND thread_id = ? ORDER BY created_at, id", threadId)
      .map((row) => [row.bot_id, row.status]);

    // Bravo speaks in the shown thread first, then Alpha in the working one:
    // the room's busy mirror names Alpha, the last to start.
    await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Mirror Bravo in view", threadId: shown });
    await expect.poll(() => runs(shown), { timeout: 20_000 }).toEqual([[bravo.id, "running"]]);
    await h.api("POST", `/api/groups/${group.id}/messages`, { text: "@Mirror Alpha at work", threadId: working });
    await expect.poll(() => runs(working), { timeout: 20_000 }).toEqual([[alpha.id, "running"]]);

    expect((await h.api("POST", `/api/bots/${alpha.id}/interrupt`, {})).status).toBe(200);
    await expect.poll(() => runs(working), { timeout: 20_000 }).toEqual([[alpha.id, "cancelled"]]);
    expect(runs(shown)).toEqual([[bravo.id, "running"]]);
    expect((await groupState(group.id)).busyBotId).toBe(bravo.id);
    h.release(key(shown, bravo.id));
    await quietRoom(group.id);
    expect(runs(shown)).toEqual([[bravo.id, "succeeded"]]);
  }, 90_000);
});
