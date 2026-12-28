// P2-11 acceptance tests on the routing spine, without the harness: durable
// results, the outbox, the boot reconciler, and list_runs / get_run. A
// "restart" is the spine stopped and started again on the same data folder;
// a "kill" is a stop at the point named, before the step that would follow.
// The runtime's own delivery (the lead's conversation and its wake) is
// stubbed by an outbox handler that records what it was given.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { interruptedReport, type DelegatedResult } from "./delegate.ts";
import type { OutboxRow } from "./outbox.ts";
import { CONCISE_PAGE, getRunText, listRunsText, parseListRuns, readableBy } from "./run-tools.ts";
import type { Run } from "./runs.ts";
import { endQueuedWithoutHandoff, noteDelegatedRunStarting, noteRunToolCall, settleDelegatedRun, startSpineTimers, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const selection = { instanceId: "engine-a", model: "model-1" };
const requester = { botId: "lead", threadId: "lead-thread" };
const result: DelegatedResult = { status: "done", summary: "Built the slice; tests pass.", artifacts: ["src/a.ts"], openQuestions: [], proposedSplit: [] };

/** A restartable fixture: each start records the wakes delivered and the
 * runs handed back (what the runtime's handlers would do). */
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-reconcile-"));
  const wakes: OutboxRow[] = [];
  const handedBack: { runId: string; rerun: boolean }[] = [];
  let spine: RoutingSpine | null = null;
  return {
    wakes,
    handedBack,
    get spine() {
      return spine!;
    },
    /** Starts the spine without delivering anything yet. */
    boot() {
      spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
      return spine;
    },
    /** The runtime's handlers, then timers and the outbox start. */
    async ready() {
      const current = spine!;
      current.outbox.handle("wake_requester", (row) => void wakes.push(row));
      current.timers.handle("run_resume", (timer) => {
        handedBack.push({ runId: timer.ref, rerun: (timer.payload as { rerun?: boolean } | null)?.rerun === true });
      });
      await startSpineTimers();
      return current;
    },
    async restart() {
      stopRoutingSpine();
      this.boot();
      return this.ready();
    },
    /** A delegated run from the lead, started on its worker's thread. */
    delegated(threadId = "worker-thread") {
      const run = spine!.delegations.open({ botId: "worker", threadId, requested: selection, audience: ["owner"], requester });
      noteDelegatedRunStarting(threadId);
      return run;
    },
  };
}

const wakeOf = (row: OutboxRow) => row.payload as Record<string, unknown>;

describe("durable results and the outbox (P2-11)", () => {
  it("the worker's result is on the run before it is acknowledged", async () => {
    const f = fixture();
    f.boot();
    await f.ready();
    const run = f.delegated();
    const accepted = f.spine.delegations.submit("worker-thread", "worker", result);
    expect(accepted.ok).toBe(true);
    // With the check state Hattera adds: this run's folder is no project.
    expect(f.spine.runs.get(run.id)?.result).toEqual({ ...result, checkState: { kind: "not_a_project" } });
    // A second submit is refused from the record, not from process memory.
    stopRoutingSpine();
    f.boot();
    expect(f.spine.delegations.submit("worker-thread", "worker", result)).toMatchObject({ ok: false });
  });

  it("killed after the run ended but before the lead was woken: the restart wakes it once with the result; a second restart does not", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    f.spine.delegations.submit("worker-thread", "worker", result);
    // The turn ends; settle writes the end and the wake together. No handler
    // is registered yet: the server is killed before it delivers.
    const settled = settleDelegatedRun("worker-thread", { ok: true, reply: "ignored", failure: "" }, { payload: { watch: { toBotId: "worker" } } });
    expect(settled?.wakeId).toBeTruthy();
    expect(f.spine.runs.get(run.id)?.status).toBe("succeeded");
    expect(f.spine.outbox.undelivered()).toHaveLength(1);

    await f.restart();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toMatchObject({ kind: "wake_requester", target: "lead", key: `wake:${run.id}` });
    expect(wakeOf(f.wakes[0]!)).toMatchObject({ kind: "ended", runId: run.id, ok: true, threadId: "worker-thread", watch: { toBotId: "worker" } });
    expect(String(wakeOf(f.wakes[0]!).reply)).toContain(result.summary);

    await f.restart();
    expect(f.wakes).toHaveLength(1);
  });

  it("killed after submit_result and before the turn ended: the lead is woken once with that result, and the run says it was interrupted", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    // submit_result is itself a tool call.
    noteRunToolCall("worker-thread", "worker");
    f.spine.delegations.submit("worker-thread", "worker", result);

    await f.restart();
    expect(f.spine.runs.get(run.id)).toMatchObject({ status: "interrupted", interruptReason: "upgrade", result });
    expect(f.wakes.map(wakeOf)).toEqual([{ kind: "interrupted", runId: run.id, threadId: "worker-thread", reason: "upgrade" }]);
    const report = interruptedReport(f.spine.runs.get(run.id)!, "upgrade", "never read: the result wins");
    expect(report).toContain("submitted before the interruption");
    expect(report).toContain(result.summary);

    await f.restart();
    expect(f.wakes).toHaveLength(1);
  });

  it("a wake whose delivery throws is tried again through a timer, and delivered once", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    const settled = settleDelegatedRun("worker-thread", { ok: true, reply: "done", failure: "" }, { payload: { watch: { toBotId: "worker" } } });
    let calls = 0;
    f.spine.outbox.handle("wake_requester", () => {
      calls += 1;
      if (calls === 1) throw new Error("the lead's conversation is busy");
    });
    expect(f.spine.outbox.deliver(settled!.wakeId!)).toBe(false);
    expect(f.spine.timers.pending({ kind: "outbox_retry" })).toEqual([expect.objectContaining({ ref: settled!.wakeId })]);
    // Due later; fired by hand here.
    await f.spine.timers.start();
    f.spine.hdb.db.prepare("UPDATE timers SET due_at = 0 WHERE kind = 'outbox_retry'").run();
    await f.spine.timers.fireDue();
    expect(calls).toBe(2);
    expect(f.spine.outbox.byKey(`wake:${run.id}`)?.deliveredAt).not.toBeNull();
    expect(f.spine.outbox.deliver(settled!.wakeId!)).toBe(false);
    expect(calls).toBe(2);
  });
});

