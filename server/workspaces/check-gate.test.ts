// The done gate and the check state every way a result is taken (stage 1,
// slice 1), over a real hattera.db and fixture repositories; the test
// commands are node one-liners. No engine, server or keychain.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cancelRun } from "../routing/cancel.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH, RUN_CHECKS_PATH } from "../routing/delegate-internal.ts";
import { interruptedReport, type DelegatedResult } from "../routing/delegate.ts";
import { interruptRun } from "../routing/reconcile.ts";
import { runCardOf } from "../routing/room-thread-runs.ts";
import { settleDelegatedRun, startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "../routing/spine.ts";
import { checkUnstructured } from "../routing/unstructured.ts";
import type { BotRecord } from "../store.ts";
import { WorkspaceError } from "./workspaces.ts";
import { BAD_FILE_CHECK, spineProject } from "../testing/spine-project.ts";
import { worktreeGit } from "../testing/workspace-fixture.ts";
import type { CheckState } from "../../shared/check-state.ts";
import type { ProjectCommand } from "../../shared/projects.ts";

afterEach(() => stopRoutingSpine());

const node = (script: string): ProjectCommand => ({ kind: "test", cmd: [process.execPath, "-e", script], cwdRel: "" });
const BAD_FILE: ProjectCommand = { kind: "test", cmd: BAD_FILE_CHECK, cwdRel: "" };
const COMMAND = BAD_FILE_CHECK.join(" ");

const open = (dataDir = mkdtempSync(join(tmpdir(), "omb-gate-")), folderProject?: (botId: string, threadId: string) => string | null): RoutingSpine =>
  startRoutingSpine({ dataDir, appVersion: "9.9.9", ...(folderProject ? { folderProject } : {}) });

let threads = 0;
/** A running delegated run, with what its worker can call. */
function worker(spine: RoutingSpine, checks: RoutingSpine["checks"], more: { workspaceId?: string; roleId?: string; project?: string } = {}) {
  const threadId = `t-gate-${++threads}`;
  const { id } = spine.delegations.open({ botId: "builder-bot", roleId: more.roleId ?? "builder", threadId, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" }, ...(more.workspaceId ? { workspaceId: more.workspaceId } : {}), ...(more.project ? { project: more.project } : {}) });
  spine.delegations.starting(threadId);
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks }) } as never);
  const call = async (path: string, body: unknown) => (await handle("POST", path, async () => body, { threadId, depth: 9, openedThreads: 0, delegatedRunId: id }, { id: "builder-bot" } as BotRecord))!;
  return {
    id, threadId, call,
    submit: (status: string, extra: object = {}) => call(DELEGATED_RESULT_PATH, { status, summary: "s", ...extra }),
    settle: () => settleDelegatedRun(threadId, { ok: true, reply: "last words", failure: "" }),
    run: () => spine.runs.get(id)!,
    state: () => (spine.runs.get(id)!.result as DelegatedResult | null)?.checkState,
  };
}

async function sliceWorker(command: ProjectCommand | null, files: Record<string, string> = { "a.ts": "a\n" }) {
  const spine = open();
  const project = await spineProject(spine, command ? { commands: [command] } : {});
  const slice = await project.slice(`gate-${threads}`, files);
  return { spine, project, slice, ...worker(spine, project.checks, { workspaceId: slice.workspace.id }) };
}

