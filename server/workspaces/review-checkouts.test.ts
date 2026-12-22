// A4 acceptance tests: a review checkout is writable and throwaway. A tool
// writes next to a source file there (pnpm's `_tmp_<pid>_<hash>` next to
// package.json is the case that failed), the reviewed workspace never sees
// it, a moved HEAD refuses the verdict, changed files are named in the
// chain, and the checkout is discarded when its last run ends. Fixture
// repositories in temporary folders; no engine and no server run.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH } from "../routing/delegate-internal.ts";
import { chainReport, checkoutRules, type ChainStepRow, type ReviewChain } from "../routing/review-chain.ts";
import type { Run } from "../routing/runs.ts";
import type { BotRecord } from "../store.ts";
import { workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { setTreeWritable } from "./git-kind.ts";
import { createReviewCheckouts } from "./review-checkouts.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

/** Waits until `done()` holds; discarding runs after the ending commit. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !done(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

/** A slice with one commit, and a review checkout of that commit. */
async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const slice = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/a4-built" });
  const slicePath = fixture.gitKind.pathOf(slice.id);
  writeFileSync(join(slicePath, "package.json"), "{\"name\":\"fixture\"}\n");
  writeFileSync(join(slicePath, "sum.js"), "module.exports = (a, b) => a + b;\n");
  worktreeGit(slicePath, "add", "-A");
  worktreeGit(slicePath, "commit", "-q", "-m", "build it");
  const sha = worktreeGit(slicePath, "rev-parse", "HEAD").trim();
  const review = await fixture.gitKind.createReview({ projectId: fixture.projectId, componentId: "app", sha });
  const reviewPath = fixture.gitKind.pathOf(review.id);
  let sessions = 0;
  const run = (workspaceId: string) => fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" },
    selectionSource: "lead", roleId: "verifier", botId: "bot-verifier", threadId: `t-${++sessions}`, sessionKey: `s-${sessions}`, workspaceId });
  const worktrees = () => execFileSync("git", [`--git-dir=${join(fixture.repo, ".pgit")}`, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  return { ...fixture, slice, slicePath, sha, review, reviewPath, run, worktrees };
}

/** A tool that writes a temp file next to the file it reads, the way pnpm
 * writes `_tmp_<pid>_<hash>` next to package.json, run in `cwd`. */
const writeNextTo = (cwd: string) => execFileSync(process.execPath,
  ["-e", "const fs = require('fs'); fs.readFileSync('package.json'); fs.writeFileSync(`_tmp_${process.pid}_probe`, 'x'); console.log(`_tmp_${process.pid}_probe`);"],
  { cwd, encoding: "utf8" }).trim();

describe("a review checkout is writable and throwaway (A4)", () => {
  it("a tool writes a temp file next to a source file there, and the reviewed workspace is untouched", async () => {
    const { gitKind, slice, slicePath, sha, review, reviewPath } = await setUp();
    expect(review).toMatchObject({ purpose: "review", baseSha: sha, headSha: sha, state: "ready", stateReason: expect.stringMatching(/tools may write here; it is discarded when its review ends/) });
    const written = writeNextTo(reviewPath);
    expect(written).toMatch(/^_tmp_\d+_probe$/);
    expect(existsSync(join(reviewPath, written))).toBe(true);
    // A test run updating a snapshot changes a tracked file.
    writeFileSync(join(reviewPath, "sum.js"), "module.exports = (a, b) => b + a;\n");
    expect(existsSync(join(slicePath, written))).toBe(false);
    expect(readFileSync(join(slicePath, "sum.js"), "utf8")).toBe("module.exports = (a, b) => a + b;\n");
    expect((await gitKind.status(slice.id)).paths).toEqual([]);
    expect(await gitKind.reviewCheck(review.id)).toEqual({ reviewed: sha, head: sha, moved: false, changed: [written, "sum.js"].sort() });
  });

  it("a commit in the checkout moves HEAD from the reviewed commit, and reviewCheck says so with the files it changed", async () => {
    const { gitKind, sha, slice, review, reviewPath } = await setUp();
    writeFileSync(join(reviewPath, "fix.js"), "fixed by the reviewer\n");
    worktreeGit(reviewPath, "add", "-A");
    worktreeGit(reviewPath, "commit", "-q", "-m", "the reviewer fixed it");
    const moved = await gitKind.reviewCheck(review.id);
    expect(moved).toMatchObject({ reviewed: sha, moved: true, changed: ["fix.js"] });
    expect(moved.head).not.toBe(sha);
    await expect(gitKind.reviewCheck(slice.id)).rejects.toThrow(/is no review checkout/);
  });

  it("is discarded when its last run ends, with what its tools left; a run still working there keeps it", async () => {
    const { hdb, runs, workspaces, gitKind, review, reviewPath, run, worktrees } = await setUp();
    const checkouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind });
    writeNextTo(reviewPath);
    writeFileSync(join(reviewPath, "sum.js"), "changed by a test run\n");
    const first = run(review.id);
    const second = run(review.id);
    runs.transition(first.id, "running");
    runs.transition(first.id, "succeeded");
    checkouts.runEnded(runs.get(first.id)!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(reviewPath)).toBe(true);
    runs.transition(second.id, "cancelled");
    checkouts.runEnded(runs.get(second.id)!);
    await until(() => workspaces.get(review.id)?.state === "removed");
    expect(existsSync(reviewPath)).toBe(false);
    expect(worktrees()).not.toContain(reviewPath);
  });

  it("a run that fails and is retried in the same transaction keeps its checkout for the retry", async () => {
    const { hdb, runs, workspaces, gitKind, review, reviewPath, run } = await setUp();
    const checkouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind });
    const failing = run(review.id);
    runs.transition(failing.id, "running");
    const retry = runs.atomic(() => {
      runs.transition(failing.id, "failed", { failureClass: "rate_limit", reason: "limit" });
      checkouts.runEnded(runs.get(failing.id)!);
      return runs.retryWith(failing.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(retry.workspaceId).toBe(review.id);
    expect(existsSync(reviewPath)).toBe(true);
    expect(workspaces.get(review.id)?.state).toBe("ready");
  });

  it("the boot sweep discards review checkouts no unfinished run works in, read-only ones from before A4 included", async () => {
    const { hdb, runs, workspaces, gitKind, projectId, sha, review, reviewPath, run } = await setUp();
    const busy = await gitKind.createReview({ projectId, componentId: "app", sha });
    runs.transition(run(busy.id).id, "running");
    const legacy = await gitKind.createReview({ projectId, componentId: "app", sha });
    const legacyPath = gitKind.pathOf(legacy.id);
    setTreeWritable(legacyPath, false);
    expect(lstatSync(legacyPath).mode & 0o200).toBe(0);
    const ended = run(review.id);
    runs.transition(ended.id, "cancelled");
    const checkouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind });
    expect((await checkouts.sweep()).sort()).toEqual([review.id, legacy.id].sort());
    expect(existsSync(reviewPath)).toBe(false);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(gitKind.pathOf(busy.id))).toBe(true);
    expect(workspaces.get(busy.id)?.state).toBe("ready");
  });

  it("removes nothing outside the repository's own worktree entries", async () => {
    const { gitKind, workspaces, review, reviewPath } = await setUp();
    // A checkout whose .git pointer names a folder outside the repository.
    const elsewhere = join(reviewPath, "..", "not-a-worktree-entry");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(reviewPath, ".git"), `gitdir: ${elsewhere}\n`);
    expect((await gitKind.remove(review.id)).state).toBe("kept");
    expect(workspaces.get(review.id)?.stateReason).toMatch(/is not under/);
    expect(existsSync(reviewPath)).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe("a review's verdict is about the commit it was given (A4)", () => {
  async function submitting() {
    const fixture = await setUp();
    const run = fixture.run(fixture.review.id);
    fixture.runs.transition(run.id, "running");
    const submitted: unknown[] = [];
    const spine = {
      runs: fixture.runs, workspaces: fixture.workspaces, gitKind: fixture.gitKind, projects: fixture.projects,
      checks: { commandsFor: () => [] }, chains: { stepOf: () => null },
      delegations: { live: () => fixture.runs.get(run.id), submit: (_thread: string, _bot: string, result: unknown) => { submitted.push(result); return { ok: true, value: fixture.runs.get(run.id) }; } },
    };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const caller = { threadId: run.threadId!, depth: 9, openedThreads: 0, delegatedRunId: run.id };
    const call = (body: unknown) => handle("POST", DELEGATED_RESULT_PATH, async () => body, caller, { id: "bot-verifier" } as BotRecord);
    return { ...fixture, submitted, call };
  }

  it("refuses a done while HEAD is moved, says how to put it back, and takes it once HEAD is back", async () => {
    const { call, submitted, reviewPath, sha } = await submitting();
    worktreeGit(reviewPath, "commit", "-q", "--allow-empty", "-m", "moved");
    const refused = await call({ status: "done", summary: "looks fine" });
    expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining(`git checkout --detach ${sha}`) } });
    expect(submitted).toEqual([]);
    // No verdict, nothing to refuse: a partial is taken where it stands.
    expect(await call({ status: "partial", summary: "could not finish" })).toMatchObject({ status: 200 });
    worktreeGit(reviewPath, "checkout", "-q", "--detach", sha);
    expect(await call({ status: "done", summary: "looks fine" })).toMatchObject({ status: 200 });
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toMatchObject({ status: "done" });
    expect(submitted[1]).not.toHaveProperty("checkoutChanged");
  });

  it("takes a verdict whose tools changed files, and names them on the result", async () => {
    const { call, submitted, reviewPath } = await submitting();
    const written = writeNextTo(reviewPath);
    expect(await call({ status: "done", summary: "tests pass" })).toMatchObject({ status: 200 });
    expect(submitted).toEqual([expect.objectContaining({ checkoutChanged: [written] })]);
  });

  it("the chain report names the files a review run changed in its checkout", () => {
    const chain = { id: "w", workRunId: "w", anchorRunId: "w", state: "passed", risk: "normal", round: 1, rounds: 2, endReason: null, sampled: false, groupId: null } as unknown as ReviewChain;
    const review = { id: "r1", status: "succeeded", result: { status: "done", summary: "ok", artifacts: [], openQuestions: [], proposedSplit: [], checkoutChanged: ["_tmp_1_probe", "sum.js"] } } as unknown as Run;
    const steps = [{ runId: "r1", chainId: "w", step: "review", round: 1, reviewedRunId: "w", verdict: "approve", diversity: null }] as ChainStepRow[];
    const report = chainReport(chain, { get: (id) => (id === "r1" ? review : null) }, steps, []);
    expect(report).toContain("review run r1 changed files in its throwaway checkout (discarded, never in the reviewed work): _tmp_1_probe, sum.js");
    expect(checkoutRules("a".repeat(40))).not.toMatch(/read-only/);
  });
});
