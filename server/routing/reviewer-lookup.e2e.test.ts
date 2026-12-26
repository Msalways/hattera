// Reviewer lookup plan, scenario S1, end to end (CI only: it starts the
// server). A default install has no verifier bound: the lead's delegate
// reply says no bot can review, the executor's done result starts a chain
// that waits `no_reviewer`, Needs you shows one blocking item listing the
// bots that could review (never the builder, which did the work), the
// owner binds one with the add-only Bind, and the review starts on it. The
// lead hears once for the chain. The real harness with the routing spine on
// and the gated fake engine (same POSIX gating as the other fake-engine
// e2e tests).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("a review with no reviewer waits for the owner's Bind (reviewer lookup S1)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-reviewer-lookup-", seededInstances: 1, listsExactModels: true, threads: { maxConcurrentPerBot: 2 }, instances: () => ({}) });
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  const launched = (threadId: string) => expect.poll(() => h.dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 30_000 }).toBeTruthy();
  const runIdIn = (text: string) => /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "";
  const threadOf = (runId: string): string => String(h.query("SELECT thread_id FROM runs WHERE id = ?", runId)[0]?.thread_id ?? "");
  const reviewOf = (runId: string): string => String(h.query("SELECT run_id FROM review_runs WHERE chain_id = ? AND step = 'review' ORDER BY rowid", runId).at(-1)?.run_id ?? "");
  const waitingItem = async () => ((await h.api("GET", "/api/needs-you")).body.items as any[]).find((item) => item.kind === "review_waiting") ?? null;

  it("waits, shows the owner one blocking item, and starts the review once a bot is bound", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);
    const reviewer = await h.createBot("Reviewer", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);

    await h.holdLead(lead, "Build the refund flow.");
    const delegated = await h.proxyCall(lead.threadId, "delegate", {
      bot_id: builder.id, title: "Refund flow", risk: "high", risk_reason: "it moves customers' money",
      brief: { goal: "Build the refund flow.", done_check: "the refund tests pass" },
    });
    expect(delegated.isError, delegated.text).toBe(false);
    // Ahead of need: the lead hears no bot can review this work for it.
    expect(delegated.text).toContain("No bot can review this work for you now");
    const runId = runIdIn(delegated.text);
    h.release(lead.threadId);

    await expect.poll(() => threadOf(runId), { timeout: 30_000 }).not.toBe("");
    await launched(threadOf(runId));
    expect((await h.proxyCall(threadOf(runId), "submit_result", { status: "done", summary: "built and tested" })).isError).toBe(false);
    h.release(threadOf(runId));

    await expect.poll(() => h.query("SELECT waiting_reason FROM review_chains WHERE id = ?", runId)[0]?.waiting_reason, { timeout: 30_000 }).toBe("no_reviewer");
    const item = await waitingItem();
    expect(item).toMatchObject({ kind: "review_waiting", blocking: true, review: { reason: "no_reviewer", roleId: "verifier", held: 1 } });
    const listed = (item.review.bots as any[]).map((bot) => bot.botId);
    expect(listed).toContain(reviewer.id);
    expect(listed).not.toContain(lead.id);
    // Nobody reviews their own work.
    expect(listed).not.toContain(builder.id);
    expect(h.query("SELECT key FROM outbox WHERE key LIKE 'review_waiting:%'")).toEqual([{ key: `review_waiting:no_reviewer:${runId}` }]);
    expect(h.query("SELECT key FROM outbox WHERE key = 'workspaces:review_waiting:no_reviewer'")).toEqual([]);

    const bind = await h.api("POST", "/api/routing/roles/verifier/bots", { botId: reviewer.id });
    expect(bind.status, JSON.stringify(bind.body)).toBe(200);
    // The role change reconciles the waiting chain: its review starts on the bound bot.
    await expect.poll(() => threadOf(reviewOf(runId)), { timeout: 30_000 }).not.toBe("");
    expect(h.query("SELECT bot_id, role_id FROM runs WHERE id = ?", reviewOf(runId))[0]).toEqual({ bot_id: reviewer.id, role_id: "verifier" });
    await expect.poll(waitingItem, { timeout: 10_000 }).toBeNull();
    expect(h.query("SELECT key FROM outbox WHERE key LIKE 'review_waiting:%'")).toHaveLength(1);
  }, 180_000);
});
