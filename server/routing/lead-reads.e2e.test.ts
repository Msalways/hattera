// Easy work that the lead reads itself (assurance.ts leadReads), end to end
// (CI only: it starts the server). A real project with a test command that
// Hattera tried, a real work copy and commit, and Hattera's own run of that
// test on it. The lead wakes once, with the whole change and what it said
// matters, and no review starts. The same work at a normal level is reviewed.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { fixtureRepo, mainGit, OWNER, worktreeGit } from "../testing/workspace-fixture.ts";

const MATTERS = "Files written before today still open";

type Bot = Awaited<ReturnType<SpineHarness["createBot"]>>;

describe.skipIf(process.platform === "win32")("easy work that the lead reads itself", () => {
  let h: SpineHarness;
  let repo: string;
  let models: string[];

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-lead-reads-", seededInstances: 1, listsExactModels: true, threads: { maxConcurrentPerBot: 2 }, instances: () => ({}) });
    repo = fixtureRepo({ setup: null });
    models = (await h.usableModels()).map((entry) => entry.model).sort();
    const every = (await h.pool()).entries.filter((entry: any) => entry.instanceId === "gated" && entry.usable).map((entry: any) => entry.model as string);
    const placed = await h.api("PATCH", "/api/routing/pool", { entries: every.map((model: string) =>
      model === models[0] ? { instanceId: "gated", model, level: "easy", status: "in_pool" }
        : model === models[1] ? { instanceId: "gated", model, level: "normal", status: "in_pool" }
        : { instanceId: "gated", model, status: "removed_by_owner" }) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    expect((await h.api("PUT", "/api/routing/review-sampling", { rate: 0 })).status).toBe(200);
  }, 90_000);

  afterAll(async () => { await h?.stop(); });

  const threadOf = (runId: string): string => String(h.query("SELECT thread_id FROM runs WHERE id = ?", runId)[0]?.thread_id ?? "");
  const worktreeOf = (branch: string, from: string): string => {
    const block = mainGit(from, "worktree", "list", "--porcelain").split("\n\n").find((found) => found.includes(`branch refs/heads/${branch}`)) ?? "";
    return /^worktree (.+)$/m.exec(block)?.[1] ?? "";
  };

  const handOut = async (lead: Bot, builder: Bot, key: string, difficulty: string, project = "fixture") => {
    const delegated = await h.proxyCall(lead.threadId, "delegate", { bot_id: builder.id, role: "builder", difficulty, difficulty_reason: "one word", title: key,
      brief: { goal: `Write ${key}.`, done_check: "the tests pass", matters: [MATTERS] }, workspace: { project, purpose: "slice", slice_key: key } });
    expect(delegated.isError, delegated.text).toBe(false);
    return { key, runId: /\[run id: ([\w-]+)\]/.exec(delegated.text)?.[1] ?? "" };
  };
  const finish = async ({ key, runId }: { key: string; runId: string }, work = (path: string) => writeFileSync(join(path, `${key}.txt`), `the words of ${key}\n`), from = repo) => {
    await expect.poll(() => threadOf(runId), { timeout: 30_000 }).not.toBe("");
    await expect.poll(() => h.dumpOf(threadOf(runId))?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 30_000 }).toBeTruthy();
    const path = worktreeOf(`hattera/${key}`, from);
    work(path);
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", key);
    const submitted = await h.proxyCall(threadOf(runId), "submit_result", { status: "done", summary: `${key} written` });
    expect(submitted.isError, submitted.text).toBe(false);
    h.release(threadOf(runId));
    await expect.poll(() => h.query("SELECT status FROM runs WHERE id = ?", runId)[0]?.status, { timeout: 60_000 }).toBe("succeeded");
    return { runId, wake: String(h.query("SELECT payload_json FROM outbox WHERE key = ?", `wake:${runId}`)[0]?.payload_json ?? "") };
  };
  /** The turn that handed work out is over, and the one the lead wakes for is
   * held until the test is done with it. */
  const wakeHeld = async (lead: Bot) => {
    h.release(lead.threadId);
    await expect.poll(async () => Boolean((await h.botState(lead.id))?.busy), { timeout: 30_000 }).toBe(false);
    for (const end of ["gate", "json"]) rmSync(join(h.gates, `${lead.threadId}.${end}`), { force: true });
  };
  const register = async (name: string, path: string, cmd: string[]) => {
    const registered = await h.api("POST", "/api/projects", { name, components: [{ componentId: "app", path, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER,
      commands: [{ kind: "test", cmd, cwdRel: "." }] }] });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    const tryPath = `/api/projects/${registered.body.project.id}/components/app/try`;
    expect((await h.api("POST", tryPath, {})).status).toBe(202);
    await expect.poll(async () => JSON.stringify((await h.api("GET", tryPath)).body), { timeout: 60_000 }).toContain('"outcome":"passed"');
  };

  it("wakes the lead with the change and starts no review; the same work at a normal level gets one", async () => {
    const lead = await h.createBot("Lead", "gated", models[1]!);
    const builder = await h.createBot("Builder", "gated", models[1]!);
    const reviewer = await h.createBot("Reviewer", "gated", models[1]!);
    expect((await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [builder.id] }, { roleId: "verifier", bots: [reviewer.id] }] })).status).toBe(200);
    await register("fixture", repo, ["node", "-e", "process.exit(0)"]);

    await h.holdLead(lead, "Rename two things.");
    const given = await handOut(lead, builder, "easy-words", "easy");
    // A run starts when the turn that handed it out is over, and the lead wakes
    // when all its runs are: the easy work goes alone.
    await wakeHeld(lead);

    const easy = await finish(given);
    expect(h.query("SELECT work_level FROM route_decisions d JOIN runs r ON r.route_decision_id = d.id WHERE r.id = ?", easy.runId)).toEqual([{ work_level: "easy" }]);
    expect(easy.wake).toContain("You are its reader.");
    expect(easy.wake).toContain("+the words of easy-words");
    expect(easy.wake).toContain(MATTERS);
    expect(h.query("SELECT id FROM review_chains WHERE id = ?", easy.runId)).toEqual([]);
    expect(h.query("SELECT lead_read FROM runs WHERE id = ?", easy.runId)).toEqual([{ lead_read: "due" }]);

    // Its report reaches the lead in the turn that it wakes, and what the lead
    // sends back is kept as found wrong.
    const again = await h.proxyCall(lead.threadId, "delegate", { bot_id: builder.id, role: "builder", title: "easy-words again", previous_run: easy.runId,
      brief: { goal: "Write easy-words.", done_check: "the tests pass" }, workspace: { project: "fixture", purpose: "slice", slice_key: "easy-words" } });
    expect(again.isError, again.text).toBe(false);
    expect(readFileSync(join(h.gates, `${lead.threadId}.prompts.jsonl`), "utf8").trim().split("\n").at(-1)).toContain("+the words of easy-words");
    expect(h.query("SELECT lead_read FROM runs WHERE id = ?", easy.runId)).toEqual([{ lead_read: "sent_back" }]);
    const redo = /\[run id: ([\w-]+)\]/.exec(again.text)?.[1] ?? "";
    expect(String(h.query("SELECT brief_json FROM runs WHERE id = ?", redo)[0]?.brief_json)).toContain(MATTERS);

    // The same work at a normal level is read by a second bot.
    const other = await handOut(lead, builder, "normal-words", "normal");
    h.release(lead.threadId);
    const normal = await finish(other);
    expect(normal.wake).not.toContain("You are its reader.");
    expect(h.query("SELECT sampled FROM review_chains WHERE id = ?", normal.runId)).toEqual([{ sampled: 0 }]);
  }, 180_000);

  it("holds work whose old test no longer passes until the lead, its reader, says it is right", async () => {
    const lead = await h.createBot("Second lead", "gated", models[1]!);
    const builder = await h.createBot("Second builder", "gated", models[1]!);
    const shop = fixtureRepo({ setup: null });
    const files = (name: string) => (path: string) => {
      writeFileSync(join(path, "total.mjs"), `export const ${name} = (a, b) => a + b;\n`);
      writeFileSync(join(path, "total.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { ${name} } from "./total.mjs";\ntest("adds", () => assert.equal(${name}(1, 2), 3));\n`);
    };
    files("total")(shop);
    mainGit(shop, "add", "-A");
    mainGit(shop, "commit", "-q", "-m", "total");
    await register("shop", shop, ["node", "--test"]);

    await h.holdLead(lead, "Rename total.");
    const given = await handOut(lead, builder, "rename-total", "easy", "shop");
    await wakeHeld(lead);
    const done = await finish(given, files("orderTotal"), shop);
    expect(done.wake).toContain("You are its reader.");
    expect(done.wake).toContain("With those tests as they were, it does not pass");
    expect(h.query("SELECT id FROM review_chains WHERE id = ?", done.runId)).toEqual([]);

    const merge = () => h.proxyCall(lead.threadId, "integrate", { runs: [done.runId] });
    expect((await merge()).text).toContain("have not said that it is right");
    const word = await h.proxyCall(lead.threadId, "request_review", { run_id: done.runId });
    expect(word.isError, word.text).toBe(false);
    expect(h.query("SELECT lead_read FROM runs WHERE id = ?", done.runId)).toEqual([{ lead_read: "approved" }]);
    expect((await merge()).text).not.toContain("have not said that it is right");
    expect(h.query("SELECT merged_at IS NOT NULL AS merged FROM runs WHERE id = ?", done.runId)).toEqual([{ merged: 1 }]);
  }, 180_000);
});