describe("the boot reconciler (P2-11)", () => {
  it("a worker cut mid-turn with no tool call runs again once, in a rerun_after_restart turn, then succeeds", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    await f.restart();
    expect(f.spine.boot.reconciled.rerun.map((r) => r.id)).toEqual([run.id]);
    expect(f.handedBack).toEqual([{ runId: run.id, rerun: true }]);
    expect(f.wakes).toEqual([]);
    expect(f.spine.runs.get(run.id)?.status).toBe("running");
    // The handoff the runtime queued starts the worker's turn.
    noteDelegatedRunStarting("worker-thread");
    expect(f.spine.runs.segments.list(run.id).map((segment) => [segment.reason, segment.status])).toEqual([["initial", "interrupted"], ["rerun_after_restart", "running"]]);
    settleDelegatedRun("worker-thread", { ok: true, reply: "done now", failure: "" }, { payload: { watch: { toBotId: "worker" } } });
    expect(f.spine.runs.get(run.id)?.status).toBe("succeeded");
    expect(f.spine.runs.segments.list(run.id).filter((segment) => segment.reason === "rerun_after_restart")).toHaveLength(1);
  });

  it("a rerun cut again is not rerun twice: it is interrupted and its lead woken", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    await f.restart();
    noteDelegatedRunStarting("worker-thread");
    await f.restart();
    expect(f.spine.runs.get(run.id)).toMatchObject({ status: "interrupted", interruptReason: "upgrade" });
    expect(f.handedBack).toHaveLength(1);
    expect(f.wakes.map(wakeOf)).toEqual([expect.objectContaining({ kind: "interrupted", runId: run.id })]);
  });

  it("a rerun handed back but not started before another restart is handed back again, still once in all", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    await f.restart();
    await f.restart();
    expect(f.handedBack).toEqual([{ runId: run.id, rerun: true }, { runId: run.id, rerun: true }]);
    noteDelegatedRunStarting("worker-thread");
    expect(f.spine.runs.segments.list(run.id).map((segment) => segment.reason)).toEqual(["initial", "rerun_after_restart"]);
  });

  it("a worker cut after a tool call is interrupted, with the reason, and its lead woken once", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    noteRunToolCall("worker-thread", "worker", { type: "edit", path: "a.ts", added: 1, removed: 0, hunks: [] });
    await f.restart();
    expect(f.handedBack).toEqual([]);
    expect(f.spine.runs.get(run.id)).toMatchObject({ status: "interrupted", interruptReason: "upgrade" });
    expect(f.wakes.map(wakeOf)).toEqual([{ kind: "interrupted", runId: run.id, threadId: "worker-thread", reason: "upgrade" }]);
    const report = interruptedReport(f.spine.runs.get(run.id)!, "upgrade", "I changed a.ts and was about to run the tests.");
    expect(report).toContain("Delegated run interrupted (Hattera restarted)");
    expect(report).toContain("last message: I changed a.ts and was about to run the tests.");
    expect(report).toContain(`previous_run ${run.id}`);
    await f.restart();
    expect(f.wakes).toHaveLength(1);
  });

  it("a turn whose tool-call count could not be written is never rerun", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    f.spine.runs.segments.markToolCallsUnsure(run.id);
    expect(f.spine.runs.segments.open(run.id)).toMatchObject({ toolCalls: 0, toolCallsUnsure: true });
    await f.restart();
    expect(f.handedBack).toEqual([]);
    expect(f.spine.runs.get(run.id)?.status).toBe("interrupted");
  });

  it("a crash (no clean exit) is reason crash", async () => {
    const f = fixture();
    const first = f.boot();
    const run = f.delegated();
    noteRunToolCall("worker-thread", "worker");
    const file = first.hdb.file;
    stopRoutingSpine();
    // A killed server never marks its boot clean.
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE boots SET clean_exit = 0").run();
    raw.close();
    f.boot();
    await f.ready();
    expect(f.spine.runs.get(run.id)?.interruptReason).toBe("crash");
  });

  it("a queued delegation stays queued; one whose handoff did not survive ends interrupted and its lead hears it", async () => {
    const f = fixture();
    f.boot();
    const kept = f.spine.delegations.open({ botId: "worker", threadId: "t-kept", requested: selection, audience: ["owner"], requester });
    const lost = f.spine.delegations.open({ botId: "worker", threadId: "t-lost", requested: selection, audience: ["owner"], requester });
    await f.restart();
    expect(f.spine.boot.reconciled.kept.map((run) => run.id).sort()).toEqual([kept.id, lost.id].sort());
    expect(endQueuedWithoutHandoff((run) => run.threadId === "t-kept").map((run) => run.id)).toEqual([lost.id]);
    expect(f.spine.runs.get(kept.id)?.status).toBe("queued");
    expect(f.spine.runs.get(lost.id)?.status).toBe("interrupted");
    expect(f.spine.outbox.undelivered().map((row) => wakeOf(row).runId)).toEqual([lost.id]);
  });
});