describe("done needs a clean work copy", () => {
  it("refuses uncommitted and untracked files by name before any test runs, and takes the done once they are committed or ignored", async () => {
    const { spine, project, slice, submit, state, id } = await sliceWorker(BAD_FILE);
    writeFileSync(join(slice.path, "a.ts"), "changed\n");
    writeFileSync(join(slice.path, "loose.ts"), "x\n");
    expect(await submit("done")).toMatchObject({ status: 409, body: { error: expect.stringMatching(/"done" is refused.*tracked files .* differ from its commit: a\.ts; .* in no commit: loose\.ts\. Commit the work, restore tracked files .*, delete scratch files/) } });
    expect(spine.hdb.db.prepare("SELECT count(*) AS n FROM evidence WHERE run_id = ?").get(id)).toEqual({ n: 0 });
    rmSync(join(slice.path, "loose.ts"));
    const head = project.commit(slice.path, { ".gitignore": "*.log\n" }, "ignore logs");
    writeFileSync(join(slice.path, "noise.log"), "x\n");
    expect(await submit("done")).toMatchObject({ status: 200, body: { checked: 1 } });
    expect(state()).toEqual({ kind: "passed", sha: head, commands: [{ kind: "test", command: COMMAND, outcome: "passed", evidenceId: expect.any(String) }] });
  });

  it("is not blinded by a flag on a fixed file or a private exclude, and takes the done once the fix is committed", async () => {
    const { project, slice, submit, state } = await sliceWorker(node("process.exit(require('fs').readFileSync('a.ts', 'utf8') === 'good' ? 0 : 1)"));
    worktreeGit(slice.path, "update-index", "--skip-worktree", "a.ts");
    writeFileSync(join(slice.path, "a.ts"), "good");
    expect(worktreeGit(slice.path, "status", "--porcelain")).toBe("");
    expect(await submit("done")).toMatchObject({ status: 409, body: { error: expect.stringContaining("differ from its commit: a.ts") } });
    worktreeGit(slice.path, "update-index", "--no-skip-worktree", "a.ts");
    const head = project.commit(slice.path, {}, "x");
    worktreeGit(slice.path, "commit", "-q", "-am", "the fix");
    expect(await submit("done")).toMatchObject({ status: 200 });
    expect(state()).toMatchObject({ kind: "passed" });
    expect(state()).not.toMatchObject({ sha: head });
  });

  it("a work copy too full to list refuses the done with the reason, not a git error", async () => {
    const { spine, submit } = await sliceWorker(BAD_FILE);
    const why = "the work copy holds too many untracked files to list";
    spine.gitKind.uncommitted = async () => { throw new WorkspaceError(409, why); };
    expect(await submit("done")).toMatchObject({ status: 409, body: { error: expect.stringMatching(new RegExp(`"done" is not taken: ${why}`)) } });
  });

  it("the short list of runs names each run's state", async () => {
    const { spine, submit, id, run } = await sliceWorker(BAD_FILE);
    await submit("done");
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const listed = await handle("POST", "/api/internal/runs/list", async () => ({}), { threadId: "t-lead", depth: 0, openedThreads: 0 }, { id: "lead" } as BotRecord);
    expect(listed?.body.text).toMatch(new RegExp(`- ${id} · ${run().status} · check state: passed ·`));
  });

  it("caps the files it names", async () => {
    const { slice, submit } = await sliceWorker(null);
    for (let n = 0; n < 12; n += 1) writeFileSync(join(slice.path, `f${n}.ts`), "x\n");
    expect((await submit("done")).body.error).toMatch(/, and 4 more/);
  });

  it("refuses a pass whose tests left a file behind, or during which the head moved; neither counts as evidence", async () => {
    const left = await sliceWorker(node("require('fs').writeFileSync('report.xml', 'x')"));
    expect(await left.submit("done")).toMatchObject({ status: 409, body: { error: expect.stringMatching(/after the project's tests ran.*report\.xml/) } });
    expect(await left.submit("partial")).toMatchObject({ status: 200 });
    expect(left.state()).toEqual({ kind: "unfinished" });
    stopRoutingSpine();

    const moved = await sliceWorker(BAD_FILE);
    const before = moved.slice.head;
    const run = moved.project.checks.run;
    moved.project.checks.run = async (request) => {
      const results = await run(request);
      moved.project.commit(moved.slice.path, { "late.ts": "x\n" }, "late");
      return results;
    };
    expect(await moved.submit("done")).toMatchObject({ status: 409, body: { error: expect.stringContaining(`moved from commit ${before.slice(0, 12)}`) } });
  });

  it("holds for a project with no test command too, and that result says it is unchecked", async () => {
    const { slice, project, submit, state } = await sliceWorker(null);
    writeFileSync(join(slice.path, "loose.ts"), "x\n");
    expect(await submit("done")).toMatchObject({ status: 409 });
    project.commit(slice.path, {}, "nothing");
    worktreeGit(slice.path, "add", "-A");
    worktreeGit(slice.path, "commit", "-q", "-m", "loose");
    expect(await submit("done")).toMatchObject({ status: 200 });
    expect(state()).toEqual({ kind: "no_test_command" });
  });
});

describe("the state is the latest evidence for the stamped commit", () => {
  it("a done refused for failing tests and sent again as partial keeps failed, also after a restart; a new commit has no evidence", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-gate-"));
    const spine = open(dataDir);
    const project = await spineProject(spine, { commands: [BAD_FILE] });
    const slice = await project.slice("keeps", { "bad.txt": "x\n" });
    const first = worker(spine, project.checks, { workspaceId: slice.workspace.id });
    expect((await first.submit("done")).status).toBe(409);
    expect(await first.submit("partial")).toMatchObject({ status: 200 });
    expect(first.state()).toMatchObject({ kind: "failed", sha: slice.head, commands: [{ command: COMMAND, outcome: "failed" }] });
    expect(first.settle()?.reply).toContain(`check state: failed. Hattera's test run on commit ${slice.head.slice(0, 12)}: test (${COMMAND}) failed`);

    const second = worker(spine, project.checks, { workspaceId: slice.workspace.id });
    expect((await second.submit("done")).status).toBe(409);
    stopRoutingSpine();
    const again = open(dataDir);
    expect(again.runs.checkRounds.latest(second.id, slice.head)).toMatchObject({ kind: "failed" });
    stopRoutingSpine();

    const other = await sliceWorker(BAD_FILE, { "bad.txt": "x\n" });
    expect((await other.submit("done")).status).toBe(409);
    other.project.commit(other.slice.path, { "more.ts": "x\n" }, "more");
    expect(await other.submit("partial")).toMatchObject({ status: 200 });
    expect(other.state()).toEqual({ kind: "unfinished" });
  });

  it("says why when the tests could not be run", async () => {
    const { submit, state } = await sliceWorker({ ...node("setTimeout(() => {}, 60000)"), timeoutMs: 1_000 });
    expect((await submit("done")).status).toBe(409);
    expect((await submit("failed")).status).toBe(200);
    expect(state()).toMatchObject({ kind: "could_not_run", reason: expect.stringContaining("reached its time limit") });
  });

  it("a run_checks that could not be run at all is kept as that; with no test command there is no round", async () => {
    const one = await sliceWorker(BAD_FILE);
    one.project.checks.run = async () => { throw new Error("no shell here"); };
    await expect(one.call(RUN_CHECKS_PATH, {})).rejects.toThrow("no shell here");
    await one.submit("partial");
    expect(one.state()).toMatchObject({ kind: "could_not_run", reason: "no shell here" });
    stopRoutingSpine();
    const none = await sliceWorker(null);
    expect((await none.call(RUN_CHECKS_PATH, {})).status).toBe(409);
    await none.submit("partial");
    expect(none.state()).toEqual({ kind: "no_test_command" });
  });

  it("the worker's own full run_checks on a clean commit is evidence; one with a filter, or on uncommitted files, is not", async () => {
    const full = await sliceWorker(BAD_FILE);
    expect((await full.call(RUN_CHECKS_PATH, {})).status).toBe(200);
    await full.submit("partial");
    expect(full.state()).toMatchObject({ kind: "passed", sha: full.slice.head });
    stopRoutingSpine();

    const narrowed = await sliceWorker(BAD_FILE);
    expect((await narrowed.call(RUN_CHECKS_PATH, { filter: "one" })).status).toBe(200);
    writeFileSync(join(narrowed.slice.path, "loose.ts"), "x\n");
    expect((await narrowed.call(RUN_CHECKS_PATH, {})).status).toBe(200);
    await narrowed.submit("partial");
    expect(narrowed.state()).toEqual({ kind: "unfinished" });
  });

  it("a worker cannot set the state", async () => {
    const { submit, state, spine, threadId, id } = await sliceWorker(BAD_FILE);
    const claim: CheckState = { kind: "passed", sha: "f".repeat(40), commands: [] };
    expect((await submit("partial", { checkState: claim, check_state: claim })).status).toBe(200);
    expect(state()).toEqual({ kind: "unfinished" });
    // Nor does one that reaches the store with the result.
    spine.runs.transition(id, "cancelled", { reason: "x" });
    const next = worker(spine, spine.checks);
    spine.delegations.submit(next.threadId, "builder-bot", { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [], checkState: claim });
    expect(next.state()).toEqual({ kind: "not_a_project" });
    expect(threadId).not.toBe(next.threadId);
  });
});

describe("every way a result is taken, or a run ends without one", () => {
  it("a run in a folder: no work copy in a registered project's folder, else not a project", async () => {
    let folder: string | null = null;
    const spine = open(undefined, () => folder);
    const project = await spineProject(spine, { commands: [BAD_FILE] });
    const submitted = worker(spine, project.checks);
    await submitted.submit("done");
    expect(submitted.state()).toEqual({ kind: "not_a_project" });
    folder = project.projectId;
    const plain = worker(spine, project.checks);
    expect(plain.settle()?.reply).toContain("check state: unchecked: no work copy");
    expect(plain.state()).toEqual({ kind: "no_work_copy" });
    folder = null;
    const named = worker(spine, project.checks, { project: project.projectId });
    named.settle();
    expect(named.state()).toEqual({ kind: "no_work_copy" });
  });

  it("plain text: a pass, a failure, uncommitted files beside the commit, and no commit at all", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [BAD_FILE] });
    const end = async (key: string, prepare: (path: string) => void) => {
      const slice = await project.slice(key, {}, { commit: false });
      const one = worker(spine, project.checks, { workspaceId: slice.workspace.id });
      prepare(slice.path);
      const checked = await checkUnstructured(project.deps, one.run());
      const settled = settleDelegatedRun(one.threadId, { ok: true, reply: "done", failure: "" }, undefined, checked ?? undefined);
      return { ...one, settled: settled! };
    };
    const good = await end("pt-good", (path) => project.commit(path, { "a.ts": "a\n" }, "a"));
    expect(good.state()).toMatchObject({ kind: "passed" });
    const bad = await end("pt-bad", (path) => project.commit(path, { "bad.txt": "a\n" }, "a"));
    expect(bad.state()).toMatchObject({ kind: "failed" });
    expect(bad.settled.failure).toContain("check state: failed");
    const dirty = await end("pt-dirty", (path) => { project.commit(path, { "a.ts": "a\n" }, "a"); writeFileSync(join(path, "loose.ts"), "x\n"); });
    expect(dirty.run()).toMatchObject({ status: "failed", failureClass: "checks_failed" });
    expect(dirty.settled.failure).toContain("loose.ts");
    expect(dirty.state()).toMatchObject({ kind: "could_not_run", reason: expect.stringContaining("loose.ts") });
    const idle = await end("pt-idle", () => {});
    expect(idle.state()).toEqual({ kind: "no_result" });
  });

  it("cancelled, interrupted or failed by its engine: a submitted result keeps its state, and none reads as no result", async () => {
    const { spine, project, slice, submit, run } = await sliceWorker(BAD_FILE);
    await submit("done");
    const cut = interruptRun({ runs: spine.runs, outbox: spine.outbox }, run(), "crash", "restart");
    expect(spine.checkStates.shown(cut)).toMatchObject({ kind: "passed" });
    expect(interruptedReport(cut, "crash", null, undefined, spine.checkStates.shown(cut))).toContain("check state: passed");

    const cancelled = worker(spine, project.checks, { workspaceId: slice.workspace.id });
    expect(spine.checkStates.shown(cancelled.run())).toBeNull();
    cancelRun({ runs: spine.runs, outbox: spine.outbox, timers: spine.timers, processes: spine.processes, stopLive: () => {} }, cancelled.id, "owner", "stop");
    expect(spine.checkStates.shown(cancelled.run())).toEqual({ kind: "no_result" });
    expect(runCardOf(cancelled.run(), "r", "stop", spine.checkStates.shown(cancelled.run())).checkState).toEqual({ kind: "no_result" });

    const parent = worker(spine, project.checks, { workspaceId: slice.workspace.id });
    spine.runs.markCancel(parent.id, "owner");
    expect(settleDelegatedRun(parent.threadId, { ok: false, reply: "", failure: "stopped" })?.failure).toMatch(/cancelled with its parent's request.*\ncheck state: not run: no result/);

    const broken = worker(spine, project.checks, { workspaceId: slice.workspace.id });
    const settled = settleDelegatedRun(broken.threadId, { ok: false, reply: "", failure: "the engine stopped" });
    expect(broken.run().status).toBe("failed");
    expect(settled?.failure).toContain("check state: not run: no result");
  });

  it("a run that writes nothing has no state: a review checkout, or a reader role in a folder", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [BAD_FILE] });
    const slice = await project.slice("rv", { "a.ts": "a\n" });
    const checkout = await spine.gitKind.createReview({ projectId: project.projectId, componentId: "app", sha: slice.head });
    const review = worker(spine, project.checks, { workspaceId: checkout.id, roleId: "verifier" });
    await review.submit("done");
    expect(review.state()).toBeUndefined();
    const reader = worker(spine, project.checks, { roleId: "verifier" });
    expect(spine.roles.versions("verifier").at(-1)?.writerClass).toBe("reader");
    reader.settle();
    expect(reader.state()).toBeUndefined();
    expect(spine.checkStates.shown(reader.run())).toBeNull();
  });
});
