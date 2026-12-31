// Model routing for one team while it is off for everyone else, end to end:
// the real harness with the gated fake Claude. The team's bot gets the
// router's model, another team's bot keeps its own, in the same server and at
// the same time; the choice follows a renamed team, and turning it off holds
// from the next turn on, without a restart.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { afterAll, beforeAll, expect, it, describe } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("model routing for one team only", () => {
  let h: SpineHarness;
  let own: string;
  let routed: string;
  let web: { id: string; threadId: string };
  let guard: { id: string; threadId: string };

  const modelOf = (key: string) => {
    const argv = h.dumpOf(key)?.argv;
    return argv ? argv[argv.indexOf("--model") + 1] : undefined;
  };
  const say = async (bot: { id: string; threadId: string }, text: string) => {
    const replies = async () => (await h.messages(bot.threadId)).filter((message) => message.role === "bot" && message.kind === "text").length;
    const before = await replies();
    const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 20_000 }).toBe(false);
  };
  const picks = (botId: string) => h.query("SELECT thread_id FROM thread_selections WHERE bot_id = ?", botId).length;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-team-routing-", seededInstances: 1, enforcementChecks: [],
      features: { routingSpine: false }, config: { routing: { teams: { Web: "on" } } }, instances: () => ({}) });
    const models = (await h.usableModels()).map((entry) => entry.model).sort();
    expect(models.length).toBeGreaterThanOrEqual(2);
    [own, routed] = models as [string, string];
    // Older versions too: one left in use at the normal level would be picked.
    const every = (await h.pool()).entries.filter((entry: any) => entry.instanceId === "gated" && entry.usable).map((entry: any) => entry.model as string);
    const placed = await h.api("PATCH", "/api/routing/pool", { entries: every.map((model: string) =>
      model === own ? { instanceId: "gated", model, level: "easy", status: "in_pool" }
        : model === routed ? { instanceId: "gated", model, level: "normal", status: "in_pool" }
        : { instanceId: "gated", model, status: "removed_by_owner" }) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    web = await h.createBot("Web Bee", "gated", own);
    guard = await h.createBot("Guard Bee", "gated", own);
    for (const [bot, section] of [[web, "Web"], [guard, "Security"]] as const) {
      expect((await h.api("PATCH", `/api/bots/${bot.id}`, { section })).status).toBe(200);
      h.release(bot.threadId);
    }
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("routes the team that chose it and leaves the others on their own model", async () => {
    expect((await h.api("GET", "/api/config")).body.routing).toEqual({ everyone: false, teams: { Web: "on" } });
    expect(await h.taskOf(web.id, web.threadId)).toMatchObject({ modelRouting: "pending" });
    expect((await h.taskOf(guard.id, guard.threadId)).modelRouting).toBeUndefined();
    await Promise.all([say(web, "Change the header."), say(guard, "Look at the login.")]);
    expect(modelOf(web.threadId)).toBe(routed);
    expect(modelOf(guard.threadId)).toBe(own);
    expect([picks(web.id), picks(guard.id)]).toEqual([1, 0]);
  }, 90_000);

  it("keeps the choice with a renamed team, and stops routing at the next turn when it is turned off", async () => {
    expect((await h.api("PATCH", "/api/sidebar-sections?section=Web", { name: "Shop" })).status).toBe(200);
    expect((await h.api("GET", "/api/config")).body.routing).toEqual({ everyone: false, teams: { Shop: "on" } });
    expect(await h.taskOf(web.id, web.threadId)).toMatchObject({ modelRouting: "router" });

    const off = await h.api("PUT", "/api/config", { routing: { teams: {} } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.routing).toEqual({ everyone: false, teams: {} });
    expect((await h.taskOf(web.id, web.threadId)).modelRouting).toBeUndefined();
    await say(web, "And the footer.");
    await expect.poll(() => modelOf(web.threadId), { timeout: 20_000 }).toBe(own);
  }, 90_000);
});