describe("list_runs and get_run (P2-11)", () => {
  it("concise output for 40 runs stays under 2,000 characters, newest first, with the next page named", async () => {
    const f = fixture();
    f.boot();
    for (let index = 0; index < 40; index += 1) {
      const run = f.spine.delegations.open({ botId: "worker", roleId: "builder", threadId: `t-${index}`, requested: selection, audience: ["owner"], requester });
      if (index % 3 === 0) f.spine.runs.transition(run.id, "cancelled", { reason: "test" });
    }
    const runs = f.spine.runs.askedBy("lead");
    expect(runs).toHaveLength(40);
    const query = parseListRuns({});
    if (!query.ok) throw new Error(query.error);
    const page = listRunsText(runs, query.value);
    expect(page.length).toBeLessThan(2_000);
    expect(page.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(CONCISE_PAGE);
    expect(page).toContain(runs.at(-1)!.id);
    expect(page).not.toContain(runs[0]!.id);
    expect(page).toContain("Page 1 of 2; page 2 has the next 20.");
    const second = listRunsText(runs, { ...query.value, page: 2 });
    expect(second).toContain(runs[0]!.id);
    expect(second.length).toBeLessThan(2_000);
    // Filters: status and root.
    expect(f.spine.runs.askedBy("lead", { status: "cancelled" })).toHaveLength(14);
    expect(f.spine.runs.askedBy("lead", { rootRunId: runs[5]!.id }).map((run) => run.id)).toEqual([runs[5]!.id]);
    expect(f.spine.runs.askedBy("someone-else")).toEqual([]);
  });

  it("refuses a bad query, and keeps detailed pages short", () => {
    expect(parseListRuns({ status: "lost" })).toMatchObject({ ok: false });
    expect(parseListRuns({ since: "yesterday-ish" })).toMatchObject({ ok: false });
    expect(parseListRuns({ page: 0 })).toMatchObject({ ok: false });
    expect(parseListRuns({ responseFormat: "everything" })).toMatchObject({ ok: false });
    expect(parseListRuns({ since: "2026-12-17T09:00:00Z", responseFormat: "detailed" })).toEqual({ ok: true, value: { since: Date.parse("2026-12-17T09:00:00Z"), page: 1, detailed: true } });
  });

  it("get_run shows the run's turns, interrupt reason and result, and only to the lead that asked for it", async () => {
    const f = fixture();
    f.boot();
    const run = f.delegated();
    noteRunToolCall("worker-thread", "worker");
    f.spine.delegations.submit("worker-thread", "worker", result);
    await f.restart();
    const now = f.spine.runs.get(run.id)!;
    const text = getRunText(now, f.spine.runs.segments.list(run.id));
    expect(text).toContain(`run ${run.id} · interrupted (upgrade)`);
    expect(text).toContain("turns: 1 (1 initial, interrupted, 1 tool call(s))");
    expect(text).toContain(`result: done · ${result.summary}`);
    const rootOf = (id: string): Run | null => f.spine.runs.get(id);
    expect(readableBy(now, "lead", rootOf)).toBe(true);
    expect(readableBy(now, "worker", rootOf)).toBe(false);
  });
});
