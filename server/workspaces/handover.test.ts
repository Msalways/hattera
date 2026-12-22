// The workspace handover on a real spine (benchmark round 4, 2026-12-20):
// a delegated run's first turn in a workspace another run worked in is told
// who worked there and what was left uncommitted; a run in a new workspace,
// a later turn of a run, and a thread with no workspace are told nothing.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { delegatedRunHandover, delegatedRunLeaseGate, delegatedRunWorkspaceFolder, startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import { fixtureRepo, OWNER, temp } from "../testing/workspace-fixture.ts";

afterEach(() => {
  stopRoutingSpine();
});

async function setUp() {
  const spine = startRoutingSpine({ dataDir: temp("omb-handover-"), appVersion: "9.9.9" });
  const project = await spine.projects.register({ name: "fixture", components: [{ componentId: "app", path: fixtureRepo({ setup: null }), gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
  const workspace = await spine.gitKind.create({ projectId: project.id, componentId: "app", purpose: "slice", branch: "hattera/refund", sliceKey: "refund" });
  let threads = 0;
  const run = (workspaceId: string | null) => spine.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead",
    roleId: "builder", botId: "bot-builder", threadId: `t-${++threads}`, sessionKey: `s-${threads}`, ...(workspaceId ? { workspaceId } : {}) });
  return { spine, workspace, run };
}

describe("the workspace handover when a delegated turn starts", () => {
  it("names the run before and its uncommitted leftovers on the next run's first turn only", async () => {
    const { spine, workspace, run } = await setUp();
    const first = run(workspace.id);
    expect(delegatedRunLeaseGate(first.threadId!)).toEqual({ held: false, workspaceId: workspace.id });
    expect(await delegatedRunHandover(first.threadId!)).toBe("");
    spine.runs.transition(first.id, "running");
    writeFileSync(join(spine.gitKind.pathOf(workspace.id), "half-done.ts"), "export {};\n");
    spine.runs.transition(first.id, "succeeded");

    const second = run(workspace.id);
    expect(delegatedRunLeaseGate(second.threadId!)).toEqual({ held: false, workspaceId: workspace.id });
    const told = await delegatedRunHandover(second.threadId!);
    expect(told).toContain(`last by run ${first.id} (succeeded)`);
    expect(told).toContain("1 uncommitted change(s) that no commit records: half-done.ts");
    // Its later turns are not told again.
    spine.runs.transition(second.id, "running");
    expect(delegatedRunLeaseGate(second.threadId!)).toEqual({ held: false, workspaceId: null });
  });

  it("a run that only waited for the lease, created later, is not named as the one before", async () => {
    const { spine, workspace, run } = await setUp();
    const worker = run(workspace.id);
    spine.runs.transition(worker.id, "running");
    writeFileSync(join(spine.gitKind.pathOf(workspace.id), "half-done.ts"), "export {};\n");
    spine.runs.transition(worker.id, "succeeded");
    const next = run(workspace.id);
    run(workspace.id); // queued behind it, never started
    const told = await delegatedRunHandover(next.threadId!);
    expect(told).toContain(`last by run ${worker.id} (succeeded)`);
  });

  it("a run without a workspace takes the plain path", async () => {
    const { run } = await setUp();
    const loose = run(null);
    expect(delegatedRunLeaseGate(loose.threadId!)).toEqual({ held: false, workspaceId: null });
    expect(await delegatedRunHandover(loose.threadId!)).toBe("");
  });
});

// A3: the folder the lead review's hard stop and the engine treat as the
// run's own: only its worker's, only while the run lives, only a workspace
// Hattera made and that is in a working state.
describe("a delegated run's own workspace folder", () => {
  it("is the live run's workspace, for its worker only", async () => {
    const { spine, workspace, run } = await setUp();
    const worker = run(workspace.id);
    // Queued: not working yet.
    expect(delegatedRunWorkspaceFolder(worker.threadId!, "bot-builder")).toBeNull();
    spine.runs.transition(worker.id, "running");
    expect(delegatedRunWorkspaceFolder(worker.threadId!, "bot-builder")).toBe(resolve(spine.gitKind.pathOf(workspace.id)));
    expect(delegatedRunWorkspaceFolder(worker.threadId!, "bot-other")).toBeNull();
    expect(delegatedRunWorkspaceFolder("t-unknown", "bot-builder")).toBeNull();
    spine.runs.transition(worker.id, "succeeded");
    expect(delegatedRunWorkspaceFolder(worker.threadId!, "bot-builder")).toBeNull();
  });

  it("is nothing for a run with no workspace, or one no longer in a working state", async () => {
    const { spine, workspace, run } = await setUp();
    expect(delegatedRunWorkspaceFolder(run(null).threadId!, "bot-builder")).toBeNull();
    const worker = run(workspace.id);
    spine.runs.transition(worker.id, "running");
    spine.workspaces.setState(workspace.id, "archived");
    expect(delegatedRunWorkspaceFolder(worker.threadId!, "bot-builder")).toBeNull();
  });
});
