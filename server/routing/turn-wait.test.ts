// A delegated turn waits for its work copy to be read before its engine
// starts. What happens to the run meanwhile decides whether it starts at all;
// the runtime starts every such turn through startAfterWait. Real git work
// copies and a real hattera.db; no engine, server or keychain.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { spineProject } from "../testing/spine-project.ts";
import { cancelRun } from "./cancel.ts";
import { delegatedRunHandover, delegatedTurnRead, startAfterWait, WORK_COPY_READ_MS } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  stopRoutingSpine();
});

async function open() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-turn-wait-")), appVersion: "9.9.9" });
  const project = await spineProject(spine);
  const { workspace, path } = await project.slice("a", {}, { commit: false });
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: "t-work", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: { botId: "lead", threadId: "t-lead" }, workspaceId: workspace.id });
  await project.begin(run.id);
  const now = () => spine.runs.get(run.id)!;
  /** A second turn, as a run parked for a quota goes on. */
  const later = async () => {
    spine.delegations.starting("t-work");
    spine.runs.transition(run.id, "waiting", { waitKind: "quota", reason: "quota" });
    spine.delegations.starting("t-work");
    await delegatedTurnRead("t-work");
  };
  const cancel = () => void cancelRun({ runs: spine.runs, processes: spine.processes, timers: spine.timers, outbox: spine.outbox }, run.id, "owner", "not needed");
  /** Starts a turn that waits; `meanwhile` happens before the wait ends. */
  const turn = async (meanwhile: () => void) => {
    const then = { start: vi.fn(async () => undefined), held: vi.fn(), gone: vi.fn() };
    let end = () => undefined as void;
    const started = startAfterWait("t-work", new Promise<string>((resolve) => { end = () => resolve("note"); }), then);
    meanwhile();
    end();
    await started;
    return { started: then.start.mock.calls, held: then.held.mock.calls, gone: then.gone.mock.calls.length };
  };
  return { spine, project, workspace, path, run, now, later, cancel, turn };
}

describe.each([["a first turn", false], ["a later turn", true]])("%s that waits for its work copy", (_what, second) => {
  const at = async () => {
    const found = await open();
    if (second) await found.later();
    return found;
  };

  it("starts when nothing happened to its run", async () => {
    const { turn } = await at();
    expect(await turn(() => undefined)).toEqual({ started: [["note"]], held: [], gone: 0 });
  });

  it("starts nothing when the run was cancelled meanwhile", async () => {
    const { turn, cancel, now } = await at();
    expect(await turn(cancel)).toEqual({ started: [], held: [], gone: 1 });
    expect(now().status).toBe("cancelled");
  });

  it("starts nothing when another run has the thread by then", async () => {
    const { spine, turn, cancel } = await at();
    expect(await turn(() => {
      cancel();
      spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: "t-work", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: { botId: "lead", threadId: "t-lead" } });
    })).toEqual({ started: [], held: [], gone: 1 });
  });

  it("starts nothing while the owner has the work copy, and is told when the run has it again", async () => {
    const { spine, workspace, turn, run, now } = await at();
    const granted = vi.fn();
    spine.onLeaseGranted(granted);
    expect(await turn(() => void spine.leases.ownerTake(workspace.id))).toEqual({ started: [], held: [[run.id]], gone: 0 });
    expect(now().status).toBe("paused_by_human");
    spine.leases.ownerRelease(workspace.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(granted.mock.calls).toEqual([[run.id]]);
  });
});

describe("a reading that takes too long", () => {
  it("holds the turn up for a while only, and what it would have told is not known", async () => {
    const { spine, project, workspace, path, run, later } = await open();
    await later();
    // Parked, and nothing reads what is there when it goes on.
    spine.runs.transition(run.id, "waiting", { waitKind: "quota", reason: "quota" });
    await new Promise((resolve) => setImmediate(resolve));
    await spine.gitKind.settled(workspace.id);
    const stuck = vi.spyOn(spine.gitKind, "noteWriter").mockReturnValue(new Promise(() => undefined));
    spine.delegations.starting("t-work");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let over = false;
    const read = delegatedTurnRead("t-work")!.then(() => { over = true; });
    await vi.advanceTimersByTimeAsync(WORK_COPY_READ_MS - 1);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await read;
    vi.useRealTimers();
    stuck.mockRestore();
    const head = project.commit(path, { "one.txt": "one\n" }, "one");
    spine.runs.transition(run.id, "failed", { failureClass: "engine" });
    await spine.gitKind.noteWriter(workspace.id);
    expect(spine.workspaces.commits.makersOf(head).sort()).toEqual([`run:${run.id}`, "unknown"]);
  });

  it("does not hold up a first turn either", async () => {
    const { spine } = await open();
    vi.spyOn(spine.gitKind, "noteWriter").mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const handover = delegatedRunHandover("t-work");
    await vi.advanceTimersByTimeAsync(WORK_COPY_READ_MS);
    vi.useRealTimers();
    await expect(handover).resolves.toEqual(expect.any(String));
  });

  it("counts no more when it comes after the turn began", async () => {
    const { spine, project, workspace, path, run, later } = await open();
    await later();
    const reading = (() => {
      spine.runs.transition(run.id, "waiting", { waitKind: "quota", reason: "quota" });
      return spine.gitKind.noteWriter(workspace.id);
    })();
    await new Promise((resolve) => setImmediate(resolve));
    spine.gitKind.giveUpReading(workspace.id);
    const head = project.commit(path, { "late.txt": "late\n" }, "late");
    await reading;
    await new Promise((resolve) => setImmediate(resolve));
    await spine.gitKind.settled(workspace.id);
    spine.delegations.starting("t-work");
    await delegatedTurnRead("t-work");
    expect(spine.workspaces.commits.makersOf(head)).toContain("unknown");
  });
});
