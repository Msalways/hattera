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
import { parseWorkspaceAsk, resolveWorkspace, runProject } from "./delegated.ts";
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

  it("a second run on the same slice key waits for the lease, then goes on in the same worktree and branch", async () => {
    const { deps, run, leases, runs, workspaces } = await setUp();
    const first = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-same" }, { writerClass: "writer", relatedHeadSha: null });
    const again = await resolveWorkspace(deps, { project: "fixture", purpose: "slice", sliceKey: "p2-same" }, { writerClass: "writer", relatedHeadSha: null });
    expect(again.id).toBe(first.id);
    const one = run(first.id);
    const two = run(first.id);
    expect(leases.begin(one.id)).toEqual({ granted: true });
    runs.transition(one.id, "running");
    expect(leases.begin(two.id)).toMatchObject({ granted: false, position: 1 });
    expect(runs.get(two.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
    runs.transition(one.id, "succeeded");
    expect(workspaces.lease(first.id)?.holder).toBe(`run:${two.id}`);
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
