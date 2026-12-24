// P2-20 acceptance tests: delegated runs in workspaces, on fixture
// repositories in temporary folders (git in `.pgit`). Slices get their own
// worktree and branch and one writer at a time; a verifier gets a read-only
// checkout at the builder's head; merges take the integration lease one at
// a time; the harness stamps the head and the diff stat; engines in a
// workspace get the component's identity. No engine and no server run: the
// stores are wired as the spine wires them.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { setCliWorkspaceEnv, spawnCli } from "../procs.ts";
import { delegationRight, createDelegateInternal, DELEGATED_RESULT_PATH } from "../routing/delegate-internal.ts";
import { leadReport, parseDelegateRequest } from "../routing/delegate.ts";
import type { Run } from "../routing/runs.ts";
import type { BotRecord } from "../store.ts";
import { mainGit, OWNER, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { handoverText, parseWorkspaceAsk, resolveWorkspace, runProject } from "./delegated.ts";
import { workspaceProcessEnv } from "./git-kind.ts";

const opened: Hdb[] = [];
afterEach(() => {
  setCliWorkspaceEnv(null);
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});
const settled = () => new Promise<void>((done) => setTimeout(done, 0));

async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  mainGit(fixture.repo, "branch", "integration");
  await fixture.projects.editComponent(fixture.projectId, "app", { integrationBranch: "integration" });
  const deps = { projects: fixture.projects, workspaces: fixture.workspaces, gitKind: fixture.gitKind };
  const granted: string[] = [];
  // The dispatcher: a run handed the lease starts.
  const leases = fixture.leases;
  let sessions = 0;
  const run = (workspaceId: string, roleId = "builder") => fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" },
    selectionSource: "lead", roleId, botId: `bot-${roleId}`, threadId: `t-${++sessions}`, sessionKey: `s-${sessions}`, workspaceId });
  return { ...fixture, deps, granted, leases, run };
}

