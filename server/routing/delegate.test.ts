// P1-08: the routing half of `delegate`, without the harness. The end to end
// claims are in delegate.e2e.test.ts; these pin the rules each one rests on.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { PoolEntry, PoolResponse } from "../../shared/routing.ts";
import {
  briefText, checkSelection, checkTarget, createDelegations, leadReport, parseDelegateRequest, parseSubmittedResult,
  RESULT_SUMMARY_LIMIT, unstructuredResult, type DelegateRequest,
} from "./delegate.ts";
import { createRunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function stores(signedOut: string[] = []) {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-delegate-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const runs = createRunStore(hdb);
  return { runs, delegations: createDelegations(runs, (instanceId) => signedOut.includes(instanceId)) };
}

const entry = (instanceId: string, model: string, overrides: Partial<PoolEntry> = {}): PoolEntry => ({
  instanceId, model, variant: "", vendor: null, tier: "standard", tierSource: "suggested", tierBasis: "no_price", check: true,
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, ...overrides,
});
const pool = (entries: PoolEntry[]): PoolResponse => ({ version: 1, tiers: ["economy", "standard", "premium"], entries });
const facts = () => ({ effortLevels: ["low", "high"], variants: ["fast"] });
const request = (overrides: Partial<DelegateRequest> = {}): DelegateRequest => ({
  toBotId: "worker", title: "Slice", brief: { goal: "Build it.", doneCheck: "tests pass" },
  selection: { instanceId: "engine-a", model: "model-1" }, ...overrides,
});

describe("delegate input (P1-08)", () => {
  it("needs a title and a brief with a goal and a done check", () => {
    expect(parseDelegateRequest({ title: "", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: false });
    expect(parseDelegateRequest({ title: "T", brief: { goal: "g" } })).toMatchObject({ ok: false, error: expect.stringContaining("done_check") });
    expect(parseDelegateRequest({ title: "T\nT", brief: { goal: "g", doneCheck: "d" } })).toMatchObject({ ok: false });
    expect(parseDelegateRequest({ title: "T", toBotId: "w", brief: { goal: "g", doneCheck: "d", files: ["a.ts"] }, selection: { instanceId: "i", model: "m" }, reason: "why" }))
      .toEqual({ ok: true, value: { title: "T", toBotId: "w", brief: { goal: "g", doneCheck: "d", files: ["a.ts"] }, selection: { instanceId: "i", model: "m" }, reason: "why" } });
  });

  it("names a bot; a role alone waits for role routing", () => {
    expect(checkTarget(request())).toEqual({ ok: true, value: { botId: "worker" } });
    expect(checkTarget(request({ toBotId: undefined, role: "builder" }))).toMatchObject({ ok: false, error: expect.stringContaining("P1-14") });
  });
});

describe("selection against the pool (P1-08)", () => {
  const entries = [
    entry("engine-a", "model-1"), entry("engine-a", "model-gone", { available: false, unavailableReason: "engine engine-a no longer offers model-gone" }),
    entry("engine-a", "model-removed", { status: "removed_by_owner" }),
    ...["m2", "m3", "m4", "m5", "m6", "m7"].map((model) => entry("engine-b", model)),
  ];

  it("freezes an in-pool, available entry with its effort and variant", () => {
    expect(checkSelection(request({ effort: "high", selection: { instanceId: "engine-a", model: "model-1", variant: "fast" } }), pool(entries), facts))
      .toEqual({ ok: true, value: { instanceId: "engine-a", model: "model-1", variant: "fast", effort: "high" } });
  });

  it("refuses outside the pool, removed and unavailable entries, with at most five runnable alternatives, the same engine's first", () => {
    for (const model of ["no-such", "model-removed", "model-gone"]) {
      const checked = checkSelection(request({ selection: { instanceId: "engine-a", model } }), pool(entries), facts);
      expect(checked.ok).toBe(false);
      const lines = (checked as { error: string }).error.split("\n").filter((line) => line.startsWith("- "));
      expect(lines).toHaveLength(5);
      expect(lines[0]).toBe("- engine-a · model-1 (standard)");
      expect(lines.some((line) => line.includes("model-gone") || line.includes("model-removed"))).toBe(false);
    }
  });

  it("requires an explicit selection until the router lands, and refuses an effort or variant the engine lacks", () => {
    expect(checkSelection(request({ selection: undefined, tier: "standard" }), pool(entries), facts)).toMatchObject({ ok: false, error: expect.stringContaining("explicit selection") });
    expect(checkSelection(request({ effort: "max" }), pool(entries), facts)).toMatchObject({ ok: false });
    expect(checkSelection(request({ selection: { instanceId: "engine-a", model: "model-1", variant: "slow" } }), pool(entries), facts)).toMatchObject({ ok: false });
  });
});

describe("results (P1-08)", () => {
  it("cuts a summary to 1,500 characters, submitted or unstructured", () => {
    const long = "x".repeat(RESULT_SUMMARY_LIMIT + 10);
    expect(parseSubmittedResult({ status: "done", summary: long })).toMatchObject({ ok: true, value: { summary: "x".repeat(RESULT_SUMMARY_LIMIT), truncated: true } });
    expect(unstructuredResult(long)).toMatchObject({ status: "unstructured", summary: "x".repeat(RESULT_SUMMARY_LIMIT), truncated: true });
    expect(parseSubmittedResult({ status: "maybe", summary: "s" })).toMatchObject({ ok: false });
  });

  it("tells the worker to submit only when its engine can mount the tool", () => {
    expect(briefText(request(), "RUN", true)).toContain("call submit_result");
    expect(briefText(request(), "RUN", false)).not.toContain("submit_result");
  });
});

describe("a delegated run's lifecycle (P1-08)", () => {
  const requested = { instanceId: "engine-a", model: "model-1" };

  it("queued at delegate, running at dispatch, succeeded with the submitted result and figures", () => {
    const { runs, delegations } = stores();
    const run = delegations.open({ botId: "worker", threadId: "t1", requested, reason: "small slice" });
    expect(run).toMatchObject({ status: "queued", kind: "delegation", selectionSource: "lead", threadId: "t1", sessionKey: "t1" });
    expect(runs.transitions(run.id)[0]).toMatchObject({ toStatus: "queued", reason: "small slice" });
    expect(delegations.submit("t1", "worker", unstructuredResult("early"))).toMatchObject({ ok: false });
    expect(delegations.starting("t1")).toMatchObject({ status: "running" });
    delegations.noteTokens("t1", "worker", 100, 20);
    expect(delegations.submit("t1", "worker", { status: "done", summary: "built", artifacts: ["a.ts"], openQuestions: [], proposedSplit: [] })).toMatchObject({ ok: true });
    const settled = delegations.settle("t1", { ok: true, reply: "raw reply", failure: "" });
    expect(settled?.reply).toContain(`[run id: ${run.id}]`);
    expect(settled?.reply).toContain("requested: engine-a · model-1 · actual: unknown");
    expect(settled?.reply).toContain("tokens: 100 in, 20 out");
    expect(runs.get(run.id)).toMatchObject({ status: "succeeded", result: { status: "done", summary: "built" } });
    // Settled once; a thread with no delegated run is not this module's.
    expect(delegations.settle("t1", { ok: true, reply: "again", failure: "" })).toBeNull();
    expect(delegations.settle("other", { ok: true, reply: "x", failure: "" })).toBeNull();
    expect(delegations.owning("t1")?.id).toBe(run.id);
  });

  it("fails with class auth when its engine is signed out, whatever the words", () => {
    const { runs, delegations } = stores(["engine-a"]);
    const run = delegations.open({ botId: "worker", threadId: "t1", requested });
    delegations.starting("t1");
    const settled = delegations.settle("t1", { ok: false, reply: "", failure: "Delegated turn did not finish" });
    expect(settled).toMatchObject({ ok: false });
    expect(settled?.failure.split("\n")[0]).toContain("failed (auth)");
    expect(runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "auth" });
  });

  it("a worker that reports failed fails its run; a handoff that never ran cancels it", () => {
    const { runs, delegations } = stores();
    const failing = delegations.open({ botId: "worker", threadId: "t1", requested });
    delegations.starting("t1");
    delegations.submit("t1", "worker", { status: "failed", summary: "could not", artifacts: [], openQuestions: [], proposedSplit: [] });
    delegations.settle("t1", { ok: true, reply: "", failure: "" });
    expect(runs.get(failing.id)).toMatchObject({ status: "failed", failureClass: "worker_reported" });

    const dropped = delegations.open({ botId: "worker", threadId: "t2", requested });
    delegations.bindHandoff(dropped.id, "handoff-1");
    expect(delegations.handoffEnded("handoff-1", "dropped", "the delegating turn did not finish")).toMatchObject({ status: "cancelled" });
    expect(delegations.handoffEnded("handoff-1", "dropped", undefined)).toBeNull();
  });

  it("writes a short lead report", () => {
    const { delegations } = stores();
    const run = delegations.open({ botId: "worker", threadId: "t1", requested });
    const report = leadReport(run, { result: unstructuredResult("y".repeat(5000)) }, { tokens: null, durationMs: null });
    expect(report.length).toBeLessThan(2000);
    expect(report).toContain("status: unstructured");
  });
});
