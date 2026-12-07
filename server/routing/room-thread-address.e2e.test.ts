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
});
