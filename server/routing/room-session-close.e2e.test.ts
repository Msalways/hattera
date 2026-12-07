// 1b-08 acceptance, end to end: a room run's own engine session is closed
// when the run ends, on the real harness with the routing spine on and the
// gated fake Claude.
//
// - The room run's process exits within 2 seconds of the run's end, while
//   the bot's 1:1 chat on the same engine keeps its process.
// - With the fallback flag (features.legacyBotLock) a room turn runs in the
//   thread's session, and with the spine off there is no room run at all:
//   in both, nothing is closed and the process stays warm as before.
//
// Each launch is held until the test writes its gate, keyed by
// <thread>.<bot>. "Closed" is read from the driver's native log, which
// records every close with its reason, and from the process itself. Same
// POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const HARNESS_CLOSE = '"close":"closed by the harness"';

const key = (threadId: string, botId: string) => `${threadId}.${botId}`;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function driver(h: () => SpineHarness) {
  const nativeLog = (threadId: string) => {
    const path = join(h().home, ".openmausbot", "native", `${threadId}.ndjson`);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const room = async (name: string, members: { id: string }[]) => {
    const created = await h().api("POST", "/api/groups", {
      name, memberIds: members.map((bot) => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0]!.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group as { id: string; threadId: string };
  };
  const roomThread = async (groupId: string, title: string) => {
    const created = await h().api("POST", `/api/groups/${groupId}/tasks`, { title });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.group.threadId as string;
  };
  const say = async (groupId: string, threadId: string, text: string) => {
    const sent = await h().api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  const quietRoom = async (groupId: string) => {
    await expect.poll(async () => {
      const state = (await h().api("GET", "/api/bots?messages=0")).body as { groups: any[] };
      const group = state.groups.find((candidate) => candidate.id === groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId);
    }, { timeout: 20_000 }).toBe(false);
  };
  /** The bot answers one room message; returns the pid of the process that played it. */
  const roomTurn = async (groupId: string, threadId: string, bot: { id: string; name: string }) => {
    await say(groupId, threadId, `@${bot.name} your view?`);
    await expect.poll(() => h().dumpOf(key(threadId, bot.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    const pid = h().dumpOf(key(threadId, bot.id))!.pid as number;
    h().release(key(threadId, bot.id));
    await quietRoom(groupId);
    return pid;
  };
  return { nativeLog, room, roomThread, say, quietRoom, roomTurn };
}

posixOnly("a room run's own session is closed when the run ends (1b-08)", () => {
  let h: SpineHarness;
  const d = driver(() => h);

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-room-close-", seededInstances: 1, threads: { maxConcurrentPerBot: 3 }, gateByBot: true, instances: () => ({}) });
    h.release("peer");
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("the room run's process exits within 2 seconds; the bot's 1:1 chat on the same engine keeps running", async () => {
    const model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
    const builder = await h.createBot("Builder", "gated", model);
    // A 1:1 turn held open on the same engine instance.
    const chat = await h.api("POST", `/api/bots/${builder.id}/tasks`, { title: "chat" });
    const chatThread = chat.body.task.threadId as string;
    expect((await h.api("POST", `/api/bots/${builder.id}/messages`, { text: "work on chat", threadId: chatThread })).status).toBe(202);
    await expect.poll(() => h.dumpOf(key(chatThread, builder.id))?.pid, { timeout: 20_000 }).toBeTruthy();
    const chatPid = h.dumpOf(key(chatThread, builder.id))!.pid as number;

    const group = await d.room("Close room", [builder]);
    const thread = await d.roomThread(group.id, "Question");
    const roomPid = await d.roomTurn(group.id, thread, builder);
    const [run] = h.query("SELECT * FROM runs WHERE kind = 'room_turn' AND thread_id = ?", thread);
    expect([run.status, run.session_key]).toEqual(["succeeded", run.id]);
    expect(roomPid).not.toBe(chatPid);
    await expect.poll(() => alive(roomPid), { timeout: 2_000 }).toBe(false);
    expect(d.nativeLog(thread)).toContain(HARNESS_CLOSE);
    expect(alive(chatPid)).toBe(true);

    // The chat's turn finishes and its process stays warm for its next turn.
    h.release(key(chatThread, builder.id));
    await expect.poll(async () => Boolean((await h.taskOf(builder.id, chatThread))?.busy), { timeout: 20_000 }).toBe(false);
    expect(alive(chatPid)).toBe(true);
    expect(d.nativeLog(chatThread)).not.toContain(HARNESS_CLOSE);
  }, 120_000);
});

for (const [name, features, seededInstances] of [
  ["the fallback flag", { legacyBotLock: true }, 1],
  ["the spine off", { routingSpine: false }, 0],
] as const) {
  posixOnly(`with ${name}, a room turn's session is not closed (1b-08)`, () => {
    let h: SpineHarness;
    const d = driver(() => h);

    beforeAll(async () => {
      h = await startSpineHarness({ prefix: "omb-room-keep-", seededInstances, features, gateByBot: true, instances: () => ({}) });
      h.release("peer");
    }, 60_000);

    afterAll(async () => {
      await h?.stop();
    });

    it("the room turn's process stays warm after the turn ends", async () => {
      const instances = (await h.api("GET", "/api/instances")).body.instances as any[];
      const model = instances.find((instance) => instance.instanceId === "gated").models.default as string;
      const builder = await h.createBot("Builder", "gated", model);
      const group = await d.room("Keep room", [builder]);
      const thread = await d.roomThread(group.id, "Question");
      const pid = await d.roomTurn(group.id, thread, builder);
      // No room run with a session of its own (none at all with the spine off).
      if (features.routingSpine !== false) expect(h.query("SELECT * FROM runs WHERE kind = 'room_turn' AND session_key IS NOT NULL")).toEqual([]);
      expect(d.nativeLog(thread)).not.toContain(HARNESS_CLOSE);
      expect(alive(pid)).toBe(true);
    }, 120_000);
  });
}
