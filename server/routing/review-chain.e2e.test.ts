// Assurance routing, slice 3a, end to end (CI only: it starts the server):
// two slices of one lead's request, each with its own review chain, wake the
// lead exactly once, when the last chain ends (plan scenario C9). The real
// harness with the routing spine on and the gated fake Claude: every turn is
// held until the test writes its gate, and each turn's prompt is written to
// <gates>/<thread>.prompts.jsonl, so the lead's wakes are counted, not raced.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("review chains wake the lead once (assurance-routing slice 3a, C9)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-review-chain-", seededInstances: 1, listsExactModels: true, threads: { maxConcurrentPerBot: 2 }, instances: () => ({}) });
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  const promptsOf = (threadId: string): number => {
    try {
      return readFileSync(join(h.gates, `${threadId}.prompts.jsonl`), "utf8").trim().split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const launched = (threadId: string) => expect.poll(() => h.dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 30_000 }).toBeTruthy();
  const runIdIn = (text: string) => /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "";
  const threadOf = (runId: string): string => String(h.query("SELECT thread_id FROM runs WHERE id = ?", runId)[0]?.thread_id ?? "");
  const chainState = (chainId: string): string => String(h.query("SELECT state FROM review_chains WHERE id = ?", chainId)[0]?.state ?? "");
  const reviewOf = (runId: string): string => String(h.query("SELECT run_id FROM review_runs WHERE chain_id = ? AND step = 'review' ORDER BY rowid", runId).at(-1)?.run_id ?? "");

  it("two slices with a review chain each: the executors' ends and the first chain's end do not wake the lead; the last chain's end does, once", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);
    const reviewer = await h.createBot("Reviewer", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [builder.id] }, { roleId: "verifier", bots: [reviewer.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);

    await h.holdLead(lead, "Build the refund flow in two slices.");
    const slices: string[] = [];
    for (const name of ["A", "B"]) {
      const delegated = await h.proxyCall(lead.threadId, "delegate", {
        bot_id: builder.id, title: `Refund slice ${name}`, risk: "high", risk_reason: "it moves customers' money",
        brief: { goal: `Build refund slice ${name}.`, done_check: "the refund tests pass" },
      });
      expect(delegated.isError, delegated.text).toBe(false);
      slices.push(runIdIn(delegated.text));
    }
    h.release(lead.threadId);
    const leadPrompts = promptsOf(lead.threadId);

    // Each executor finishes done: its chain starts, its card is posted, the lead sleeps.
    for (const runId of slices) {
      await expect.poll(() => threadOf(runId), { timeout: 30_000 }).not.toBe("");
      await launched(threadOf(runId));
      const submitted = await h.proxyCall(threadOf(runId), "submit_result", { status: "done", summary: "built and tested" });
      expect(submitted.isError, submitted.text).toBe(false);
      h.release(threadOf(runId));
    }
    for (const runId of slices) await expect.poll(() => h.query("SELECT review_state FROM runs WHERE id = ?", runId)[0]?.review_state, { timeout: 30_000 }).toBe("pending");

    // Both reviews are queued and start on the reviewer, a child of the run each reviews.
    for (const runId of slices) await expect.poll(() => threadOf(reviewOf(runId)), { timeout: 30_000 }).not.toBe("");
    for (const runId of slices) expect(h.query("SELECT parent_run_id, role_id FROM runs WHERE id = ?", reviewOf(runId))[0]).toEqual({ parent_run_id: runId, role_id: "verifier" });

    // The first review approves: its chain passes while the other still goes.
    const [first, second] = slices as [string, string];
    await launched(threadOf(reviewOf(first)));
    const approved = await h.proxyCall(threadOf(reviewOf(first)), "submit_result", { status: "done", summary: "it does what the brief says", verdict: "approve", findings: [] });
    expect(approved.isError, approved.text).toBe(false);
    h.release(threadOf(reviewOf(first)));
    await expect.poll(() => chainState(first), { timeout: 30_000 }).toBe("passed");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(promptsOf(lead.threadId)).toBe(leadPrompts);

    // The last review approves: the lead is woken once.
    await launched(threadOf(reviewOf(second)));
    expect((await h.proxyCall(threadOf(reviewOf(second)), "submit_result", { status: "done", summary: "fine", verdict: "approve", findings: [{ severity: "minor", text: "a log line", evidence: "the refund handler logs the amount twice", breaks: "none" }] })).isError).toBe(false);
    h.release(threadOf(reviewOf(second)));
    await expect.poll(() => chainState(second), { timeout: 30_000 }).toBe("passed");
    await expect.poll(() => promptsOf(lead.threadId), { timeout: 30_000 }).toBe(leadPrompts + 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(promptsOf(lead.threadId)).toBe(leadPrompts + 1);
    expect(h.query("SELECT key FROM outbox WHERE key LIKE 'chain_end:%'")).toHaveLength(2);
    h.release(lead.threadId);
  }, 180_000);

  it("a review that sends work back: its bot fixes it in the chat it did it in, on the same engine session, and the next review passes it", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Fix lead", "gated", model);
    const builder = await h.createBot("Fix builder", "gated", model);
    const spare = await h.createBot("Spare builder", "gated", model);
    const reviewer = await h.createBot("Fix reviewer", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [builder.id, spare.id] }, { roleId: "verifier", bots: [reviewer.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);

    await h.holdLead(lead, "Build the export.");
    const delegated = await h.proxyCall(lead.threadId, "delegate", {
      bot_id: builder.id, title: "Export", risk: "high", risk_reason: "it moves customers' money", brief: { goal: "Build the export.", done_check: "the export tests pass" },
    });
    expect(delegated.isError, delegated.text).toBe(false);
    const work = runIdIn(delegated.text);
    h.release(lead.threadId);
    await expect.poll(() => threadOf(work), { timeout: 30_000 }).not.toBe("");
    const chat = threadOf(work);
    await launched(chat);
    expect((await h.proxyCall(chat, "submit_result", { status: "done", summary: "built and tested" })).isError).toBe(false);
    h.release(chat);
    await expect.poll(() => reviewOf(work), { timeout: 30_000 }).not.toBe("");
    await expect.poll(() => threadOf(reviewOf(work)), { timeout: 30_000 }).not.toBe("");
    const prompts = promptsOf(chat);

    // The next turn in that chat holds, too.
    rmSync(join(h.gates, `${chat}.gate`), { force: true });
    rmSync(join(h.gates, `${chat}.json`), { force: true });
    const review = threadOf(reviewOf(work));
    await launched(review);
    const sentBack = await h.proxyCall(review, "submit_result", { status: "done", summary: "one case is wrong", verdict: "changes",
      findings: [{ severity: "blocking", text: "an empty export fails", evidence: "the empty case throws", breaks: "Build the export." }] });
    expect(sentBack.isError, sentBack.text).toBe(false);
    h.release(review);

    const fixOf = () => h.query("SELECT * FROM runs WHERE previous_run_id = ?", work)[0] as { id: string; bot_id: string; thread_id: string; status: string; requested_json: string } | undefined;
    await expect.poll(() => fixOf()?.status, { timeout: 30_000 }).toBe("running");
    expect(fixOf()).toMatchObject({ bot_id: builder.id, thread_id: chat, requested_json: h.query("SELECT requested_json FROM runs WHERE id = ?", work)[0]!.requested_json });
    await expect.poll(() => promptsOf(chat), { timeout: 30_000 }).toBe(prompts + 1);
    await launched(chat);
    const told = readFileSync(join(h.gates, `${chat}.prompts.jsonl`), "utf8").trim().split("\n").at(-1)!;
    expect(told).toContain("in this same chat");
    expect(told).toContain("an empty export fails");
    // The engine goes on in its own session, so it still has what it read.
    const { argv } = JSON.parse(readFileSync(join(h.gates, `${chat}.json`), "utf8")) as { argv: string[] };
    expect(argv).toContain("--resume");

    const finding = h.query("SELECT id FROM review_findings WHERE chain_id = ?", work)[0]!.id;
    const fixed = await h.proxyCall(chat, "submit_result", { status: "done", summary: "the empty case works", finding_responses: [{ finding_id: finding, response: "fixed", evidence: "the empty case has a test" }] });
    expect(fixed.isError, fixed.text).toBe(false);
    h.release(chat);
    const fix = fixOf()!.id;
    await expect.poll(() => h.query("SELECT status FROM runs WHERE id = ?", fix)[0]?.status, { timeout: 30_000 }).toBe("succeeded");
    // The first run keeps its own result.
    expect(String(h.query("SELECT result_json FROM runs WHERE id = ?", work)[0]!.result_json)).toContain("built and tested");
    await expect.poll(() => { const thread = threadOf(reviewOf(work)); return thread !== "" && thread !== review; }, { timeout: 30_000 }).toBe(true);
    const second = threadOf(reviewOf(work));
    expect(h.query("SELECT parent_run_id FROM runs WHERE id = ?", reviewOf(work))[0]).toEqual({ parent_run_id: fix });
    await launched(second);
    const passed = await h.proxyCall(second, "submit_result", { status: "done", summary: "fine", verdict: "approve", findings: [], breaks_fixed: [{ finding_id: finding, evidence: "the empty case passes now" }] });
    expect(passed.isError, passed.text).toBe(false);
    h.release(second);
    await expect.poll(() => chainState(work), { timeout: 30_000 }).toBe("passed");
    h.release(lead.threadId);
  }, 180_000);
});
