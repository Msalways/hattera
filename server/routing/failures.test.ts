// P1-16 acceptance, on the routing spine without the harness: the
// failure-to-action table for delegated runs. The end to end claims are in
// failures.e2e.test.ts. Neutral placeholders only: routing code and its
// tests name no real engine (P1-02).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import type { EngineCapability } from "../../shared/routing.ts";
import { engineCapability } from "./capabilities.ts";
import { checkRedo, routeSelection, type DelegateRequest } from "./delegate.ts";
import { avoidedBy, failureAction } from "./failures.ts";
import type { Headroom } from "./quota.ts";
import { decide, type RouterWorld } from "./router.ts";
import { noteTurnError, settleDelegatedRun, startRoutingSpine, startSpineTimers, stopRoutingSpine, type RoutingSpine } from "./spine.ts";
import { testClock } from "../testing/test-clock.ts";
import { buildEnvelope, OWNER_RULES_HEADER } from "../knowledge/envelope.ts";
import { STANDING_RULE } from "../knowledge/predicates.ts";
import { standingRulesShown } from "../knowledge/retrieve.ts";
import { createKnowledgeStore } from "../knowledge/store.ts";

afterEach(() => {
  stopRoutingSpine();
  vi.useRealTimers();
});

describe("the failure-to-action table (P1-16)", () => {
  const limited = (until: number | null, waitAdvised: boolean): Headroom => ({ status: "limited", until, waitAdvised, source: "limit_error", running: 0 });
  const ok: Headroom = { status: "ok", running: 0, windows: [] };

  it("maps each class to one action", () => {
    const act = (failureClass: string, headroom: Headroom | null = ok, routed = true) => failureAction({ failureClass, headroom, routed });
    expect(act("quota", limited(Date.now() + 600_000, true))).toMatchObject({ kind: "wait" });
    expect(act("quota", limited(Date.now() + 3 * 3_600_000, false))).toEqual({ kind: "reroute" });
    // A limit with no known reset is never waited for.
    expect(act("quota", limited(null, false))).toEqual({ kind: "reroute" });
    for (const failureClass of ["auth", "unknown_model", "engine_startup"]) expect(act(failureClass)).toEqual({ kind: "reroute" });
    for (const failureClass of ["invalid_request", "provider_safety"]) expect(act(failureClass)).toEqual({ kind: "report", reason: "no-fallback" });
    for (const failureClass of ["worker_reported", "worker_too_big", "worker_blocked"]) expect(act(failureClass)).toEqual({ kind: "report", reason: "worker" });
    // The driver already retried a transient failure with backoff.
    for (const failureClass of ["rate_limited", "overloaded", "server_error", "connection_reset", "timeout"]) expect(act(failureClass)).toEqual({ kind: "report", reason: "transient" });
    for (const failureClass of ["unknown", "terminal_exit", "interrupted", "not_found"]) expect(act(failureClass)).toEqual({ kind: "report", reason: "other" });
    // A run on an explicit pick outside any role has no router to ask.
    expect(act("auth", ok, false)).toEqual({ kind: "report", reason: "no-role" });
  });

  it("rules out the accounts and entries earlier attempts failed on; a sign-in failure rules out only the model that failed", () => {
    const run = (instanceId: string, model: string, failureClass: string | null) => ({ failureClass, requested: { instanceId, model, frozen: true as const } });
    expect(avoidedBy([run("acct-a", "m", "auth"), run("acct-b", "m", "unknown_model"), run("acct-c", "m", "quota"), run("acct-d", "m", "engine_startup"), run("acct-e", "m", null)]))
      .toEqual({ accounts: ["acct-d"], signInModels: [{ instanceId: "acct-a", model: "m" }], entries: [{ instanceId: "acct-b", model: "m", variant: "" }] });
  });
});

// ── On the spine ────────────────────────────────────────────────────────

