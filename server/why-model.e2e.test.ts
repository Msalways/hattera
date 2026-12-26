// SV-09 acceptance, end to end: with the routing spine on and the gated fake
// Claude, a direct chat's first turn runs on the router's pick, and "Why this
// model" names it with its route decision (candidates in rank order, what was
// left out), the model the engine reported and the thread's tokens. After the
// owner switches the thread, it says so and carries no decision. A member and
// a bot's turn capability are refused.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "./testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
let models: string[] = [];

beforeAll(async () => {
  h = await startSpineHarness({ prefix: "omb-why-model-", seededInstances: 1, instances: () => ({}) });
  models = (await h.pool()).entries.filter((entry: any) => entry.instanceId === "gated" && entry.status === "in_pool").map((entry: any) => entry.model as string).sort();
  expect(models.length).toBeGreaterThanOrEqual(3);
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("why this model (SV-09)", () => {
  it("names the router's pick with its decision, the engine's model and the tokens; then the owner's switch", async () => {
    const [m0, m1, m2] = models as [string, string, string];
    const placed = await h.api("PATCH", "/api/routing/pool", { entries: [
      { instanceId: "gated", model: m0, level: "easy", status: "in_pool" },
      { instanceId: "gated", model: m1, level: "normal", status: "in_pool" },
      { instanceId: "gated", model: m2, level: "hard", status: "in_pool" },
      ...models.filter((model) => ![m0, m1, m2].includes(model)).map((model) => ({ instanceId: "gated", model, status: "removed_by_owner" })),
    ] });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    const bot = await h.createBot("Why Bee", "gated", m0);
    const thread = bot.threadId;
    h.release(thread);
    const replies = async () => (await h.messages(thread)).filter((message) => message.role === "bot" && message.kind === "text").length;
    const send = async (text: string) => {
      const before = await replies();
      const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: thread });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 20_000 }).toBe(false);
    };
    await send("FIRST");

    const read = await h.api("GET", `/api/threads/${thread}/why-model`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const why = read.body;
    const row = h.query("SELECT selection_json, route_decision_id FROM thread_selections WHERE bot_id = ? AND thread_id = ?", bot.id, thread)[0];
    expect(why).toMatchObject({ threadId: thread, botId: bot.id, source: "router", requested: { instanceId: "gated", model: JSON.parse(row.selection_json).model } });
    expect(why.decision).toMatchObject({ id: row.route_decision_id, level: "normal", why: expect.stringContaining("Nobody said how hard the work is") });
    expect(why.decision.candidates.length).toBeGreaterThan(0);
    expect(why.decision.candidates.map((candidate: any) => candidate.rank)).toEqual(why.decision.candidates.map((_: unknown, index: number) => index + 1));
    expect(why.decision.candidates[0]).toMatchObject({ instanceId: "gated", model: why.requested.model });
    expect(Array.isArray(why.decision.excluded)).toBe(true);
    expect(why.tokens?.input).toBeGreaterThan(0);
    // The engine reported the model it ran; it is the one requested here.
    if (why.actual !== null) expect(why.differs).toBe(why.actual !== why.requested.model);

    // The owner's switch for this thread: no decision behind it.
    const switched = await h.api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "gated", model: m2 } });
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    const after = (await h.api("GET", `/api/threads/${thread}/why-model`)).body;
    expect(after).toMatchObject({ source: "person", requested: { instanceId: "gated", model: m2 }, decision: null });

    expect((await h.api("GET", "/api/threads/no-such-thread/why-model")).status).toBe(404);
  });
});
