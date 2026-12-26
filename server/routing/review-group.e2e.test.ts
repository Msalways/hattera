// Assurance routing, slice 3b, end to end (CI only: it starts the server):
// a lead splits work into two slices of one review group; neither slice is
// reviewed at its end; the last slice's end wakes the lead once, saying the
// group awaits request_review; the lead integrates both and calls
// request_review; one review of the integration head runs; its end sets
// both slices' review state and wakes the lead once more (plan scenario C3).
// The real harness with the routing spine on and the gated fake Claude:
// every turn is held until the test writes its gate, and each turn's prompt
// is written to <gates>/<thread>.prompts.jsonl, so the lead's wakes are
// counted, not raced. The slices' commits are made by the test in their
// worktrees (the fake engine writes no files). The project is a fixture
// repository in a temporary folder; nothing is pushed.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { fixtureRepo, mainGit, OWNER, worktreeGit } from "../testing/workspace-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("a review group's integration is reviewed once (assurance-routing slice 3b, C3)", () => {
  let h: SpineHarness;
  let repo: string;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-review-group-", seededInstances: 1, listsExactModels: true, threads: { maxConcurrentPerBot: 2 }, instances: () => ({}) });
    repo = fixtureRepo({ setup: null });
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
  /** The worktree of a slice branch, from git itself. */
  const worktreeOf = (branch: string): string => {
    const blocks = mainGit(repo, "worktree", "list", "--porcelain").split("\n\n");
    const block = blocks.find((found) => found.includes(`branch refs/heads/${branch}`)) ?? "";
    return /^worktree (.+)$/m.exec(block)?.[1] ?? "";
  };

  it("defers both slices' reviews, tells the lead the group awaits request_review, and reviews the integration head once", async () => {
    const model = ((await h.pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);
    const reviewer = await h.createBot("Reviewer", "gated", model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [builder.id] }, { roleId: "verifier", bots: [reviewer.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const registered = await h.api("POST", "/api/projects", { name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);

    await h.holdLead(lead, "Build the refund flow in two slices, reviewed together.");
    const slices: { runId: string; key: string }[] = [];
    for (const key of ["refund-a", "refund-b"]) {
      const delegated = await h.proxyCall(lead.threadId, "delegate", {
        bot_id: builder.id, title: `Refund ${key}`, review_group: "refunds",
        brief: { goal: `Build ${key}.`, done_check: "the refund tests pass" },
        workspace: { project: "fixture", purpose: "slice", slice_key: key },
      });
      expect(delegated.isError, delegated.text).toBe(false);
      expect(delegated.text).toContain('review group "refunds"');
      slices.push({ runId: runIdIn(delegated.text), key });
    }
    h.release(lead.threadId);
    // The lead's first turn ends. Its gate file stays, and a gate that exists
    // lets every later turn on the thread finish at once, so the wake turn
    // would end before the lead could integrate in it, and nothing honours
    // its bearer between turns. Close the gate (and drop the first turn's
    // launch dump) so the wake turn is held until the test releases it.
    await expect.poll(async () => Boolean((await h.botState(lead.id))?.busy), { timeout: 30_000 }).toBe(false);
    rmSync(join(h.gates, `${lead.threadId}.gate`), { force: true });
    rmSync(join(h.gates, `${lead.threadId}.json`), { force: true });
    const before = promptsOf(lead.threadId);

    // Each slice commits its part and ends done: no review starts.
    for (const { runId, key } of slices) {
      await expect.poll(() => threadOf(runId), { timeout: 30_000 }).not.toBe("");
      await launched(threadOf(runId));
      const path = worktreeOf(`hattera/${key}`);
      expect(path).not.toBe("");
      writeFileSync(join(path, `${key}.txt`), `${key}\n`);
      worktreeGit(path, "add", "-A");
      worktreeGit(path, "commit", "-q", "-m", key);
      const submitted = await h.proxyCall(threadOf(runId), "submit_result", { status: "done", summary: `${key} built` });
      expect(submitted.isError, submitted.text).toBe(false);
      h.release(threadOf(runId));
    }
    for (const { runId } of slices) {
      await expect.poll(() => h.query("SELECT status, review_state, review_deferred_at IS NOT NULL AS deferred FROM runs WHERE id = ?", runId)[0], { timeout: 30_000 })
        .toEqual({ status: "succeeded", review_state: "none", deferred: 1 });
    }
    expect(h.query("SELECT key FROM outbox WHERE kind = 'start_review'")).toEqual([]);

    // The last slice's end wakes the lead once: its group awaits request_review.
    await expect.poll(() => promptsOf(lead.threadId), { timeout: 30_000 }).toBe(before + 1);
    const wakeOfLast = String(h.query("SELECT payload_json FROM outbox WHERE key = ?", `wake:${slices[1]!.runId}`)[0]?.payload_json ?? "");
    expect(wakeOfLast).toContain("await the group's review");

    // In that turn the lead integrates both and asks for the group's review.
    await launched(lead.threadId);
    const merged = await h.proxyCall(lead.threadId, "integrate", { runs: slices.map((slice) => slice.runId) });
    expect(merged.isError, merged.text).toBe(false);
    expect(merged.text).toContain("2 of 2 merged");
    const workspaceId = /\[workspace ([\w-]+)\]/.exec(merged.text)?.[1] ?? "";
    const asked = await h.proxyCall(lead.threadId, "request_review", { group: "refunds", workspace_id: workspaceId });
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.text).toContain("Hattera reviews the integration");
    // A second call is the same review.
    expect((await h.proxyCall(lead.threadId, "request_review", { group: "refunds", workspace_id: workspaceId })).text).toContain("already under way");
    h.release(lead.threadId);
    const chainId = String(h.query("SELECT id FROM review_chains WHERE group_id IS NOT NULL")[0]?.id ?? "");
    expect(chainId).not.toBe("");
    for (const { runId } of slices) expect(h.query("SELECT review_state FROM runs WHERE id = ?", runId)[0]?.review_state).toBe("pending");

    // One review run, on the reviewer, on a checkout of the integration head.
    const reviewRun = async () => String(h.query("SELECT run_id FROM review_runs WHERE chain_id = ? AND step = 'review'", chainId)[0]?.run_id ?? "");
    await expect.poll(reviewRun, { timeout: 30_000 }).not.toBe("");
    const review = await reviewRun();
    await expect.poll(() => threadOf(review), { timeout: 30_000 }).not.toBe("");
    await launched(threadOf(review));
    const afterRequest = promptsOf(lead.threadId);
    const approved = await h.proxyCall(threadOf(review), "submit_result", { status: "done", summary: "the two slices fit together", verdict: "approve", findings: [] });
    expect(approved.isError, approved.text).toBe(false);
    h.release(threadOf(review));

    // Its end sets both slices passed and wakes the lead once.
    await expect.poll(() => h.query("SELECT state FROM review_chains WHERE id = ?", chainId)[0]?.state, { timeout: 30_000 }).toBe("passed");
    for (const { runId } of slices) expect(h.query("SELECT review_state FROM runs WHERE id = ?", runId)[0]?.review_state).toBe("passed");
    await expect.poll(() => promptsOf(lead.threadId), { timeout: 30_000 }).toBe(afterRequest + 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(promptsOf(lead.threadId)).toBe(afterRequest + 1);
    expect(h.query("SELECT key FROM outbox WHERE key LIKE 'chain_end:%'")).toEqual([{ key: `chain_end:${chainId}` }]);
    h.release(lead.threadId);
  }, 240_000);
});