const ACCOUNTS = [
  { instanceId: "acct-a", vendor: "vendor-a", tier: "standard" },
  { instanceId: "acct-b", vendor: "vendor-b", tier: "standard" },
  { instanceId: "acct-c", vendor: "vendor-c", tier: "economy" },
  { instanceId: "acct-p", vendor: "vendor-a", tier: "premium" },
];
const engines: SelectableInstance[] = ACCOUNTS.map(({ instanceId, vendor }) => ({
  instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" },
  models: { default: "model-x", options: [{ id: "model-x", label: "model-x", vendor }] },
}));
const brief = (overrides: Partial<DelegateRequest> = {}): DelegateRequest => ({ toBotId: "worker", role: "builder", title: "Slice", brief: { goal: "Build it.", doneCheck: "tests pass" }, ...overrides });
const facts = () => ({ effortLevels: null, variants: [] });
const keyOf = (instanceId: string) => ({ instanceId, model: "model-x", variant: "" });

function spineWithPool(options: Partial<Parameters<typeof startRoutingSpine>[0]> = {}): RoutingSpine {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-failures-")), appVersion: "1.2.3", ...options });
  spine.pool.sync(engines);
  // The owner admits each account's model at its tier (S1 admission).
  spine.pool.patch({ entries: ACCOUNTS.map(({ instanceId, tier }) => ({ instanceId, model: "model-x", tier, status: "in_pool" as const })) });
  return spine;
}

function world(spine: RoutingSpine): RouterWorld {
  // Engines that enforce permissions per call, with Ask and Approve for me:
  // the builder writes, and a run may carry its approval mode (P2-23).
  return { pool: spine.pool.list(engines), engines: engines.map((engine) => ({ ...engineCapability(engine, null), perCallEnforcement: true, approvalModes: ["ask", "auto"] as EngineCapability["approvalModes"] })),
    models: () => null, quota: spine.headroom, now: Date.now() };
}
const roles = (spine: RoutingSpine) => spine.roles.list({ chiefBotIds: [] });
const builder = (spine: RoutingSpine) => spine.roles.get("builder", { chiefBotIds: [] })!;

/** A builder run on `instanceId`, as the lead's delegate makes it, started. */
function delegated(spine: RoutingSpine, instanceId: string, threadId: string, request: DelegateRequest = brief(), constraints: Parameters<typeof decide>[1]["constraints"] = undefined) {
  const decided = decide(world(spine), { role: builder(spine), pick: keyOf(instanceId), reason: "the test's pick", requestedBy: { kind: "lead", botId: "lead" }, ...(constraints ? { constraints } : {}) });
  if (!decided.ok) throw new Error(decided.error);
  const decision = spine.routeDecisions.record(decided.decision);
  const run = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId, requested: { instanceId, model: "model-x" }, selectionSource: "lead", routeDecisionId: decision.id, request,
    requester: { botId: "lead", threadId: "lead-thread" } });
  spine.delegations.starting(threadId);
  return run;
}
const failed = { ok: false, reply: "", failure: "Delegated turn did not finish" };