describe("delegated runs in workspaces (P2-20)", () => {
  it("two builder runs on two slice keys of one project: two worktrees, two branches, and no file of one in the other", async () => {
    const { deps, gitKind, run, leases } = await setUp();
    const [a, b] = await Promise.all([
      resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-a" }, { writerClass: "writer", relatedHeadSha: null }),
      resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-b" }, { writerClass: "writer", relatedHeadSha: null }),
    ]);
    expect(a!.id).not.toBe(b!.id);
    expect([a!.branch, b!.branch]).toEqual(["hattera/p2-a", "hattera/p2-b"]);
    expect(leases.begin(run(a!.id).id)).toEqual({ granted: true });
    expect(leases.begin(run(b!.id).id)).toEqual({ granted: true });
    writeFileSync(join(gitKind.pathOf(a!.id), "only-a.txt"), "a\n");
    writeFileSync(join(gitKind.pathOf(b!.id), "only-b.txt"), "b\n");
    expect(existsSync(join(gitKind.pathOf(b!.id), "only-a.txt"))).toBe(false);
    expect(existsSync(join(gitKind.pathOf(a!.id), "only-b.txt"))).toBe(false);
    expect((await gitKind.diff(a!.id)).files.map((file) => file.path)).toEqual(["only-a.txt"]);
  });

  it("a slice named like an earlier one gets a worktree of its own on the next free branch, without the earlier one's uncommitted work (benchmark round 4)", async () => {
    const { deps, gitKind } = await setUp();
    const first = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-same" }, { writerClass: "writer", relatedHeadSha: null });
    writeFileSync(join(gitKind.pathOf(first.id), "left-over.txt"), "not committed\n");
    const second = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-same" }, { writerClass: "writer", relatedHeadSha: null });
    const third = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-same" }, { writerClass: "writer", relatedHeadSha: null });
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect([first.branch, second.branch, third.branch]).toEqual(["hattera/p2-same", "hattera/p2-same-2", "hattera/p2-same-3"]);
    expect(existsSync(join(gitKind.pathOf(second.id), "left-over.txt"))).toBe(false);
  });

  it("a branch the lead names is refused when it exists, rather than renamed", async () => {
    const { deps } = await setUp();
    await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-a", branch: "feature/x" }, { writerClass: "writer", relatedHeadSha: null });
    await expect(resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-b", branch: "feature/x" }, { writerClass: "writer", relatedHeadSha: null }))
      .rejects.toThrow(/branch feature\/x already exists/);
  });

  it("a redo goes on in its run's worktree and branch, waiting for the lease; a redo of a run in another component's or no workspace starts a new slice", async () => {
    const { deps, run, leases, runs, workspaces } = await setUp();
    const first = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-redo" }, { writerClass: "writer", relatedHeadSha: null });
    const again = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-redo-2" }, { writerClass: "writer", relatedHeadSha: null, previousWorkspaceId: first.id });
    expect(again.id).toBe(first.id);
    const fresh = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-redo" }, { writerClass: "writer", relatedHeadSha: null, previousWorkspaceId: null });
    expect(fresh.id).not.toBe(first.id);
    const one = run(first.id);
    const two = run(first.id);
    expect(leases.begin(one.id)).toEqual({ granted: true });
    runs.transition(one.id, "running");
    expect(leases.begin(two.id)).toMatchObject({ granted: false, position: 1 });
    expect(runs.get(two.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
    runs.transition(one.id, "succeeded");
    expect(workspaces.lease(first.id)?.holder).toBe(`run:${two.id}`);
  });

  it("the handover names the last run that worked there, its head and what it left; a clean worktree nobody worked in gets none", async () => {
    const { deps, gitKind } = await setUp();
    const workspace = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-hand" }, { writerClass: "writer", relatedHeadSha: null });
    const current = { rootRunId: "root-now" };
    const worked = { id: "run-a", status: "succeeded" as const, rootRunId: "root-other", started: true };
    // Waited for the lease, or was cancelled first: never worked there.
    const neverStarted = { id: "run-b", status: "cancelled" as const, rootRunId: "root-other", started: false };
    expect(await handoverText(gitKind, workspace, current, [])).toBe("");
    expect(await handoverText(gitKind, workspace, current, [neverStarted])).toBe("");
    expect(await handoverText(gitKind, workspace, current, [worked, neverStarted]))
      .toMatch(/for other work, last by run run-a \(succeeded\)\. Its head is [0-9a-f]{12}\. Nothing in it is uncommitted\.$/);
    writeFileSync(join(gitKind.pathOf(workspace.id), "half-done.txt"), "x\n");
    const told = await handoverText(gitKind, workspace, current, [worked, neverStarted]);
    expect(told).toContain("branch hattera/p2-hand");
    expect(told).toContain("last by run run-a");
    expect(told).toContain("1 uncommitted change(s) that no commit records: half-done.txt");
    expect(told).toContain("They are not this task's work until you have checked them");
    // A redo of the same work is told to carry on.
    const redo = await handoverText(gitKind, workspace, { rootRunId: "root-other" }, [worked]);
    expect(redo).toContain("an earlier attempt at this same work, last by run run-a");
    expect(redo).toContain("carry on from what is sound");
    // Leftovers with no run behind them are named too.
    expect(await handoverText(gitKind, workspace, current, [])).toContain("has uncommitted work that no run here recorded");
    const broken = { status: () => Promise.reject(new Error("no such worktree")), head: () => Promise.resolve("") };
    expect(await handoverText(broken, workspace, current, [worked])).toContain("Hattera could not read its state (no such worktree)");
  });

  it("slices named alike at the same moment get two branches, not a failure", async () => {
    const { deps } = await setUp();
    const made = await Promise.all([1, 2, 3].map(() => resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-race" }, { writerClass: "writer", relatedHeadSha: null })));
    expect(made.map((workspace) => workspace.branch).sort()).toEqual(["hattera/p2-race", "hattera/p2-race-2", "hattera/p2-race-3"]);
    expect(made.every((workspace) => workspace.state === "ready")).toBe(true);
  });

  it("a redo that names another branch than its run's worktree is refused, not silently moved", async () => {
    const { deps } = await setUp();
    const first = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-b1" }, { writerClass: "writer", relatedHeadSha: null });
    await expect(resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-b1", branch: "feature/other" }, { writerClass: "writer", relatedHeadSha: null, previousWorkspaceId: first.id }))
      .rejects.toThrow(/a redo goes on in its run's worktree, on branch hattera\/p2-b1/);
  });

  it("the verifier gets a read-only checkout at the builder's head, takes no lease, and a write there fails", async () => {
    const { deps, gitKind, run, leases, workspaces } = await setUp();
    const slice = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-built" }, { writerClass: "writer", relatedHeadSha: null });
    const path = gitKind.pathOf(slice.id);
    writeFileSync(join(path, "feature.txt"), "built\n");
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", "build it");
    const head = worktreeGit(path, "rev-parse", "HEAD").trim();
    await expect(resolveWorkspace(deps, { project: "fixture", purpose: "review" }, { writerClass: "writer", relatedHeadSha: head })).rejects.toThrow(/writer-class run does not review/);
    const review = await resolveWorkspace(deps, { project: "fixture", purpose: "review" }, { writerClass: "reader", relatedHeadSha: head });
    expect(review).toMatchObject({ purpose: "review", branch: null, headSha: head, state: "ready" });
    const reviewPath = gitKind.pathOf(review.id);
    expect(worktreeGit(reviewPath, "rev-parse", "HEAD").trim()).toBe(head);
    expect(() => writeFileSync(join(reviewPath, "feature.txt"), "changed by the verifier\n")).toThrow(/EACCES|EPERM/);
    expect(() => writeFileSync(join(reviewPath, "new-file.txt"), "x")).toThrow(/EACCES|EPERM/);
    expect(() => leases.begin(run(review.id, "verifier").id)).toThrow(/reader-class run|read-only review checkout/);
    expect(workspaces.lease(review.id)).toBeNull();
    // It can still go: write access comes back for git, never by force.
    expect((await gitKind.remove(review.id)).state).toBe("removed");
    // A reader-class run gets no writer workspace.
    await expect(resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-no" }, { writerClass: "reader", relatedHeadSha: null })).rejects.toThrow(/reader-class run does not write/);
  });

  it("two merge runs: the second waits for the integration workspace's lease", async () => {
    const { deps, run, leases, runs } = await setUp();
    const integration = await resolveWorkspace(deps, { project: "fixture", purpose: "integration" }, { writerClass: "writer", relatedHeadSha: null });
    expect(integration).toMatchObject({ purpose: "integration", branch: "integration" });
    expect((await resolveWorkspace(deps, { project: "fixture", purpose: "integration" }, { writerClass: "writer", relatedHeadSha: null })).id).toBe(integration.id);
    const first = run(integration.id);
    const second = run(integration.id);
    expect(leases.begin(first.id)).toEqual({ granted: true });
    expect(leases.begin(second.id)).toMatchObject({ granted: false });
    expect(runs.get(second.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
  });

  it("the result carries the head and the diff stat the harness read from git, whatever the model claims", async () => {
    const fixture = await setUp();
    const slice = await resolveWorkspace(fixture.deps, { project: "fixture", purpose: "slice", sliceKey: "p2-stamp" }, { writerClass: "writer", relatedHeadSha: null });
    const path = fixture.gitKind.pathOf(slice.id);
    writeFileSync(join(path, "one.txt"), "1\n2\n");
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", "one");
    writeFileSync(join(path, "untracked.bin"), Buffer.from([0, 1, 2, 0]));
    const head = worktreeGit(path, "rev-parse", "HEAD").trim();
    const run = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder",
      botId: "worker", threadId: "worker-thread", sessionKey: "worker-thread", workspaceId: slice.id });
    fixture.runs.transition(run.id, "running");
    const submitted: Run["result"][] = [];
    const spine = {
      runs: fixture.runs, workspaces: fixture.workspaces, gitKind: fixture.gitKind, checks: { commandsFor: () => [] },
      delegations: { live: () => fixture.runs.get(run.id), submit: (_thread: string, _bot: string, result: Run["result"]) => { submitted.push(result); return { ok: true, value: fixture.runs.get(run.id) }; } },
    };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const reply = await handle("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "built", headSha: "0000000", workspace: { headSha: "f00d", diff: { files: 99 } } }),
      { threadId: "worker-thread", depth: 9, openedThreads: 0, delegatedRunId: run.id }, { id: "worker" } as BotRecord);
    expect(reply?.status).toBe(200);
    expect(submitted).toEqual([expect.objectContaining({ workspace: { workspaceId: slice.id, purpose: "slice", branch: "hattera/p2-stamp", headSha: head, diff: { files: 2, added: 2, removed: 0 } } })]);
    const report = leadReport({ ...fixture.runs.get(run.id)!, actualModel: null }, { result: submitted[0] as never }, { tokens: null, durationMs: null });
    expect(report).toContain(`workspace: hattera/p2-stamp [${slice.id}] head ${head.slice(0, 12)} · 2 file(s) +2 -0`);
  });

  it("a run's project is the lead's, or its workspace's, and the two must agree (memory eval fix M1)", () => {
    expect(runProject("tidepool", null)).toEqual({ ok: true, value: "tidepool" });
    expect(runProject(undefined, { projectId: "fixture" })).toEqual({ ok: true, value: "fixture" });
    expect(runProject("fixture", { projectId: "fixture" })).toEqual({ ok: true, value: "fixture" });
    expect(runProject(undefined, null)).toEqual({ ok: true, value: undefined });
    expect(runProject("tidepool", { projectId: "fixture" })).toEqual({ ok: false, error: "project tidepool is not the project of the workspace the run works in (fixture)" });
  });

  it("a run without a workspace says it was not isolated", () => {
    const run = { id: "r1", threadId: "t", previousRunId: null, workspaceId: null, requested: { instanceId: "i", model: "m" }, actualModel: null, actualSource: "unknown" } as unknown as Run;
    expect(leadReport(run, { result: { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] } }, { tokens: null, durationMs: null }))
      .toContain("workspace: none (not isolated)");
  });

  it("an engine started in a workspace gets the component's identity; elsewhere its environment is left alone", async () => {
    const { deps, gitKind, workspaces, root } = await setUp();
    const slice = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-env" }, { writerClass: "writer", relatedHeadSha: null });
    const path = gitKind.pathOf(slice.id);
    const base = { PATH: process.env.PATH ?? "", HOME: path };
    expect(workspaceProcessEnv(workspaces, gitKind, root, "/somewhere/else", base)).toBe(base);
    expect(workspaceProcessEnv(workspaces, gitKind, root, join(path, "src"), base)).toMatchObject({ GIT_CONFIG_COUNT: expect.any(String) });
    setCliWorkspaceEnv((cwd, env) => workspaceProcessEnv(workspaces, gitKind, root, cwd, env));
    // Through spawnCli, the way every engine starts: git sees the owner's identity.
    const child = spawnCli("git", ["var", "GIT_AUTHOR_IDENT"], { cwd: path, env: { ...base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise((done) => child.on("close", done));
    expect(out).toContain(`${OWNER.name} <${OWNER.email}>`);
    await settled();
  });
});

describe("the delegate tool's workspace argument and may_delegate", () => {
  it("parses slice, review, integration and workspace_id, and refuses what does not fit", () => {
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "slice", sliceKey: "p2-20" })).toEqual({ ok: true, value: { project: "hattera", purpose: "slice", sliceKey: "p2-20" } });
    expect(parseWorkspaceAsk({ workspaceId: "01W" })).toEqual({ ok: true, value: { workspaceId: "01W" } });
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "slice" })).toMatchObject({ ok: false, error: expect.stringMatching(/slice_key/) });
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "slice", sliceKey: "k", branch: "-D" })).toMatchObject({ ok: false });
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "slice", sliceKey: "k", branch: "a..b" })).toMatchObject({ ok: false });
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "integration", sha: "abcdef0" })).toMatchObject({ ok: false });
    expect(parseWorkspaceAsk({ project: "hattera", purpose: "deploy" })).toMatchObject({ ok: false });
    const request = parseDelegateRequest({ title: "t", brief: { goal: "g", doneCheck: "d" }, workspace: { project: "hattera", purpose: "review", sha: "ABCDEF0" } });
    expect(request).toMatchObject({ ok: true, value: { workspace: { project: "hattera", purpose: "review", sha: "abcdef0" } } });
  });

  it("a role that may not delegate cannot, judged by the version its run started with; a bot with no role keeps today's rule", () => {
    const roles = [
      { roleId: "lead", mayDelegate: true, bots: ["lead-bot"] },
      { roleId: "builder", mayDelegate: false, bots: ["builder-bot"] },
    ] as never;
    const versions = (roleId: string) => [{ roleId, version: 1, mayDelegate: roleId === "lead" }, { roleId, version: 2, mayDelegate: true }];
    const live: Record<string, Partial<Run>> = { "room-thread": { roleId: "builder", roleVersion: 1 }, "later-thread": { roleId: "builder", roleVersion: 2 } };
    const spine = { runs: { get: () => null, liveRunFor: (threadId: string) => live[threadId] ?? null }, roles: { versions } } as never;
    const caller = (threadId: string) => ({ threadId, depth: 0, openedThreads: 0 });
    expect(delegationRight(spine, roles, caller("room-thread"), { id: "builder-bot" })).toMatch(/role builder \(version 1\) may not delegate/);
    expect(delegationRight(spine, roles, caller("later-thread"), { id: "builder-bot" })).toBeNull();
    expect(delegationRight(spine, roles, caller("dm"), { id: "builder-bot" })).toMatch(/serves builder, and no role it serves may delegate/);
    expect(delegationRight(spine, roles, caller("dm"), { id: "lead-bot" })).toBeNull();
    expect(delegationRight(spine, roles, caller("dm"), { id: "plain-bot" })).toBeNull();
  });
});
