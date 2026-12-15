// K-03 done check, end to end on the fake engine (CI): with the routing spine
// and features.knowledge on, an owner's 1:1 chat that goes quiet leaves its
// lines as episodes and one queued knowledge job on GET /api/knowledge/status.
// The quiet spell is set to its minimum (one second).
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("episodes and a queued job from a quiet chat (K-03)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-episodes-",
      instances: () => ({}),
      seededInstances: 1,
      features: { knowledge: true },
      config: { memory: { captureQuietMs: 1_000 } },
      enforcementChecks: [],
    });
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("a finished 1:1 turn becomes two episodes, and the quiet lane one queued job", async () => {
    const model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Knowledge friend", "gated", model);
    const task = await h.taskOf(bot.id, bot.threadId);
    if (task?.modelRouting === "pending") {
      const pinned = await h.api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "gated", model } });
      expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    }
    const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text: "My accountant is Sam Okafor.", threadId: bot.threadId });
    expect(sent.status).toBe(202);
    h.release(bot.threadId);
    await expect.poll(async () => (await h.api("GET", "/api/knowledge/status")).body?.queue?.jobs?.queued, { timeout: 30_000 }).toBe(1);
    const status = (await h.api("GET", "/api/knowledge/status")).body;
    expect(status).toMatchObject({ state: "on", totals: { episodes: 2 }, scopes: [{ scope: "personal:owner", episodes: 2 }], queue: { extracting: false } });
    expect(h.query("SELECT principal, trust FROM episode ORDER BY id")).toEqual([{ principal: "owner", trust: "owner" }, { principal: `bot:${bot.id}`, trust: "bot" }]);
  }, 120_000);
});
