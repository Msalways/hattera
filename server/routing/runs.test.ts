// P1-04 acceptance tests: the minimal Run record with a frozen selection.
// Each test opens hattera.db in its own temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore, type NewRun, type RunStore } from "./runs.ts";
import { createOutbox } from "./outbox.ts";
import { reconcile } from "./reconcile.ts";
import { createTimerService } from "./timers.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function openStore(dataDir = mkdtempSync(join(tmpdir(), "omb-runs-"))): { hdb: Hdb; runs: RunStore; dataDir: string } {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, runs: createRunStore(hdb), dataDir };
}

// Neutral placeholders: routing code and its tests name no real engine.
const selection = { instanceId: "instance-a", model: "model-y", effort: "high" } as const;
// A run's session is its bot's thread unless the test names one: two bots
// never share a session (P1-22).
const delegation = (overrides: Partial<NewRun> = {}): NewRun => {
  const run: NewRun = {
    kind: "delegation",
    requested: selection,
    selectionSource: "router_top",
    botId: "bot-1",
    roleId: "worker",
    threadId: "thread-1",
    ...overrides,
  };
  return { ...run, sessionKey: overrides.sessionKey ?? `${run.botId}:${run.threadId}` };
};

describe("runs (P1-04)", () => {
  it("creates a queued run with a frozen selection, owner principal and host place", () => {
    const { hdb, runs } = openStore();
    const run = runs.create(delegation());
    expect(run.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(run).toMatchObject({
      kind: "delegation",
      status: "queued",
      requested: { instanceId: "instance-a", model: "model-y", effort: "high", frozen: true },
      selectionSource: "router_top",
      principalId: "owner",
      placeId: "host",
      rootRunId: run.id,
      parentRunId: null,
      previousRunId: null,
      actualModel: null,
      actualSource: "unknown",
      bootId: hdb.bootId,
    });
    expect(runs.get(run.id)).toEqual(run);
  });

  it("refuses every path that would change requested_json; a different model is a new run", () => {
    const { hdb, runs } = openStore();
    const run = runs.create(delegation());
    const other = { instanceId: "instance-b", model: "model-x" };
    // The store has no update for the selection, and its patch shapes refuse one.
    expect(Object.keys(runs).filter((key) => /request|select/i.test(key))).toEqual([]);
    expect(() => runs.transition(run.id, "running", { requested: other } as never)).toThrow(/cannot change requested/);
    expect(() => runs.transition(run.id, "running", { selection: other } as never)).toThrow(/cannot change selection/);
    // Nor can SQL, whatever the caller.
    expect(() => hdb.db.prepare("UPDATE runs SET requested_json = ? WHERE id = ?").run(JSON.stringify(other), run.id)).toThrow(/selection is frozen/);
    expect(runs.get(run.id)?.requested).toMatchObject(selection);
    // A retry on another model is a new run pointing back.
    expect(() => runs.retryWith(run.id, { requested: other, selectionSource: "recovery" })).toThrow(/still queued/);
    runs.transition(run.id, "running");
    runs.transition(run.id, "failed", { failureClass: "quota" });
    const retry = runs.retryWith(run.id, { requested: other, selectionSource: "recovery" });
    expect(retry.id).not.toBe(run.id);
    expect(retry).toMatchObject({ previousRunId: run.id, rootRunId: run.rootRunId, botId: "bot-1", roleId: "worker", kind: "delegation", status: "queued", requested: { ...other, frozen: true } });
    expect(runs.get(run.id)?.requested).toMatchObject(selection);
  });

  it("lists the jobs a conversation delegated, newest first, a run sent again standing for the one before it", () => {
    const { runs } = openStore();
    const asked = (threadId: string, from: string) => runs.create(delegation({ threadId, requester: { botId: "lead", threadId: from } }));
    const first = asked("job-1", "chat");
    asked("elsewhere", "other-chat");
    asked("job-2", "chat");
    expect(runs.jobsAskedFrom("chat", 20).map((job) => job.threadId)).toEqual(["job-2", "job-1"]);
    runs.transition(first.id, "running");
    runs.transition(first.id, "failed", { failureClass: "quota" });
    const again = runs.retryWith(first.id, { requested: selection, selectionSource: "recovery", threadId: "job-1b" } as never);
    expect(runs.get(again.id)?.threadId).toBeTruthy();
    expect(runs.jobsAskedFrom("chat", 20).map((job) => job.threadId)).toEqual([runs.get(again.id)!.threadId, "job-2"]);
    expect(runs.jobsAskedFrom("chat", 1)).toHaveLength(1);
  });

  it("writes one run_transitions row per status change, and that table rejects updates and deletes", () => {
    const { hdb, runs } = openStore();
    const run = runs.create(delegation());
    runs.transition(run.id, "running");
    runs.transition(run.id, "waiting", { waitKind: "quota", reason: "window full" });
    runs.transition(run.id, "running");
    const done = runs.transition(run.id, "succeeded", { result: { summary: "ok" } });
    expect(done).toMatchObject({ status: "succeeded", waitKind: null, result: { summary: "ok" } });
    const steps = runs.transitions(run.id);
    expect(steps.map((step) => [step.fromStatus, step.toStatus])).toEqual([
      [null, "queued"],
      ["queued", "running"],
      ["running", "waiting"],
      ["waiting", "running"],
      ["running", "succeeded"],
    ]);
    expect(steps[2].reason).toBe("window full");
    expect(() => hdb.db.prepare("UPDATE run_transitions SET reason = 'x'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM run_transitions").run()).toThrow(/append-only/);
  });

  it("refuses moves out of a finished run and wait kinds or results on the wrong status", () => {
    const { runs } = openStore();
    const run = runs.create(delegation());
    expect(() => runs.transition(run.id, "succeeded")).toThrow(/queued to succeeded/);
    runs.transition(run.id, "running");
    expect(() => runs.transition(run.id, "waiting")).toThrow(/wait kind/);
    expect(() => runs.transition(run.id, "running", { waitKind: "quota" })).toThrow(/wait kind/);
    expect(() => runs.transition(run.id, "running", { failureClass: "quota" })).toThrow(/failure class/);
    runs.transition(run.id, "cancelled");
    expect(() => runs.transition(run.id, "running")).toThrow(/cancelled to running/);
    expect(runs.transitions(run.id)).toHaveLength(3);
    expect(() => runs.transition("missing", "running")).toThrow(/no run missing/);
  });

  it("boot pass: a run left running by an older boot, with no one to hand a rerun to, becomes interrupted with one transition row", () => {
    const first = openStore();
    const left = first.runs.create(delegation());
    first.runs.transition(left.id, "running");
    first.hdb.close();
    const second = openStore(first.dataDir);
    const fresh = second.runs.create(delegation({ threadId: "thread-2", sessionKey: "bot-1:thread-2" }));
    second.runs.transition(fresh.id, "running");
    const timers = createTimerService(second.hdb);
    const reconcileOnce = () => reconcile({ db: second.hdb.db, runs: second.runs, timers, outbox: createOutbox(second.hdb, timers), now: Date.now });
    const { interrupted } = reconcileOnce();
    expect(interrupted.map((run) => run.id)).toEqual([left.id]);
    // The earlier boot closed cleanly: an upgrade, not a crash.
    expect(second.runs.get(left.id)).toMatchObject({ status: "interrupted", interruptReason: "upgrade", bootId: second.hdb.bootId });
    expect(second.runs.get(fresh.id)?.status).toBe("running");
    const steps = second.runs.transitions(left.id);
    expect(steps).toHaveLength(3);
    expect(steps[2]).toMatchObject({ fromStatus: "running", toStatus: "interrupted", reason: "restart", bootId: second.hdb.bootId });
    // A second pass in the same boot finds nothing more.
    expect(reconcileOnce().interrupted).toEqual([]);
  });

  it("queries runs by root, parent, bot, role and status", () => {
    const { runs } = openStore();
    const lead = runs.create({ kind: "lead_turn", requested: selection, selectionSource: "bot_default", botId: "lead", roleId: "lead" });
    const childA = runs.create(delegation({ parentRunId: lead.id }));
    const childB = runs.create(delegation({ parentRunId: lead.id, botId: "bot-2", roleId: "reviewer" }));
    const grandchild = runs.create(delegation({ parentRunId: childA.id, botId: "bot-3", roleId: "worker" }));
    const unrelated = runs.create(delegation({ botId: "bot-9", roleId: "worker" }));
    runs.transition(childB.id, "running");
    const ids = (list: { id: string }[]) => list.map((run) => run.id).sort();
    expect(childA.rootRunId).toBe(lead.id);
    expect(grandchild.rootRunId).toBe(lead.id);
    expect(ids(runs.list({ rootRunId: lead.id }))).toEqual(ids([lead, childA, childB, grandchild]));
    expect(ids(runs.list({ parentRunId: lead.id }))).toEqual(ids([childA, childB]));
    expect(ids(runs.list({ botId: "bot-2" }))).toEqual([childB.id]);
    expect(ids(runs.list({ roleId: "worker" }))).toEqual(ids([childA, grandchild, unrelated]));
    expect(ids(runs.list({ status: "running" }))).toEqual([childB.id]);
    expect(ids(runs.list({ roleId: "worker", status: "queued" }))).toEqual(ids([childA, grandchild, unrelated]));
    expect(() => runs.create(delegation({ parentRunId: "missing" }))).toThrow(/no run missing/);
  });
});

describe("per-session lock and running sessions (P1-22)", () => {
  it("holds one live run per session key: queued, running and waiting runs hold it, an ended run frees it", () => {
    const { runs } = openStore();
    const first = runs.create(delegation({ sessionKey: "session-1" }));
    expect(() => runs.create(delegation({ botId: "bot-2", sessionKey: "session-1" }))).toThrow(/session-1 already has live run .*queued/);
    runs.transition(first.id, "running");
    runs.transition(first.id, "waiting", { waitKind: "quota" });
    expect(runs.liveOnSession("session-1")?.id).toBe(first.id);
    expect(() => runs.create(delegation({ sessionKey: "session-1" }))).toThrow(/waiting/);
    runs.transition(first.id, "cancelled");
    expect(runs.liveOnSession("session-1")).toBeNull();
    const next = runs.create(delegation({ sessionKey: "session-1" }));
    expect(runs.liveOnSession("session-1")?.id).toBe(next.id);
    // Runs with no session key take no lock.
    runs.create({ kind: "lead_turn", requested: selection, selectionSource: "bot_default", botId: "lead" });
    runs.create({ kind: "lead_turn", requested: selection, selectionSource: "bot_default", botId: "lead" });
  });

  it("a run on its own session keys it by its id, so two runs in one thread hold two sessions; a retry gets a session of its own", () => {
    const { runs } = openStore();
    const alpha = runs.create({ kind: "room_turn", requested: selection, selectionSource: "bot_default", botId: "alpha", threadId: "room-thread", ownSession: true });
    const bravo = runs.create({ kind: "room_turn", requested: selection, selectionSource: "bot_default", botId: "bravo", threadId: "room-thread", ownSession: true });
    expect(alpha.sessionKey).toBe(alpha.id);
    expect(bravo.sessionKey).toBe(bravo.id);
    expect(() => runs.create({ ...delegation(), ownSession: true, sessionKey: "x" })).toThrow(/no other session key/);
    runs.transition(alpha.id, "failed", { failureClass: "timed_out" });
    const retry = runs.retryWith(alpha.id, { requested: selection, selectionSource: "recovery" });
    expect(retry.sessionKey).toBe(retry.id);
  });

  it("counts a bot's running sessions only: a waiting (quota) run and other bots' runs hold no slot", () => {
    const { runs } = openStore();
    const delegated = runs.create(delegation({ threadId: "slice-thread", sessionKey: "slice-thread" }));
    const room = runs.create({ kind: "room_turn", requested: selection, selectionSource: "bot_default", botId: "bot-1", threadId: "room-thread", ownSession: true });
    const parked = runs.create(delegation({ threadId: "parked-thread", sessionKey: "parked-thread" }));
    const lead = runs.create({ kind: "lead_turn", requested: selection, selectionSource: "bot_default", botId: "bot-1", threadId: "lead-thread" });
    runs.create(delegation({ botId: "bot-2", threadId: "other", sessionKey: "other" }));
    expect(runs.runningSessions("bot-1")).toEqual([]);
    for (const run of [delegated, room, parked, lead]) runs.transition(run.id, "running");
    runs.transition(parked.id, "waiting", { waitKind: "quota" });
    expect(runs.runningSessions("bot-1").sort()).toEqual(["lead-thread", room.id, "slice-thread"].sort());
    expect(runs.runningSessions("bot-2")).toEqual([]);
    runs.transition(parked.id, "running");
    expect(runs.runningSessions("bot-1")).toContain("parked-thread");
  });
});
