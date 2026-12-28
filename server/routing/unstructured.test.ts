// Assurance routing, slice 3b: engines with no submit_result (C12, R3). A
// worker that ended without submit_result and left commits in a writing
// workspace has its committed head checked by Hattera on the done gate's
// path; a pass (or no commands) makes the result done_unverified, which a
// review chain takes as it takes done, in settle's one transaction; a
// failure ends the run as a refused done, with the output for the lead.
// Spine tests over a real hattera.db and fixture repositories; the checks
// are node one-liners. No engine, server or keychain.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BAD_FILE_CHECK, spineProject } from "../testing/spine-project.ts";
import { holdsLeadWake, type DelegatedResult, type DelegateRequest } from "./delegate.ts";
import { CHECKS_FAILED_CLASS } from "./failures.ts";
import { workSoFar } from "./work-so-far.ts";
import { listRunsText } from "./run-tools.ts";
import { settleDelegatedRun, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { checkUnstructured } from "./unstructured.ts";

afterEach(() => stopRoutingSpine());

const REQUEST: DelegateRequest = { title: "Fix the parser", brief: { goal: "Make the parser accept trailing commas", doneCheck: "the parser tests pass" } };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };
const TEST = { kind: "test" as const, cmd: BAD_FILE_CHECK, cwdRel: "" };

const open = (): RoutingSpine => startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-unstructured-")), appVersion: "9.9.9" });
const outbox = (spine: RoutingSpine) => spine.hdb.db.prepare("SELECT key, kind, payload_json FROM outbox ORDER BY created_at, id").all() as { key: string; kind: string; payload_json: string }[];
const payloadOf = (spine: RoutingSpine, key: string) => {
  const row = outbox(spine).find((found) => found.key === key);
  return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null;
};

let threads = 0;
/** A builder run working in `workspaceId` (or none), running, that will end
 * without submit_result. */
function worker(spine: RoutingSpine, workspaceId?: string) {
  const threadId = `t-unstructured-${++threads}`;
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST, ...(workspaceId ? { workspaceId } : {}) });
  spine.delegations.starting(threadId);
  return { threadId, run: spine.runs.get(run.id)! };
}