describe("delegated run failures (P1-16)", () => {
  it("a rerouted run keeps the run's approval mode and its role's writer rule (P2-23)", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-p23", brief(), { approvalMode: "auto" });
    noteTurnError({ instanceId: "acct-a", threadId: "thread-p23", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    expect(settleDelegatedRun("thread-p23", failed)?.recovery).toEqual({ kind: "reroute", runId: run.id });
    // acct-b cannot enforce permissions per call, so the only other standard
    // entry is out for the builder: the reroute goes down a tier instead.
    const view = world(spine);
    const engines = view.engines.map((engine) => engine.instanceId === "acct-b" ? { ...engine, perCallEnforcement: false } : engine);
    const planned = spine.delegations.planReroute(run.id, { ...view, engines }, roles(spine));
    expect(planned.ok).toBe(true);
    const plan = (planned as Extract<typeof planned, { ok: true }>).plan;
    expect(plan.selection.instanceId).toBe("acct-c");
    expect(plan.decision.constraints.approvalMode).toBe("auto");
  });

  it("quota before progress, reset in 3 hours: a new run on another account; bot and thread models untouched; one recovery row of scope run", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    const settled = settleDelegatedRun("thread-1", failed);
    expect(settled?.recovery).toEqual({ kind: "reroute", runId: run.id });

    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    expect(planned.ok).toBe(true);
    const plan = (planned as Extract<typeof planned, { ok: true }>).plan;
    expect(plan.selection.instanceId).not.toBe("acct-a");
    // Never above the failed run's tier.
    expect(plan.selection.instanceId).not.toBe("acct-p");
    const next = spine.delegations.commitReroute(plan, "thread-2", true, () => "");

    expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "quota" });
    expect(next.run.requester).toEqual({ botId: "lead", threadId: "lead-thread" });
    expect(next.run).toMatchObject({ status: "queued", previousRunId: run.id, rootRunId: run.rootRunId, threadId: "thread-2", sessionKey: "thread-2", selectionSource: "recovery", roleId: "builder", botId: "worker" });
    expect(spine.routeDecisions.get(next.run.routeDecisionId!)).toMatchObject({ requestedBy: { kind: "system", component: "failure-table" } });
    expect(next.message).toContain(`[Delegated run ${next.run.id}: Slice]`);
    expect(next.message).not.toContain("Continuation of run");

    const changes = spine.modelChanges.list();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ scope: "run", scopeId: run.rootRunId, source: "recovery", runId: next.run.id, from: { instanceId: "acct-a" }, to: { instanceId: plan.selection.instanceId } });
    expect(spine.modelChanges.list({ scope: "bot" })).toEqual([]);
    expect(spine.modelChanges.list({ scope: "thread" })).toEqual([]);
  });

  it("quota with the reset in 10 minutes: the run waits, holds no slot, and resumes after the clock passes the reset", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
    const spine = spineWithPool({ timerAlarm: clock.alarm });
    const resume = vi.fn((timer: { ref: string }) => void spine.delegations.starting(spine.runs.get(timer.ref)!.threadId!));
    spine.timers.handle("run_resume", resume);
    await startSpineTimers();
    const run = delegated(spine, "acct-a", "thread-1");
    expect(spine.quota.reservations("acct-a")).toHaveLength(1);
    const resetsAt = Date.now() + 10 * 60_000;
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt });
    const settled = settleDelegatedRun("thread-1", failed);
    expect(settled?.recovery).toEqual({ kind: "wait", runId: run.id, until: resetsAt });
    expect(spine.runs.get(run.id)).toMatchObject({ status: "waiting", waitKind: "quota" });
    expect(spine.quota.reservations("acct-a")).toEqual([]);

    // Its resume is a durable timer, written with the wait.
    expect(spine.timers.pending({ kind: "run_resume" })).toEqual([expect.objectContaining({ ref: run.id, dueAt: resetsAt })]);
    await clock.advance(10 * 60_000 - 1);
    expect(resume).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(spine.runs.get(run.id)).toMatchObject({ status: "running" });
    expect(spine.delegations.resumeText(run.id)).toContain(`Run ${run.id} resumes`);
    expect(spine.runs.list({ rootRunId: run.rootRunId })).toHaveLength(1);
  });

  it("a run waiting on quota outlasts a restart and resumes at the reset on its own selection, once (P2-10)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = testClock({ now: Date.now, moveTo: (at) => vi.setSystemTime(at) });
    const dataDir = mkdtempSync(join(tmpdir(), "omb-failures-"));
    const first = spineWithPool({ dataDir, timerAlarm: clock.alarm });
    const run = delegated(first, "acct-a", "thread-1");
    const resetsAt = Date.now() + 10 * 60_000;
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt });
    expect(settleDelegatedRun("thread-1", failed)?.recovery).toEqual({ kind: "wait", runId: run.id, until: resetsAt });
    stopRoutingSpine();

    // The fixture server restarts: the run is still waiting, not interrupted.
    const resumed: string[] = [];
    const restart = async () => {
      const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3", timerAlarm: clock.alarm });
      spine.timers.handle("run_resume", (timer) => {
        resumed.push(timer.ref);
        spine.delegations.starting(spine.runs.get(timer.ref)!.threadId!);
      });
      await startSpineTimers();
      return spine;
    };
    const spine = await restart();
    expect(spine.boot.reconciled.interrupted).toEqual([]);
    expect(spine.runs.get(run.id)).toMatchObject({ status: "waiting", waitKind: "quota" });
    // Who to hand the resume back through is on the run itself.
    expect(spine.runs.get(run.id)?.requester).toEqual({ botId: "lead", threadId: "lead-thread" });
    await clock.advance(10 * 60_000 - 1);
    expect(resumed).toEqual([]);
    await clock.advance(1);
    expect(resumed).toEqual([run.id]);
    expect(spine.runs.get(run.id)).toMatchObject({ status: "running", requested: { instanceId: "acct-a", model: "model-x" } });
    expect(spine.runs.transitions(run.id).map((transition) => transition.toStatus)).toEqual(["queued", "running", "waiting", "running"]);
    expect(spine.runs.list({ rootRunId: run.rootRunId })).toHaveLength(1);
    expect(spine.runs.segments.list(run.id).map((segment) => segment.reason)).toEqual(["initial", "resume"]);

    // Another restart never fires it again.
    settleDelegatedRun("thread-1", { ok: true, reply: "done", failure: "" });
    stopRoutingSpine();
    await restart();
    await clock.advance(60 * 60_000);
    expect(resumed).toEqual([run.id]);
  });

  it("a waiting run whose resume fired but did not finish before a restart resumes after it; one without a timer is interrupted (P2-10)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-failures-"));
    const first = spineWithPool({ dataDir });
    const cut = delegated(first, "acct-a", "thread-1");
    const old = delegated(first, "acct-b", "thread-2");
    first.runs.atomic(() => {
      first.runs.transition(cut.id, "waiting", { waitKind: "quota" });
      first.timers.schedule("run_resume", cut.id, Date.now() - 1, { taskId: "task-1" });
    });
    // Claimed (fired) and then the process ends before the run resumed.
    first.hdb.db.prepare("UPDATE timers SET state = 'fired', fired_at = ?, attempts = 1 WHERE ref = ?").run(Date.now(), cut.id);
    // A run parked before durable timers: nothing will resume it.
    first.runs.transition(old.id, "waiting", { waitKind: "quota" });
    stopRoutingSpine();

    const spine = startRoutingSpine({ dataDir, appVersion: "1.2.3" });
    expect(spine.boot.order).toEqual(["orphan-sweep", "cut-turns", "waiting-runs", "reconcile"]);
    expect(spine.boot.resumesRearmed.map((run) => run.id)).toEqual([cut.id]);
    expect(spine.timers.pending({ kind: "run_resume" })).toEqual([expect.objectContaining({ ref: cut.id, payload: { taskId: "task-1" } })]);
    expect(spine.runs.get(cut.id)?.status).toBe("waiting");
    expect(spine.boot.reconciled.interrupted.map((run) => run.id)).toEqual([old.id]);
  });

  it("a waiting run that is cancelled, fails or resumes another way takes its resume timer with it (P2-10)", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 600_000 });
    settleDelegatedRun("thread-1", failed);
    expect(spine.timers.pending({ ref: run.id })).toHaveLength(1);
    spine.runs.transition(run.id, "cancelled", { reason: "the owner stopped it" });
    expect(spine.timers.pending({ ref: run.id })).toEqual([]);
    expect(spine.timers.history("run_resume", run.id).map((timer) => timer.state)).toEqual(["cancelled"]);
  });

  it("unknown model: the entry is unavailable for that account and the next candidate is used", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "API Error: model not found: model-x" });
    expect(settleDelegatedRun("thread-1", failed)?.recovery).toEqual({ kind: "reroute", runId: run.id });
    const entry = spine.pool.list(engines).entries.find((candidate) => candidate.instanceId === "acct-a")!;
    expect(entry).toMatchObject({ available: false, unavailableReason: expect.stringContaining("unavailable for this account") });
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    expect(planned.ok && planned.plan.selection.instanceId).toBe("acct-b");
    expect(planned.ok && planned.plan.decision.excluded.find((excluded) => excluded.key.instanceId === "acct-a")?.code).toBe("no-models");
    // The owner clears the mark by setting the entry again.
    spine.pool.patch({ entries: [{ instanceId: "acct-a", model: "model-x", status: "in_pool" }] });
    expect(spine.pool.list(engines).entries.find((candidate) => candidate.instanceId === "acct-a")?.available).toBe(true);
  });

  it("an engine that could not start, or a sign-in failure, moves on and never comes back to that account in the same work", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "spawn failed", setup: true });
    expect(settleDelegatedRun("thread-1", failed)?.recovery?.kind).toBe("reroute");
    const first = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    if (!first.ok) throw new Error(first.report);
    expect(first.plan.decision.excluded.find((excluded) => excluded.key.instanceId === "acct-a")).toMatchObject({ code: "failed-before" });
    const second = spine.delegations.commitReroute(first.plan, "thread-2", true, () => "").run;
    spine.delegations.starting("thread-2");
    noteTurnError({ instanceId: second.requested.instanceId, threadId: "thread-2", message: "401 Unauthorized" });
    settleDelegatedRun("thread-2", failed);
    expect(spine.runs.get(second.id)).toMatchObject({ status: "running" });
    const third = spine.delegations.planReroute(second.id, world(spine), roles(spine));
    if (!third.ok) throw new Error(third.report);
    expect(["acct-a", second.requested.instanceId]).not.toContain(third.plan.selection.instanceId);
  });

  it("provider safety: no new run; the lead receives the failure", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "This request was blocked by our safety systems." });
    const settled = settleDelegatedRun("thread-1", failed);
    expect(settled?.recovery).toBeUndefined();
    expect(settled?.failure).toContain("Delegated run failed (provider_safety)");
    expect(settled?.failure).toContain("no other model is tried");
    expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "provider_safety" });
    expect(spine.runs.list({ rootRunId: run.rootRunId })).toHaveLength(1);
  });

  it("worker submits too_big: no new run; the lead gets the result with the split hint; premium on that first failure is refused, with a reason or without", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    spine.delegations.submit("thread-1", "worker", { status: "too_big", summary: "Three slices in one.", artifacts: [], openQuestions: [], proposedSplit: [{ title: "A", goal: "Do A." }] });
    const settled = settleDelegatedRun("thread-1", { ok: true, reply: "", failure: "" });
    expect(settled?.recovery).toBeUndefined();
    expect(settled?.reply).toContain("status: too_big");
    expect(settled?.reply).toContain("proposed split: 1. A: Do A.");
    expect(settled?.reply).toContain(`re-split the task or sharpen the brief, then delegate again with previous_run ${run.id}`);
    expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "worker_too_big" });
    expect(spine.runs.list({ rootRunId: run.rootRunId })).toHaveLength(1);

    const redo = checkRedo(run.id, spine.runs);
    if (!redo.ok) throw new Error(redo.error);
    expect(redo.value.workerFailures).toBe(1);
    const lead = { botId: "lead" };
    const premium = routeSelection(brief({ tier: "premium", previousRun: run.id }), world(spine), roles(spine), lead, facts, redo.value);
    expect(premium).toMatchObject({ ok: false, error: expect.stringContaining(`Run ${run.id} failed once (worker_too_big). Re-split the task or sharpen the brief first`) });
    // Decision D1 (assurance routing, slice 1): too_big is no capability
    // failure, so it is no evidence for a tier above the default, and a
    // reason no longer stands in for evidence (it was accepted before).
    const reasoned = routeSelection(brief({ tier: "premium", previousRun: run.id, reason: "the split slices each need the whole schema in view" }), world(spine), roles(spine), lead, facts, redo.value);
    expect(reasoned).toMatchObject({ ok: false, error: expect.stringContaining("Work above the default tier needs evidence") });
    // A sharper brief on the default tier needs no reason; the new run is linked back.
    // too_big is no capability failure: the redo does not climb the ladder.
    expect(routeSelection(brief({ previousRun: run.id }), world(spine), roles(spine), lead, facts, redo.value))
      .toMatchObject({ ok: true, value: { decision: { profile: {}, chosen: { tier: "standard" }, reason: null } } });
    const again = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId: "thread-2", requested: { instanceId: "acct-b", model: "model-x" }, previousRunId: run.id });
    expect(again).toMatchObject({ previousRunId: run.id, rootRunId: run.rootRunId });
    expect(checkRedo("no-such-run", spine.runs).ok).toBe(false);
  });

  it("worker reports failed, a capability failure: the redo climbs one tier with the failure as its reason; further still needs the lead's (S1 ladder)", () => {
    const spine = spineWithPool();
    const lead = { botId: "lead" };
    const failOn = (instanceId: string, threadId: string) => {
      const run = delegated(spine, instanceId, threadId);
      spine.delegations.submit(threadId, "worker", { status: "failed", summary: "The types would not line up.", artifacts: [], openQuestions: [], proposedSplit: [] });
      settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
      expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "worker_reported" });
      const redo = checkRedo(run.id, spine.runs);
      if (!redo.ok) throw new Error(redo.error);
      return { run, redo: redo.value };
    };
    // From the cheapest tier: one step up, to the role's default.
    const cheap = failOn("acct-c", "thread-1");
    expect(routeSelection(brief({ previousRun: cheap.run.id }), world(spine), roles(spine), lead, facts, cheap.redo)).toMatchObject({ ok: true, value: {
      decision: { profile: { tier: "standard" }, chosen: { tier: "standard" }, chosenBy: "router-top", reason: `escalation: run ${cheap.run.id} failed (worker_reported) on tier economy` },
    } });
    // Two steps up has no evidence: the failure opens one step, and a reason
    // does not open the next.
    expect(routeSelection(brief({ previousRun: cheap.run.id, tier: "premium" }), world(spine), roles(spine), lead, facts, cheap.redo)).toMatchObject({ ok: false });
    expect(routeSelection(brief({ previousRun: cheap.run.id, tier: "premium", reason: "it is hard" }), world(spine), roles(spine), lead, facts, cheap.redo))
      .toMatchObject({ ok: false, error: expect.stringContaining("Work above the default tier needs evidence") });
    // From the default tier: one step up is premium, with no reason from the lead.
    const mid = failOn("acct-a", "thread-2");
    expect(routeSelection(brief({ previousRun: mid.run.id }), world(spine), roles(spine), lead, facts, mid.redo)).toMatchObject({ ok: true, value: {
      selection: { instanceId: "acct-p" }, decision: { profile: { tier: "premium" }, reason: `escalation: run ${mid.run.id} failed (worker_reported) on tier standard` },
    } });
    // The lead may stay on the failed tier instead.
    expect(routeSelection(brief({ previousRun: mid.run.id, tier: "standard" }), world(spine), roles(spine), lead, facts, mid.redo)).toMatchObject({ ok: true, value: { decision: { chosen: { tier: "standard" } } } });
    // The step is the evidence the decision records; a pick in the opened
    // tier carries the failure as its reason too.
    expect(routeSelection(brief({ previousRun: mid.run.id, tier: "premium" }), world(spine), roles(spine), lead, facts, mid.redo)).toMatchObject({ ok: true, value: {
      decision: { constraints: { evidence: { runId: mid.run.id, tier: "premium" } }, concerns: ["above-default-tier"] } } });
    // The same tier asked for with no failed run behind it is refused.
    expect(routeSelection(brief({ tier: "premium", reason: "the types are hard" }), world(spine), roles(spine), lead, facts)).toMatchObject({ ok: false });
  });

  it("the ladder never climbs into a builder's high-risk tiers, hard or risky: risk buys review, not a stronger executor", () => {
    const spine = spineWithPool();
    spine.roles.patchRoles([{ roleId: "builder", allowedTiers: ["economy", "standard"], defaultTier: "standard", highRiskTiers: ["premium"] }],
      { tiers: spine.pool.list(engines).tiers, botExists: () => true });
    const lead = { botId: "lead" };
    const run = delegated(spine, "acct-a", "thread-1");
    spine.delegations.submit("thread-1", "worker", { status: "failed", summary: "The types would not line up.", artifacts: [], openQuestions: [], proposedSplit: [] });
    settleDelegatedRun("thread-1", { ok: true, reply: "", failure: "" });
    const redo = checkRedo(run.id, spine.runs);
    if (!redo.ok) throw new Error(redo.error);
    // A hard slice: no climb into premium, the high-risk tier.
    expect(routeSelection(brief({ previousRun: run.id, complexity: "high" }), world(spine), roles(spine), lead, facts, redo.value))
      .toMatchObject({ ok: true, value: { decision: { chosen: { tier: "standard" }, reason: null } } });
    // Decision (plan section 5.1): the same slice marked high risk climbed to
    // premium before slice 1; the builder is a writer, so it stays.
    // Slice 2: the request carries the run's risk level; high is what highRisk was.
    expect(routeSelection(brief({ previousRun: run.id, complexity: "high", risk: "high" }), world(spine), roles(spine), lead, facts, redo.value))
      .toMatchObject({ ok: true, value: { decision: { chosen: { tier: "standard" }, reason: null } } });
    // A reviewing role's high-risk tiers are its own route on a high-risk
    // brief: the ladder may step into them, as the router opens them.
    spine.roles.patchRoles([{ roleId: "verifier", allowedTiers: ["economy", "standard"], defaultTier: "standard", highRiskTiers: ["premium"] }],
      { tiers: spine.pool.list(engines).tiers, botExists: () => true });
    // Slice 2: risk "high" replaces highRisk: true on the request.
    expect(routeSelection(brief({ role: "verifier", previousRun: run.id, risk: "high" }), world(spine), roles(spine), lead, facts, redo.value))
      .toMatchObject({ ok: true, value: { selection: { instanceId: "acct-p" }, decision: { roleId: "verifier", chosen: { tier: "premium" } } } });
  });

  it("recovery of an escalated run keeps to its tier or below and prefers the default; it never climbs", () => {
    const spine = spineWithPool();
    // The run got to premium on a failed run's evidence (the ladder).
    const run = delegated(spine, "acct-p", "thread-1", brief(), { evidence: { runId: "earlier", tier: "premium" } });
    noteTurnError({ instanceId: "acct-p", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    expect(settleDelegatedRun("thread-1", failed)?.recovery?.kind).toBe("reroute");
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    if (!planned.ok) throw new Error(planned.report);
    expect(planned.plan.decision).toMatchObject({ chosen: { tier: "standard" }, constraints: { evidence: { runId: run.id, tier: "premium" } }, requestedBy: { kind: "system" } });
  });

  it("no candidate left: the run fails with no-candidate and the exclusion list, back to the lead", () => {
    const spine = spineWithPool();
    for (const instanceId of ["acct-b", "acct-c"]) spine.quota.recordLimitError(instanceId, { message: "usage limit reached", resetsAt: Date.now() + 3 * 3_600_000 });
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    expect(settleDelegatedRun("thread-1", failed)?.recovery?.kind).toBe("reroute");
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    expect(planned.ok).toBe(false);
    const report = (planned as { report: string }).report;
    expect(report).toContain("Delegated run failed (no-candidate)");
    expect(report).toContain("acct-b · model-x (quota-limited)");
    expect(report).toContain("acct-c · model-x (quota-limited)");
    // The premium entry is left to the lead, never taken by recovery, though
    // nothing at or below the default can serve (the router's availability
    // rule opens it for the lead's own delegate, not for a recovery).
    expect(report).toContain("1 candidate(s) above that tier are left to you");
    expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "no-candidate" });
    expect(spine.modelChanges.list()).toEqual([]);
  });

  it("after progress, the next run gets a continuation note with the last message and the thread", () => {
    const spine = spineWithPool();
    const run = delegated(spine, "acct-a", "thread-1");
    spine.delegations.noteTokens("thread-1", "worker", 500, 120);
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    settleDelegatedRun("thread-1", { ...failed, lastText: "Wrote the parser; tests next." });
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    if (!planned.ok) throw new Error(planned.report);
    const { message } = spine.delegations.commitReroute(planned.plan, "thread-2", false, () => "");
    expect(message).toContain(`[Continuation of run ${run.id}, which stopped (quota) after making progress. Its thread: thread-1.]`);
    expect(message).toContain("Its last message: Wrote the parser; tests next.");
  });

  it("a rerouted run's first message, in its new thread, carries its own knowledge envelope: the owner's standing rules (F2c)", () => {
    const spine = spineWithPool();
    const store = createKnowledgeStore(spine.hdb.db);
    const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:test");
    const rule = "From now on, never force push to a shared branch.";
    store.addFact({ subjectEntityId: owner, predicate: STANDING_RULE, object: { literal: rule }, statement: rule, scope: "work_prefs:owner", audience: ["owner"],
      status: "active", confidence: 0.95, trust: "owner" }, [], "owner");
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    settleDelegatedRun("thread-1", failed);
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    if (!planned.ok) throw new Error(planned.report);
    const asked: Array<{ runId: string; goal: string | null }> = [];
    const { run: next, message } = spine.delegations.commitReroute(planned.plan, "thread-2", true, (built, request) => {
      asked.push({ runId: built.id, goal: request?.brief.goal ?? null });
      return buildEnvelope(spine.hdb.db, { runId: built.id, botId: "worker", role: built.roleId ?? "worker", audience: spine.runs.audience(built.id) ?? [], asOf: Date.now() + 1_000,
        brief: { goal: request!.brief.goal }, knowledgeTools: true }).text;
    });
    // Built for the new run, under the audience it inherited, from its brief.
    expect(asked).toEqual([{ runId: next.id, goal: brief().brief.goal }]);
    expect(message.split("\n")[0]).toBe(`[Delegated run ${next.id}: ${brief().title}]`);
    expect(message).toContain(`${OWNER_RULES_HEADER}\n- ${rule}`);
    expect(standingRulesShown(spine.hdb.db, { kind: "run", id: next.id, role: "builder", audience: ["owner"], asOf: Date.now() }).map((shown) => shown.text)).toEqual([rule]);
  });

  it("a run on an explicit pick outside any role goes back to the lead", () => {
    const spine = spineWithPool();
    const run = spine.delegations.open({ botId: "worker", audience: ["owner"], threadId: "thread-1", requested: { instanceId: "acct-a", model: "model-x" } });
    spine.delegations.starting("thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "401 Unauthorized" });
    const settled = settleDelegatedRun("thread-1", failed);
    expect(settled?.recovery).toBeUndefined();
    expect(settled?.failure).toContain("this run serves no role");
    expect(spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "auth" });
  });
});
