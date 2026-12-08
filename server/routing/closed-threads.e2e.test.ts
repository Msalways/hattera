// Plan open point 8, end to end: a closed room thread is read-only for bots.
// The real harness with the routing spine and features.taskThreads on, and
// the gated fake Claude (launches held until the test writes their gate,
// keyed <thread>.<bot>).
//
// The lead asks the builder in a task thread while the builder is busy in
// another thread, so the ask is queued. The owner closes the thread: refused
// while the lead's turn runs, then allowed once nothing runs there, the queued ask is cancelled with the
// reason told to the lead's thread, and neither the builder nor the lead's
// resume ever runs there. The owner's message is refused until the thread is
// reopened. From another room the lead cannot post, ask, edit the card or
// close a discussion in the closed thread.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { closedBeforeStartText, closedForBotsText, closedForOwnerText } from "./room-threads.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const key = (threadId: string, botId: string) => `${threadId}.${botId}`;

posixOnly("a closed room thread is read-only for bots (plan open point 8)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-closed-threads-",
      seededInstances: 1,
      // One turn per bot at a time: the builder busy in one thread keeps an
      // ask for it in another queued.
      threads: { maxConcurrentPerBot: 1 },
      features: { taskThreads: true },
      gateByBot: true,
      instances: () => ({}),
    });
    h.release("peer");
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  const fresh = (...keys: string[]) => {
    for (const name of keys) {
      rmSync(join(h.gates, `${name}.gate`), { force: true });
      rmSync(join(h.gates, `${name}.json`), { force: true });
    }
  };
  const launched = (name: string) => expect.poll(() => h.dumpOf(name)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 20_000 }).toBeTruthy();
  const groupState = async (groupId: string) => ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);
  const quiet = async (groupId: string) => {
    await expect.poll(async () => {
      const group = await groupState(groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId) || (group?.tasks ?? []).some((task: any) => task.working);
    }, { timeout: 30_000 }).toBe(false);
  };
  const say = (groupId: string, threadId: string, text: string) => h.api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
  const roomTurns = (threadId: string) => h.query("SELECT id FROM runs WHERE kind = 'room_turn' AND thread_id = ?", threadId).length;
  const lines = async (threadId: string) => (await h.messages(threadId)).map((message) => String(message.tool?.name ?? message.text ?? ""));

  it("cancels the queued ask on close, refuses every bot path and the owner's message, and works again once reopened", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }, { roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const created = await h.api("POST", "/api/groups", {
      name: "Feature room", memberIds: [lead.id, builder.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const groupId = created.body.group.id as string;
    const open = async (title: string) => {
      const thread = await h.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title, card: { brief: `${title} work`, doneCheck: "tests pass" } });
      expect(thread.status, JSON.stringify(thread.body)).toBe(201);
      return thread.body.thread.threadId as string;
    };
    const exportThread = await open("Export");
    const docsThread = await open("Docs");

    // The builder is busy in the Docs thread.
    const builderDocs = key(docsThread, builder.id);
    fresh(builderDocs);
    expect((await say(groupId, docsThread, `@${builder.name} write the docs`)).status).toBeLessThan(300);
    await launched(builderDocs);

    // The lead asks the builder in Export; the ask waits for the builder.
    const leadExport = key(exportThread, lead.id);
    const builderExport = key(exportThread, builder.id);
    fresh(leadExport, builderExport);
    expect((await say(groupId, exportThread, "Plan the export.")).status).toBeLessThan(300);
    await launched(leadExport);
    const asked = await h.proxyCall(leadExport, "coordinate_bots", { bot_ids: [builder.id], message: "Build the CSV export." });
    expect(asked.isError, asked.text).toBe(false);
    // While the lead's turn runs, the thread cannot close.
    const close = () => h.api("POST", `/api/routing/rooms/${groupId}/threads/${exportThread}/close`, { note: "parked" });
    const early = await close();
    expect(early.status).toBe(409);
    expect(early.body.error).toMatch(/live run/);
    h.release(leadExport);
    // Its turn ends; the ask is still queued behind the busy builder, which
    // does not hold the close.
    await expect.poll(async () => (await close()).status, { timeout: 30_000 }).toBe(200);
    const turnsBefore = roomTurns(exportThread);
    fresh(leadExport);

    // The queued ask was cancelled and its reason reaches the lead's thread.
    expect(await lines(exportThread)).toContain("Thread closed: parked; 1 queued request cancelled");
    await expect.poll(async () => (await lines(exportThread)).some((line) => line.includes(closedBeforeStartText("Export"))), { timeout: 20_000 }).toBe(true);

    // The builder finishes in Docs: it never runs in Export, nor does the lead resume there.
    h.release(builderDocs);
    await quiet(groupId);
    expect(h.dumpOf(builderExport)).toBeUndefined();
    expect(h.dumpOf(leadExport)).toBeUndefined();
    expect(roomTurns(exportThread)).toBe(turnsBefore);

    // The owner's message is refused until the thread is reopened.
    const refused = await say(groupId, exportThread, "One more thing.");
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: closedForOwnerText("Export") });
    expect(await lines(exportThread)).not.toContain("One more thing.");

    // From another room the lead cannot post, ask, edit the card or close a discussion in Export.
    const other = await h.api("POST", "/api/groups", {
      name: "Planning room", memberIds: [lead.id, builder.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const otherThread = other.body.group.threadId as string;
    const leadOther = key(otherThread, lead.id);
    fresh(leadOther);
    expect((await say(other.body.group.id, otherThread, "Check on the export room.")).status).toBeLessThan(300);
    await launched(leadOther);
    const refusal = closedForBotsText("Export");
    const posted = await h.proxyCall(leadOther, "post_to_room", { group_id: groupId, thread_id: exportThread, message: "Status?" });
    expect(posted.isError, posted.text).toBe(true);
    expect(posted.text).toContain(refusal);
    const coordinated = await h.proxyCall(leadOther, "coordinate_bots", { group_id: groupId, thread_id: exportThread, bot_ids: [builder.id], message: "Resume the export." });
    expect(coordinated.isError, coordinated.text).toBe(true);
    expect(coordinated.text).toContain(refusal);
    const card = await h.proxyCall(leadOther, "update_task_card", { thread_id: exportThread, card: { brief: "again", done_check: "x" } });
    expect(card).toEqual({ isError: true, text: `Couldn't update that card: ${refusal}` });
    const decided = await h.proxyCall(leadOther, "close_discussion", { thread_id: exportThread, outcome: "decided", text: "CSV" });
    expect(decided.isError, decided.text).toBe(true);
    expect(decided.text).toContain(refusal);
    h.release(leadOther);
    await quiet(other.body.group.id);
    expect(await lines(exportThread)).not.toContain("Status?");
    expect(roomTurns(exportThread)).toBe(turnsBefore);

    // Reopened, the thread takes the owner's message and the lead answers.
    const reopened = await h.api("POST", `/api/routing/rooms/${groupId}/threads/${exportThread}/reopen`);
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    fresh(leadExport);
    const sent = await say(groupId, exportThread, "Back to the export.");
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    await launched(leadExport);
    h.release(leadExport);
    await quiet(groupId);
    expect(roomTurns(exportThread)).toBe(turnsBefore + 1);
  }, 180_000);
});
