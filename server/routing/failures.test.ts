// P1-16 acceptance, on the routing spine without the harness: the
// failure-to-action table for delegated runs. The end to end claims are in
// failures.e2e.test.ts. Neutral placeholders only: routing code and its
// tests name no real engine (P1-02).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { perLevel, type EngineCapability } from "../../shared/routing.ts";
import { engineCapability } from "./capabilities.ts";
import { checkRedo, profileOf, routeSelection, type DelegateRequest } from "./delegate.ts";
import { avoidedBy, failureAction } from "./failures.ts";
import { leadLabel, modelMentions } from "./lead-routing.ts";
import { setOwnerLevel, workSoFar } from "./work-so-far.ts";
import type { Headroom } from "./quota.ts";
import { decide, type RouterWorld } from "./router.ts";
import { needOwnerLevelForRun, noteTurnError, settleDelegatedRun, startSpineTimers, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { saveLevels } from "../testing/pool-admission.ts";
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
  { instanceId: "acct-a", vendor: "vendor-a", level: "normal" },
  { instanceId: "acct-b", vendor: "vendor-b", level: "normal" },
  { instanceId: "acct-c", vendor: "vendor-c", level: "easy" },
  { instanceId: "acct-p", vendor: "vendor-a", level: "hard" },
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
  // The owner puts each account's model in its level.
  saveLevels(spine.pool, engines, perLevel((level) => ACCOUNTS.filter((account) => account.level === level).map(({ instanceId }) => [instanceId, "model-x"] as const)));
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
  const decided = decide(world(spine), { role: builder(spine), profile: { ...profileOf(request), judged: true }, pick: keyOf(instanceId), reason: "the test's pick", requestedBy: { kind: "lead", botId: "lead" }, ...(constraints ? { constraints } : {}) });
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
    // acct-b cannot enforce permissions per call, so the only other normal
    // entry is out for the builder: the next level up takes the work.
    const view = world(spine);
    const engines = view.engines.map((engine) => engine.instanceId === "acct-b" ? { ...engine, perCallEnforcement: false } : engine);
    const planned = spine.delegations.planReroute(run.id, { ...view, engines }, roles(spine));
    expect(planned.ok).toBe(true);
    const plan = (planned as Extract<typeof planned, { ok: true }>).plan;
    expect(plan.selection.instanceId).toBe("acct-p");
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
    // The other account of the same level, before any other level.
    expect(plan.selection.instanceId).toBe("acct-b");
    const next = spine.delegations.commitReroute(plan, "thread-2", true, () => "", false, "the notes it was given");

    expect(next.message).toContain("\n\nthe notes it was given\n");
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

    const redo = checkRedo(run.id, spine.runs, (ended) => workSoFar(spine, ended));
    if (!redo.ok) throw new Error(redo.error);
    // The worker's own word is no failed check: the work stays at its level,
    // and neither a pick nor a reason takes it above.
    expect(redo.value.soFar).toEqual({});
    const lead = { botId: "lead" };
    const above = { instanceId: "acct-p", model: "model-x" };
    for (const reason of [undefined, "the split slices each need the whole schema in view"]) {
      expect(routeSelection(brief({ selection: above, previousRun: run.id, ...(reason ? { reason } : {}) }), world(spine), roles(spine), lead, facts, redo.value))
        .toMatchObject({ ok: false, error: expect.stringContaining(`Run ${run.id} did not fail a check that has not moved its work yet, so the work stays at its level. Re-split the task or sharpen the brief first.`) });
    }
    expect(routeSelection(brief({ previousRun: run.id }), world(spine), roles(spine), lead, facts, redo.value))
      .toMatchObject({ ok: true, value: { decision: { level: "normal", chosen: { level: "normal" }, reason: null, concerns: [] } } });
    const again = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId: "thread-2", requested: { instanceId: "acct-b", model: "model-x" }, previousRunId: run.id });
    expect(again).toMatchObject({ previousRunId: run.id, rootRunId: run.rootRunId });
    expect(checkRedo("no-such-run", spine.runs, () => ({})).ok).toBe(false);
  });

  it("a result that failed Hattera's own tests is fixed by the model that did it, and a second failure moves the redo one level up; a worker that only says it failed counts for nothing", () => {
    const spine = spineWithPool();
    const lead = { botId: "lead" };
    const redoOf = (runId: string) => {
      const redo = checkRedo(runId, spine.runs, (ended) => workSoFar(spine, ended));
      if (!redo.ok) throw new Error(redo.error);
      return redo.value;
    };
    const again = (runId: string, more: Partial<DelegateRequest> = {}) => routeSelection(brief({ previousRun: runId, ...more }), world(spine), roles(spine), lead, facts, redoOf(runId));
    const FAILED_TESTS = { kind: "failed", sha: "a".repeat(40), command: "test", exitCode: 1 } as never;
    const ended = (instanceId: string, threadId: string, said: "tests" | "worker", request = brief(), previousRunId?: string) => {
      const run = previousRunId
        ? spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId, requested: { instanceId, model: "model-x" }, selectionSource: "router_top", request, previousRunId, requester: { botId: "lead", threadId: "lead-thread" } })
        : delegated(spine, instanceId, threadId, request);
      if (previousRunId) spine.delegations.starting(threadId);
      if (said === "worker") {
        spine.delegations.submit(threadId, "worker", { status: "failed", summary: "The types would not line up.", artifacts: [], openQuestions: [], proposedSplit: [] });
        settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
      } else {
        spine.runs.transition(run.id, "failed", { failureClass: "checks_failed", result: { status: "done", summary: "", checkState: FAILED_TESTS } });
      }
      return run.id;
    };
    const word = ended("acct-a", "thread-1", "worker");
    expect(spine.runs.get(word)).toMatchObject({ status: "failed", failureClass: "worker_reported" });
    expect(again(word)).toMatchObject({ ok: true, value: { decision: { chosen: { level: "normal" }, concerns: [] } } });

    const once = ended("acct-a", "thread-2", "tests");
    expect(again(once)).toMatchObject({ ok: true, value: { selection: { instanceId: "acct-a" }, decision: { level: "normal", concerns: [], constraints: { fix: { runId: once, failed: keyOf("acct-a"), level: "normal" } },
      why: expect.stringContaining(`Run ${once} failed a check, so the model that did it fixes it`) } } });
    // A stronger one needs the second failure, and the refusal says so.
    expect(again(once, { selection: { instanceId: "acct-p", model: "model-x" }, reason: "to be safe" })).toMatchObject({ ok: false, error: expect.stringContaining(`The model that did run ${once} fixes it first`) });

    const tested = ended("acct-a", "thread-2b", "tests", brief(), once);
    expect(again(tested)).toMatchObject({ ok: true, value: { selection: { instanceId: "acct-p" }, decision: {
      level: "hard", concerns: ["moved-up"], reason: null, constraints: { failed: [{ key: keyOf("acct-a") }, { key: keyOf("acct-a") }], evidence: { runId: tested, failed: keyOf("acct-a"), level: "normal" } }, why: expect.stringContaining(`Run ${tested} failed a check at normal, so the work moves up to hard.`),
    } } });
    // The lead may still name an entry below the level it moved to.
    expect(again(tested, { selection: { instanceId: "acct-b", model: "model-x" }, reason: "the brief is sharper now" })).toMatchObject({ ok: true, value: { decision: { chosen: { level: "normal" } } } });
    // Easy work that failed goes one level up, not two.
    const easy = ended("acct-c", "thread-3b", "tests", brief({ difficulty: "easy" }), ended("acct-c", "thread-3", "tests", brief({ difficulty: "easy" })));
    expect(again(easy, { difficulty: "easy" })).toMatchObject({ ok: true, value: { decision: { level: "normal" } } });
  });

  it("recovery of work that a failed check moved up stays at the level it moved to", () => {
    const spine = spineWithPool();
    const evidence = { runId: "earlier", failed: keyOf("acct-a"), level: "normal" as const };
    const run = delegated(spine, "acct-p", "thread-1", brief(), { evidence });
    noteTurnError({ instanceId: "acct-p", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    expect(settleDelegatedRun("thread-1", failed)?.recovery?.kind).toBe("reroute");
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    if (!planned.ok) throw new Error(planned.report);
    // Nothing in hard can run now, so the nearest level that can takes it.
    expect(planned.plan.decision).toMatchObject({ level: "hard", chosen: { level: "normal" }, constraints: { evidence, reached: "hard" }, concerns: ["fallback"], requestedBy: { kind: "system" } });
  });

  describe("one failed check moves the work once, by the run that failed it", () => {
    const lead = { botId: "lead" };
    const FAILED_TESTS = { kind: "failed", sha: "a".repeat(40), command: "test", exitCode: 1 } as never;
    const redo = (spine: RoutingSpine, previous: string) => {
      const found = checkRedo(previous, spine.runs, (ended) => workSoFar(spine, ended));
      if (!found.ok) throw new Error(found.error);
      const routed = routeSelection(brief({ previousRun: previous }), world(spine), roles(spine), lead, facts, found.value);
      if (!routed.ok) throw new Error(routed.error);
      return routed.value;
    };
    /** The redo of `previous` as the lead's delegate opens it, ended as said. */
    const redone = (spine: RoutingSpine, previous: string, threadId: string, end: "tests" | "too_big" | "cancelled" | "quota") => {
      const { selection, decision } = redo(spine, previous);
      const recorded = spine.routeDecisions.record(decision!);
      const run = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId, requested: selection, selectionSource: "router_top", routeDecisionId: recorded.id, request: brief(),
        previousRunId: previous, requester: { botId: "lead", threadId: "lead-thread" } });
      spine.delegations.starting(threadId);
      if (end === "too_big") {
        spine.delegations.submit(threadId, "worker", { status: "too_big", summary: "Too much.", artifacts: [], openQuestions: [], proposedSplit: [{ title: "A", goal: "Do A." }] });
        settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
      } else if (end === "cancelled") spine.runs.transition(run.id, "cancelled", { reason: "the owner stopped it" });
      else spine.runs.transition(run.id, "failed", end === "tests" ? { failureClass: "checks_failed", result: { status: "done", summary: "", checkState: FAILED_TESTS } } : { failureClass: "quota" });
      return run.id;
    };
    const first = (spine: RoutingSpine) => {
      const run = delegated(spine, "acct-c", "thread-first", brief({ difficulty: "easy" }));
      spine.runs.transition(run.id, "failed", { failureClass: "checks_failed", result: { status: "done", summary: "", checkState: FAILED_TESTS } });
      return run.id;
    };
    /** Each account's model known to be another one, with one level more. */
    const spineOfFour = () => {
      const spine = spineWithPool();
      saveLevels(spine.pool, engines, { extra_hard: [["acct-p", "model-x"]], hard: [["acct-b", "model-x"]], normal: [["acct-a", "model-x"]], easy: [["acct-c", "model-x"]] });
      return spine;
    };

    it.each(["too_big", "cancelled", "quota"] as const)("a redo that ends %s keeps the level the failure led to, and does not climb again", (end) => {
      const spine = spineOfFour();
      const start = first(spine);
      const second = redone(spine, start, "thread-2", end);
      expect(spine.runs.get(second)?.requested.instanceId).toBe("acct-a");
      // Whichever of the two runs the lead names.
      for (const previous of [start, second]) {
        expect(redo(spine, previous).decision).toMatchObject({ level: "normal", chosen: { instanceId: "acct-a" } });
      }
      const third = redone(spine, second, "thread-3", end);
      expect(redo(spine, third).decision).toMatchObject({ level: "normal", chosen: { instanceId: "acct-a" } });
    });

    it("a second failure moves it once more, from the run that failed", () => {
      const spine = spineOfFour();
      const second = redone(spine, first(spine), "thread-2", "tests");
      expect(redo(spine, second).decision).toMatchObject({ level: "hard", chosen: { instanceId: "acct-b" }, concerns: ["moved-up"], constraints: { evidence: { runId: second, level: "normal" }, failed: [{ key: keyOf("acct-c") }, { key: keyOf("acct-a") }] } });
    });

    it("the owner's word on the work stands over what the lead says and over the failures before it", () => {
      const spine = spineOfFour();
      const second = redone(spine, first(spine), "thread-2", "tests");
      expect(setOwnerLevel(spine, second, "extra_hard")).toMatchObject({ ok: true });
      const found = checkRedo(second, spine.runs, (ended) => workSoFar(spine, ended));
      if (!found.ok) throw new Error(found.error);
      expect(found.value.soFar).toMatchObject({ ownerLevel: "extra_hard" });
      expect(found.value.soFar).not.toHaveProperty("evidence");
      const routed = routeSelection(brief({ previousRun: second, difficulty: "easy", difficultyReason: "a rename" }), world(spine), roles(spine), lead, facts, found.value);
      expect(routed).toMatchObject({ ok: true, value: { selection: { instanceId: "acct-p" }, decision: { level: "extra_hard", profile: { level: "extra_hard", levelBy: "owner" }, why: "The owner said the work is extra hard." } } });
      // Taken back, the failures count again.
      setOwnerLevel(spine, second, null);
      expect(redo(spine, second).decision).toMatchObject({ level: "hard", concerns: ["moved-up"] });
    });

    it("a redo that leaves out the difficulty keeps what was said of the work, whatever its role's level is", () => {
      const spine = spineOfFour();
      const as = (level: "easy" | null) => roles(spine).map((role) => (role.roleId === "builder" ? { ...role, level } : role));
      const handOut = (over: Partial<DelegateRequest>, previous: string | null, level: "easy" | null) => {
        const found = previous ? checkRedo(previous, spine.runs, (ended) => workSoFar(spine, ended)) : null;
        if (found && !found.ok) throw new Error(found.error);
        const routed = routeSelection({ ...brief({ ...over, ...(previous ? { previousRun: previous } : {}) }), judged: true }, world(spine), as(level), lead, facts, found?.value);
        if (!routed.ok) throw new Error(routed.error);
        const run = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId: `thread-${spine.runs.list({}).length}`, requested: routed.value.selection, selectionSource: "router_top",
          routeDecisionId: spine.routeDecisions.record(routed.value.decision!).id, request: brief(), requester: { botId: "lead", threadId: "lead-thread" }, ...(previous ? { previousRunId: previous } : {}) });
        spine.runs.transition(run.id, "cancelled", { reason: "the owner stopped it" });
        return { id: run.id, decision: routed.value.decision! };
      };
      const hard = handOut({ difficulty: "hard", difficultyReason: "two parts depend on each other" }, null, "easy");
      const again = handOut({}, hard.id, "easy");
      expect(again.decision).toMatchObject({ level: "hard", profile: { level: "hard", levelReason: "two parts depend on each other" }, chosen: { instanceId: "acct-b" } });
      // Of the newest word, also through a redo that said none.
      const eased = handOut({ difficulty: "easy" }, again.id, null);
      expect(handOut({}, eased.id, null).decision).toMatchObject({ level: "easy", profile: { level: "easy" } });
      // Nothing was ever said: the role's level, as before.
      expect(handOut({}, handOut({}, null, "easy").id, "easy").decision).toMatchObject({ level: "easy", chosen: { instanceId: "acct-c" } });
    });

    it("a follow-up the lead rates on its own starts at its own level, not where a failed check took the work before it", () => {
      const spine = spineOfFour();
      let handed = 0;
      /** The lead hands work out at this level, it runs, and ends this way. */
      const handOut = (difficulty: DelegateRequest["difficulty"], previous: string | null, end: "failed" | "done") => {
        const found = previous ? checkRedo(previous, spine.runs, (ended) => workSoFar(spine, ended)) : null;
        if (found && !found.ok) throw new Error(found.error);
        const routed = routeSelection({ ...brief({ ...(difficulty ? { difficulty, difficultyReason: "as it is" } : {}), ...(previous ? { previousRun: previous } : {}) }), judged: true }, world(spine), roles(spine), lead, facts, found?.value);
        if (!routed.ok) throw new Error(routed.error);
        const run = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId: `rated-${++handed}`, requested: routed.value.selection, selectionSource: "router_top",
          routeDecisionId: spine.routeDecisions.record(routed.value.decision!).id, request: brief(), requester: { botId: "lead", threadId: "lead-thread" }, ...(previous ? { previousRunId: previous } : {}) });
        spine.runs.transition(run.id, "running");
        if (end === "done") spine.runs.transition(run.id, "succeeded", { result: { status: "done", summary: "" } });
        else spine.runs.transition(run.id, "failed", { failureClass: "checks_failed", result: { status: "done", summary: "", checkState: FAILED_TESTS } });
        return { id: run.id, decision: routed.value.decision! };
      };
      const first = handOut("normal", null, "failed");
      const fixed = handOut("normal", first.id, "failed");
      expect(fixed.decision).toMatchObject({ level: "normal", chosen: { instanceId: "acct-a" }, concerns: [], constraints: { fix: { runId: first.id } } });
      const again = handOut("normal", fixed.id, "done");
      expect(again.decision).toMatchObject({ level: "hard", concerns: ["moved-up"], constraints: { evidence: { runId: fixed.id } } });
      // The work stands: what follows is a change to it, as hard as the lead says.
      const wording = handOut("easy", again.id, "failed");
      expect(wording.decision).toMatchObject({ level: "easy", chosen: { instanceId: "acct-c" }, concerns: [], constraints: { anew: true } });
      for (const old of ["evidence", "failed", "reached"]) expect(wording.decision.constraints).not.toHaveProperty(old);
      // It counts its own failures from there.
      const mended = handOut("easy", wording.id, "failed");
      expect(mended.decision).toMatchObject({ level: "easy", concerns: [], constraints: { fix: { runId: wording.id } } });
      const redone = handOut("easy", mended.id, "failed");
      expect(redone.decision).toMatchObject({ level: "normal", concerns: ["moved-up"], constraints: { evidence: { runId: mended.id }, failed: [{ key: keyOf("acct-c") }, { key: keyOf("acct-c") }] } });
      // A smaller piece of work that failed starts at its own level too.
      expect(handOut("very_easy", redone.id, "done").decision).toMatchObject({ constraints: { anew: true }, concerns: ["fallback"] });
      // As hard as before after a failure, or without a word: the model that did it fixes it, and a second failure moves up. Said to be harder, it goes there.
      for (const said of ["normal", "hard", undefined] as const) {
        const other = handOut("normal", null, "failed");
        const mend = handOut(said, other.id, "failed");
        expect(mend.decision).toMatchObject({ level: said ?? "normal", constraints: { fix: { runId: other.id } } });
        expect(handOut(said, mend.id, "done").decision).toMatchObject({ level: said === "hard" ? "extra_hard" : "hard", constraints: { evidence: { runId: mend.id } } });
      }
      // A fix that stands is over: what follows without a word stays there, and is no fix of the old failure.
      const passed = handOut("normal", handOut("normal", null, "failed").id, "done");
      const next = handOut(undefined, passed.id, "done").decision;
      expect(next).toMatchObject({ level: "normal", concerns: [] });
      for (const old of ["fix", "evidence", "failed"]) expect(next.constraints).not.toHaveProperty(old);
      // Nor does the old failure count when what follows fails for the first time.
      const follow = handOut(undefined, handOut("normal", handOut("normal", null, "failed").id, "done").id, "failed");
      expect(handOut(undefined, follow.id, "done").decision).toMatchObject({ level: "normal", constraints: { fix: { runId: follow.id } } });
    });

    it("what the lead reads of a failure and of a refused recovery names no model and no account; a screen is told which model each id is", () => {
      const spine = spineOfFour();
      const run = delegated(spine, "acct-a", "thread-1");
      spine.delegations.starting("thread-1");
      spine.delegations.noteError("thread-1", { message: "Model not found: model-x on acct-a.", setup: false });
      expect(settleDelegatedRun("thread-1", failed)?.recovery).toEqual({ kind: "reroute", runId: run.id });
      const none = { ...world(spine), pool: { ...world(spine).pool, entries: world(spine).pool.entries.map((entry) => ({ ...entry, usable: false, whyNot: "needs-yes" as const })) } };
      const planned = spine.delegations.planReroute(run.id, none, roles(spine));
      if (planned.ok) throw new Error("a model was found");
      expect(planned.report).toContain("The owner can say yes to an account");
      expect(planned.report).toMatch(/id [0-9a-z]{5} \(needs-yes\)/);
      for (const name of ["model-x", "acct-", "vendor"]) expect(planned.report).not.toContain(name);
      expect(spine.runs.transitions(run.id).at(-1)?.reason).toContain("model-x");
    });

    it("a run the owner gave another level before it started does not start: another one takes the work, and starts", () => {
      const spine = spineOfFour();
      const decided = decide(world(spine), { role: builder(spine), requestedBy: { kind: "lead", botId: "lead" } });
      if (!decided.ok) throw new Error(decided.error);
      const waiting = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId: "thread-1", requested: { instanceId: "acct-a", model: "model-x" }, selectionSource: "router_top",
        routeDecisionId: spine.routeDecisions.record(decided.decision).id, request: brief(), requester: { botId: "lead", threadId: "lead-thread" } });
      expect(setOwnerLevel(spine, waiting.id, "hard")).toMatchObject({ ok: true });
      spine.delegations.starting("thread-1");
      expect(() => needOwnerLevelForRun("thread-1")).toThrow(expect.objectContaining({ code: "owner-level", reason: "the owner said that this work is hard, so its model is chosen again" }));
      expect(settleDelegatedRun("thread-1", failed)?.recovery).toEqual({ kind: "reroute", runId: waiting.id });
      const planned = spine.delegations.planReroute(waiting.id, world(spine), roles(spine));
      if (!planned.ok) throw new Error(planned.report);
      expect(planned.plan).toMatchObject({ selection: { instanceId: "acct-b" }, decision: { level: "hard", profile: { levelBy: "owner" }, reason: `the owner gave the work of run ${waiting.id} another level before it started` } });
      const next = spine.delegations.commitReroute(planned.plan, "thread-2", true, () => "").run;
      spine.delegations.starting("thread-2");
      expect(() => needOwnerLevelForRun("thread-2")).not.toThrow();
      expect(next.requested.instanceId).toBe("acct-b");
    });

    it("tests that failed on the way of a run that something stopped are no failed check", () => {
      const spine = spineOfFour();
      const run = delegated(spine, "acct-a", "thread-1");
      spine.hdb.db.prepare("INSERT INTO check_rounds (id, run_id, workspace_id, sha, state_json, created_at) VALUES ('r1', ?, 'ws', ?, ?, 1)").run(run.id, "b".repeat(40), JSON.stringify(FAILED_TESTS));
      spine.runs.transition(run.id, "failed", { failureClass: "quota" });
      expect(workSoFar(spine, spine.runs.get(run.id)!)).toEqual({});
    });
  });

  it("no candidate left, and no reset soon enough to wait for (hold.test.ts): the run fails with no-candidate and the exclusion list, back to the lead", () => {
    const spine = spineWithPool();
    for (const instanceId of ["acct-b", "acct-c", "acct-p"]) spine.quota.recordLimitError(instanceId, { message: "usage limit reached", resetsAt: Date.now() + 7 * 3_600_000 });
    const run = delegated(spine, "acct-a", "thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 7 * 3_600_000 });
    expect(settleDelegatedRun("thread-1", failed)?.recovery?.kind).toBe("reroute");
    const planned = spine.delegations.planReroute(run.id, world(spine), roles(spine));
    expect(planned.ok).toBe(false);
    const report = (planned as { report: string }).report;
    expect(report).toContain("Delegated run failed (no-candidate)");
    // By id, in the run's own reason too: a screen names them.
    for (const instanceId of ["acct-b", "acct-c"]) {
      expect(report).toContain(`${leadLabel(keyOf(instanceId))} (quota-limited)`);
      expect(spine.runs.transitions(run.id).at(-1)?.reason).toContain(`${leadLabel(keyOf(instanceId))} (quota-limited)`);
    }
    expect(report).toContain("The first limit ends at ");
    expect(modelMentions(report, [spine.runs.get(run.id)!], () => spine.pool.list([]).entries).map(({ instanceId, model }) => `${instanceId}/${model}`).sort()).toEqual(["acct-a/model-x", "acct-b/model-x", "acct-c/model-x", "acct-p/model-x"]);
    expect(report).toContain("The owner can wait for the limit to reset, or add another account");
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
