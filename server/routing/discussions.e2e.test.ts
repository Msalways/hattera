// 1b-05 acceptance, end to end: the discussion budget in a room task thread.
// The real harness with the routing spine and features.taskThreads on, and
// the gated fake Claude (launches held until the test writes their gate,
// keyed <thread>.<bot>).
//
// Three lead asks run: the lead's resume turn after the third reads the
// budget line and a 4th ask is refused. The lead asks the owner (waiting,
// with the question marked); the owner's @mention does not count; the
// owner's grant allows more asks; `decided` stores the decision and the
// next ask opens a fresh discussion with budget 3, and its speaker reads the
// decision in its context (1b-06).
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { BUDGET_SPENT_LINE } from "./discussions.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const key = (threadId: string, botId: string) => `${threadId}.${botId}`;

posixOnly("the discussion budget in a task thread (1b-05)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-discussions-",
      seededInstances: 1,
      threads: { maxConcurrentPerBot: 3 },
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
      rmSync(join(h.gates, `${name}.prompts.jsonl`), { force: true });
    }
  };
  const launched = (name: string) => expect.poll(() => h.dumpOf(name)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 20_000 }).toBeTruthy();
  const prompts = (name: string) => {
    try {
      return readFileSync(join(h.gates, `${name}.prompts.jsonl`), "utf8");
    } catch {
      return "";
    }
  };
  const groupState = async (groupId: string) => ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);
  const quiet = async (groupId: string) => {
    await expect.poll(async () => {
      const group = await groupState(groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId) || (group?.tasks ?? []).some((task: any) => task.working);
    }, { timeout: 30_000 }).toBe(false);
  };
  const say = async (groupId: string, threadId: string, text: string) => {
    const sent = await h.api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  const discussions = (threadId: string) => h.query("SELECT * FROM room_discussions WHERE thread_id = ? ORDER BY opened_at, id", threadId);
  const wireDiscussion = async (groupId: string, threadId: string) => ((await groupState(groupId))?.tasks as any[] | undefined)?.find((task) => task.threadId === threadId)?.discussion;

  it("3 rounds, the budget line, a refused 4th ask, ask_owner, the owner's grant and mention, then decided and a fresh discussion", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }, { roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const created = await h.api("POST", "/api/groups", {
      name: "Budget room", memberIds: [lead.id, builder.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const groupId = created.body.group.id as string;
    const thread = await h.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "decision", title: "Export format", card: { brief: "CSV or JSON?" } });
    expect(thread.status, JSON.stringify(thread.body)).toBe(201);
    const task = thread.body.thread.threadId as string;
    const leadKey = key(task, lead.id);
    const builderKey = key(task, builder.id);

    // The owner asks the lead (no @mention: the lead alone answers).
    fresh(leadKey, builderKey);
    await say(groupId, task, "Settle the export format.");
    await launched(leadKey);

    // Three rounds: the lead asks, the builder runs, the lead resumes (and
    // asks again with rework, as a resumed turn must).
    for (let round = 1; round <= 3; round += 1) {
      const asked = await h.proxyCall(leadKey, "coordinate_bots", { bot_ids: [builder.id], message: `Round ${round}: argue for a format.`, ...(round > 1 ? { rework: true } : {}) });
      expect(asked.isError, asked.text).toBe(false);
      expect(discussions(task)).toMatchObject([{ status: "open", budget: 3 }]);
      fresh(builderKey);
      h.release(leadKey);
      await launched(builderKey);
      fresh(leadKey);
      h.release(builderKey);
      await launched(leadKey);
      expect(await wireDiscussion(groupId, task)).toMatchObject({ status: "open", roundsUsed: round, budget: 3 });
      // Only the resume after the round that spends the budget reads the line.
      expect(prompts(leadKey).includes(BUDGET_SPENT_LINE), `round ${round}`).toBe(round === 3);
    }

    // The 4th ask is refused with the same line, and nothing is sent.
    const fourth = await h.proxyCall(leadKey, "coordinate_bots", { bot_ids: [builder.id], message: "Round 4.", rework: true });
    expect(fourth).toEqual({ isError: true, text: expect.stringContaining(BUDGET_SPENT_LINE) });
    expect(h.query("SELECT COUNT(DISTINCT ask_id) AS n FROM room_asks WHERE thread_id = ?", task)).toEqual([{ n: 3 }]);

    // The lead asks the owner: the question is posted from the lead, marked, and the discussion waits.
    const asked = await h.proxyCall(leadKey, "close_discussion", { thread_id: task, outcome: "ask_owner", text: "CSV or JSON for the first release?" });
    expect(asked.isError, asked.text).toBe(false);
    const [waiting] = discussions(task);
    expect(waiting).toMatchObject({ status: "waiting_owner", rounds_used: 3, outcome_by: lead.id, outcome_text: "CSV or JSON for the first release?" });
    const question = (await h.messages(task)).find((message) => message.decision?.outcome === "ask_owner");
    expect(question).toMatchObject({ role: "bot", kind: "text", text: "CSV or JSON for the first release?", from: { botId: lead.id }, decision: { discussionId: waiting.id } });
    expect(waiting.outcome_message_id).toBe(question.id);
    h.release(leadKey);
    await quiet(groupId);
    expect(await wireDiscussion(groupId, task)).toMatchObject({ status: "waiting_owner", roundsUsed: 3, budget: 3 });

    // The owner's @mention of the builder runs it, but never counts as a round.
    fresh(builderKey);
    await say(groupId, task, `@${builder.name} what would you pick?`);
    await launched(builderKey);
    h.release(builderKey);
    await quiet(groupId);
    expect(await wireDiscussion(groupId, task)).toMatchObject({ roundsUsed: 3 });

    // The owner grants 3 more rounds: one activity line, the discussion open again.
    const granted = await h.api("POST", `/api/routing/rooms/${groupId}/threads/${task}/discussion/grant`);
    expect(granted).toEqual({ status: 200, body: { discussion: { discussionId: waiting.id, status: "open", roundsUsed: 3, budget: 6 } } });
    expect((await h.messages(task)).filter((message) => String(message.tool?.name ?? "").startsWith("Owner granted 3 more discussion rounds"))).toHaveLength(1);

    // The owner's answer goes to the lead, which may ask again, then decides.
    fresh(leadKey, builderKey);
    await say(groupId, task, "CSV first. Check it with the builder once more.");
    await launched(leadKey);
    expect((await h.proxyCall(leadKey, "coordinate_bots", { bot_ids: [builder.id], message: "Confirm CSV." })).isError).toBe(false);
    h.release(leadKey);
    await launched(builderKey);
    fresh(leadKey);
    h.release(builderKey);
    await launched(leadKey);
    expect(await wireDiscussion(groupId, task)).toMatchObject({ roundsUsed: 4, budget: 6 });
    const decided = await h.proxyCall(leadKey, "close_discussion", { thread_id: task, outcome: "decided", text: "CSV for the first release; JSON later." });
    expect(decided.isError, decided.text).toBe(false);
    expect(discussions(task)).toMatchObject([{ id: waiting.id, status: "decided", rounds_used: 4, budget: 6, outcome_text: "CSV for the first release; JSON later." }]);
    const decision = (await h.messages(task)).filter((message) => message.decision?.outcome === "decided");
    expect(decision).toMatchObject([{ text: "CSV for the first release; JSON later.", from: { botId: lead.id }, decision: { discussionId: waiting.id } }]);
    expect(await wireDiscussion(groupId, task)).toBeUndefined();

    // The next ask opens a fresh discussion with budget 3.
    expect((await h.proxyCall(leadKey, "coordinate_bots", { bot_ids: [builder.id], message: "Build the CSV export.", rework: true })).isError).toBe(false);
    const rows = discussions(task);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ status: "open", budget: 3 });
    fresh(builderKey);
    h.release(leadKey);
    await launched(builderKey);
    // 1b-06: the next speaker reads the thread's decision in its context.
    expect(prompts(builderKey)).toContain("[Thread decisions so far, oldest first:]");
    expect(prompts(builderKey)).toContain("CSV for the first release; JSON later.");
    fresh(leadKey);
    h.release(builderKey);
    await launched(leadKey);
    expect(await wireDiscussion(groupId, task)).toMatchObject({ discussionId: rows[1].id, roundsUsed: 1, budget: 3 });
    h.release(leadKey);
    await quiet(groupId);
  }, 300_000);
});
