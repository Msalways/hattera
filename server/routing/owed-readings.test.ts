// A stop or a crash before a work copy was read after a turn or a merge: who
// made the commits there was written down when the turn ended, so the next
// start says the same as if nothing had come between. The readings that would
// have told are held back here, as on a slow computer. Real git work copies
// and a real hattera.db; no engine, server or keychain.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { spineProject } from "../testing/spine-project.ts";
import { worktreeGit } from "../testing/workspace-fixture.ts";
import { integrate } from "../workspaces/integrate.ts";
import type { SeenProcess } from "./processes.ts";
import { settleDelegatedRun, routingSpineIdle, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => {
  vi.restoreAllMocks();
  stopRoutingSpine();
});

const LEAD = { botId: "lead", threadId: "t-lead" };
const seconds = (count: number) => new Promise((resolve) => setTimeout(resolve, count * 1000));

async function open() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-owed-"));
  const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
  const project = await spineProject(spine);
  const { workspace, path } = await project.slice("a", {}, { commit: false });
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: "t-work", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: LEAD, workspaceId: workspace.id });
  await project.begin(run.id);
  spine.delegations.starting("t-work");
  const head = project.commit(path, { "one.txt": "one\n" }, "one");
  const done = async () => {
    const stamp = await project.stamp(run.id);
    expect(spine.delegations.submit("t-work", "builder-bot", { status: "done", summary: "built", artifacts: [], openQuestions: [], proposedSplit: [], workspace: stamp })).toMatchObject({ ok: true });
    settleDelegatedRun("t-work", { ok: true, reply: "", failure: "" });
  };
  /** From here on no reading gets as far as recording anything. */
  const slow = () => vi.spyOn(spine.gitKind, "noteWriter").mockResolvedValue(undefined);
  /** Hattera starts again on the same data, and has read what was owed. */
  const again = async (): Promise<RoutingSpine> => {
    stopRoutingSpine();
    vi.restoreAllMocks();
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    await next.gitKind.idle();
    return next;
  };
  return { spine, dataDir, project, workspace, path, run, head, done, slow, again };
}

describe("a stop before the work copy was read", () => {
  it("a slice's commits are the run's, and one made after the stop is nobody's known", async () => {
    const { workspace, path, run, head, done, slow, project, again } = await open();
    slow();
    await done();
    // Commits are dated in whole seconds.
    await seconds(2);
    stopRoutingSpine();
    const later = project.commit(path, { "later.txt": "by hand\n" }, "by hand");
    const spine = await again();
    expect(spine.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
    expect(spine.workspaces.commits.makersOf(later)).toEqual(["unknown"]);
    expect(spine.workspaces.commits.owed()).toEqual([]);
    expect(spine.workspaces.commits.last(workspace.id)).toMatchObject({ head: later, writers: [] });
  });

  it("an integration's merges are Hattera's, and its slices' work their runs'", async () => {
    const { spine, project, run, head, done, slow, again } = await open();
    await done();
    await spine.gitKind.idle();
    slow();
    const merged = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [run.id] }, spine.runs.askedBy(LEAD.botId, {}));
    expect(merged.entries).toMatchObject([{ outcome: "merged" }]);
    const next = await again();
    expect(next.workspaces.commits.makersOf(merged.head)).toEqual(["merge"]);
    expect(next.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
  });

  it("an orderly stop waits for the readings under way", async () => {
    const { spine, workspace, run, head, done } = await open();
    await done();
    await new Promise((resolve) => setImmediate(resolve));
    await routingSpineIdle();
    expect(spine.workspaces.commits.owed()).not.toContain(workspace.id);
    expect(spine.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
  });

  it("and waits a few seconds only for one that does not end", async () => {
    const { spine } = await open();
    vi.spyOn(spine.gitKind, "idle").mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const idle = routingSpineIdle();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(idle).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a crash", () => {
  it("that left an engine running: nobody begins in the work copy before that engine is stopped and the copy read", async () => {
    const { spine, dataDir, workspace, run, head, slow } = await open();
    slow();
    // Its engine: alive in the records, and looked at when the test says so.
    spine.processes.register({ pid: 4_000_001, pgid: null, sessionKey: "t-work" });
    stopRoutingSpine();
    vi.restoreAllMocks();
    let answer!: () => void;
    const looked = new Promise<Map<number, SeenProcess>>((resolve) => { answer = () => resolve(new Map()); });
    const next = startRoutingSpine({ dataDir, appVersion: "9.9.9", processControl: { facts: async () => new Map(), members: async () => new Map(), look: () => looked, signal: () => undefined } });
    // The reading looks the work copy up first, a moment after it was asked.
    const reads = vi.spyOn(next.workspaces, "get");
    // What the first turn there waits for.
    let begun = false;
    const turn = next.gitKind.settled(workspace.id).then(() => { begun = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).not.toHaveBeenCalledWith(workspace.id);
    expect(begun).toBe(false);
    expect(next.workspaces.commits.makersOf(head)).toEqual([]);
    answer();
    await turn;
    expect(reads).toHaveBeenCalledWith(workspace.id);
    expect(next.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
  });

  it("in the middle of a turn: what the turn had committed is its run's", async () => {
    const { workspace, path, run, head, slow, again } = await open();
    slow();
    // Nothing ends the turn: the process is gone.
    const spine = await again();
    expect(spine.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
    expect(spine.workspaces.commits.written()).not.toContain(workspace.id);
    expect(worktreeGit(path, "rev-parse", "HEAD").trim()).toBe(head);
  });

  it("before the first reading: what the run commits after it is still its own", async () => {
    const { spine, project, again } = await open();
    const { workspace, path } = await project.slice("b", {}, { commit: false });
    vi.spyOn(spine.gitKind, "noteWriter").mockResolvedValue(undefined);
    const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: "t-other", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: LEAD, workspaceId: workspace.id });
    await seconds(1);
    spine.leases.begin(run.id);
    spine.delegations.starting("t-other");
    await seconds(1);
    const head = project.commit(path, { "b.txt": "b\n" }, "b");
    const next = await again();
    expect(next.workspaces.commits.makersOf(head)).toEqual([`run:${run.id}`]);
  });
});