describe("an engine with no submit_result that left commits (C12)", () => {
  it("runs the component's tests on the committed head; a pass makes the result done_unverified and starts its review chain with the wake, in one settle", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [TEST] });
    const slice = await project.slice("p-c12-pass", {}, { commit: false });
    const { threadId, run } = worker(spine, slice.workspace.id);
    const head = project.commit(slice.path, { "parser.ts": "export const ok = true;\n" }, "trailing commas");
    const checked = await checkUnstructured(project.deps, run);
    expect(checked).toMatchObject({ runId: run.id, kind: "verified", noChecks: false, raise: null,
      workspace: { workspaceId: slice.workspace.id, purpose: "slice", headSha: head, diff: { files: 1 } }, checks: [{ kind: "test", passed: true, sha: head }] });
    const settled = settleDelegatedRun(threadId, { ok: true, reply: "I fixed the parser and committed it.", failure: "" }, WATCH, checked!);
    const ended = spine.runs.get(run.id)!;
    expect(ended.status).toBe("succeeded");
    const result = ended.result as DelegatedResult;
    expect(result).toMatchObject({ status: "done_unverified", summary: "I fixed the parser and committed it.", workspace: { headSha: head }, checks: [{ passed: true }] });
    expect(result.noChecks).toBeUndefined();
    // As for done: normal risk, a lasting change, so its review chain starts here.
    expect(ended.reviewState).toBe("pending");
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", lasting: true });
    expect(payloadOf(spine, `start_review:${run.id}:1`)).toMatchObject({ chainId: run.id });
    expect(payloadOf(spine, `wake:${run.id}`)).toMatchObject({ kind: "ended", ok: true, chain: "pending" });
    // The lead and list_runs see it was Hattera's check, not the worker's word.
    expect(settled?.reply).toContain("status: done_unverified (the worker ended without submit_result and left commits, which Hattera took as done; the check state says how they were checked");
    expect(settled?.reply).toMatch(new RegExp(`check state: passed\\. Hattera's run on commit ${head.slice(0, 12)}: test \\(.*\\) passed, evidence `));
    expect(listRunsText([ended], { page: 1, detailed: false })).toContain("done_unverified (no submit_result; Hattera took its commits as done)");
    // A done_unverified result is held like a done one while the lead's other runs go.
    expect(holdsLeadWake({ status: "succeeded", result }, "all", [{ status: "running" }])).toBe(true);
  });

  it("records no checks when the component has no commands, and still takes it as done_unverified", async () => {
    const spine = open();
    const project = await spineProject(spine);
    const slice = await project.slice("p-c12-none", {}, { commit: false });
    const { threadId, run } = worker(spine, slice.workspace.id);
    project.commit(slice.path, { "a.ts": "a\n" }, "a");
    const checked = await checkUnstructured(project.deps, run);
    expect(checked).toMatchObject({ kind: "verified", noChecks: true, checks: [] });
    const settled = settleDelegatedRun(threadId, { ok: true, reply: "done", failure: "" }, WATCH, checked!);
    expect(spine.runs.get(run.id)!.result).toMatchObject({ status: "done_unverified", noChecks: true });
    expect(settled?.reply).toContain("check state: unchecked: no test command\n");
  });

  it("ends the run as a refused done when a test fails: failed checks_failed, the check output for the lead, no chain", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [TEST] });
    const slice = await project.slice("p-c12-fail", {}, { commit: false });
    const { threadId, run } = worker(spine, slice.workspace.id);
    project.commit(slice.path, { "bad.txt": "breaks the check\n" }, "bad");
    const checked = await checkUnstructured(project.deps, run);
    expect(checked).toMatchObject({ kind: "refused", failure: expect.stringMatching(/one command did not pass[\s\S]*test: failed \(exit 1\)/) });
    const settled = settleDelegatedRun(threadId, { ok: true, reply: "all good", failure: "" }, WATCH, checked!);
    const ended = spine.runs.get(run.id)!;
    expect(ended).toMatchObject({ status: "failed", failureClass: CHECKS_FAILED_CLASS, reviewState: "none" });
    expect(ended.result).toMatchObject({ status: "unstructured", checks: [{ kind: "test", passed: false }] });
    expect(workSoFar(spine, ended)).toMatchObject({ evidence: { runId: run.id, level: "normal" }, failed: [{ key: { instanceId: ended.requested.instanceId } }] });
    expect(spine.chains.get(run.id)).toBeNull();
    expect(settled).toMatchObject({ ok: false, failure: expect.stringContaining(`Delegated run failed (${CHECKS_FAILED_CLASS})`) });
    expect(settled!.failure).toContain("test: failed (exit 1)");
    expect(settled!.failure).toContain(`hint: re-split the task or sharpen the brief, then delegate again with previous_run ${run.id}`);
    expect(payloadOf(spine, `wake:${run.id}`)).toMatchObject({ ok: false });
  });

  it("raises the run's risk by a declared area its commits touch before the chain decides", async () => {
    const spine = open();
    const project = await spineProject(spine, { riskAreas: [{ pattern: "billing-*", risk: "high" }] });
    const slice = await project.slice("p-c12-area", {}, { commit: false });
    const { threadId, run } = worker(spine, slice.workspace.id);
    project.commit(slice.path, { "billing-charge.ts": "x\n" }, "charge");
    const checked = await checkUnstructured(project.deps, run);
    expect(checked).toMatchObject({ kind: "verified", raise: { level: "high", source: "area", raisedAt: "done", area: "billing-*" } });
    settleDelegatedRun(threadId, { ok: true, reply: "done", failure: "" }, WATCH, checked!);
    expect(spine.runs.get(run.id)!.risk.level).toBe("high");
    expect(spine.chains.get(run.id)).toMatchObject({ risk: "high", rounds: 2 });
  });

  it("leaves a run with no commits, no workspace, or a review checkout as it was: the lead reads its text", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [TEST] });
    const slice = await project.slice("p-c12-idle", {}, { commit: false });
    const idle = worker(spine, slice.workspace.id);
    // Written but never committed: no commits.
    project.commit(slice.path, { "loose.ts": "x\n" }, "loose", false);
    expect(await checkUnstructured(project.deps, idle.run)).toBeNull();
    settleDelegatedRun(idle.threadId, { ok: true, reply: "I looked around", failure: "" }, WATCH, undefined);
    expect(spine.runs.get(idle.run.id)!.result).toMatchObject({ status: "unstructured", summary: "I looked around" });
    expect(spine.runs.get(idle.run.id)!.reviewState).toBe("none");
    const nowhere = worker(spine);
    expect(await checkUnstructured(project.deps, nowhere.run)).toBeNull();
    const review = await spine.gitKind.createReview({ projectId: project.projectId, componentId: "app", sha: slice.head });
    expect(await checkUnstructured(project.deps, worker(spine, review.id).run)).toBeNull();
    // A run that submitted a result is never one to check.
    const submitted = worker(spine, slice.workspace.id);
    spine.delegations.submit(submitted.threadId, "builder-bot", { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] });
    expect(await checkUnstructured(project.deps, spine.runs.get(submitted.run.id)!)).toBeNull();
  });

  it("counts commits from the head the run started at, not the workspace's base", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [TEST] });
    // An earlier run left a commit in this workspace; this run commits nothing.
    const slice = await project.slice("p-c12-start", { "earlier.ts": "x\n" });
    const { run } = worker(spine, slice.workspace.id);
    await spine.gitKind.markRun(slice.workspace.id, run.id, "start");
    expect(await checkUnstructured(project.deps, run)).toBeNull();
    project.commit(slice.path, { "mine.ts": "y\n" }, "mine");
    expect(await checkUnstructured(project.deps, run)).toMatchObject({ kind: "verified" });
  });

  it("is refused, not taken, when Hattera cannot read the workspace", async () => {
    const spine = open();
    const project = await spineProject(spine, { commands: [TEST] });
    const slice = await project.slice("p-c12-gone", {}, { commit: false });
    const { run } = worker(spine, slice.workspace.id);
    const broken = { ...project.deps, gitKind: { ...project.deps.gitKind, head: async () => { throw new Error("not a git worktree"); } } };
    expect(await checkUnstructured(broken, run)).toMatchObject({ kind: "refused", workspace: null, failure: expect.stringContaining("could not read what it committed there") });
  });
});
