// Assurance routing, slice 3b: review groups for split work (C3, plan
// section 5.4 "Split work"; 0083). A grouped slice's review is deferred to
// its group; integrate merges it without waiting; request_review starts one
// chain of the integration workspace's head, per component, whose rework
// runs in that workspace and whose end writes every grouped run's state and
// wakes the lead once; a high-risk slice is still reviewed at its own end;
// the lead is told when its group awaits request_review. Spine tests over a
// real hattera.db and fixture repositories (real git worktrees); no engine,
// server or keychain. Neutral names only (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { runItems } from "../needs-you/runs.ts";
import { testClock } from "../testing/test-clock.ts";
import { spineProject } from "../testing/spine-project.ts";
import { integrate } from "../workspaces/integrate.ts";
import { parseDelegateRequest, type DelegatedResult, type DelegateRequest } from "./delegate.ts";
import { computeAssurance, readAssuranceRecords } from "./assurance-report.ts";
import { REVIEW_RECHECK_MS, SAMPLE_OWNER_WAIT_MS, type ChainEndWake } from "./review-chain.ts";
import { parseRequestReview, requestReview, requestReviewText } from "./review-groups.ts";
import { ensureReview, reconcileReviews, type ReviewStartContext } from "./review-start.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { RunRisk } from "./risk.ts";
import { listRunsText } from "./run-tools.ts";
import type { Run } from "./runs.ts";
import { writeSampleRate } from "./sampling.ts";
import { settleDelegatedRun, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

// The chain's mechanics, with every model known. What an unknown one leads to
// is independent-review.test.ts's.
/** The one identity of a model, known: each id here is a model of its own. */
const known = (id: string): ModelIdentity => ({ known: true, maker: "maker-a", id, name: id, base: id, released: null, source: "engine-listing" });
/** A run's turn starts, and its engine reports the model asked for. */
function starting(spine: RoutingSpine, threadId: string): void {
  spine.delegations.starting(threadId);
  const { id } = spine.hdb.db.prepare("SELECT id FROM runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as { id: string };
  const run = spine.runs.get(id)!;
  if (run.status === "running") spine.runs.recordActual(id, { actualModel: run.requested.model, actualSource: "engine_reported" }, known(run.requested.model));
}

afterEach(() => stopRoutingSpine());

const LEAD = { botId: "lead", threadId: "t-lead" };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };
const highRisk: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };

function entry(instanceId: string, model: string, vendor: string, tier: string): FixtureEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, identity: known(model), status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
  };
}
const capability = (instanceId: string): EngineCapability => ({
  instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
  contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
});
const POOL = [entry("acct-a", "alpha-1", "vendor-a", "standard"), entry("acct-b", "beta-1", "vendor-b", "standard"), entry("acct-a", "alpha-2", "vendor-a", "premium"), entry("acct-b", "beta-2", "vendor-b", "premium")];
const world = (): RouterWorld => ({
  pool: poolOf(POOL), engines: ["acct-a", "acct-b"].map(capability),
  models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }), quota: UNKNOWN_HEADROOM, now: 1,
});
const context: ReviewStartContext = { world, roles: (spine) => spine.roles.list({ chiefBotIds: [] }), refusal: () => () => null, botExists: () => true };

const openSpine = (dataDir = mkdtempSync(join(tmpdir(), "omb-review-group-"))) => startRoutingSpine({ dataDir, appVersion: "9.9.9" });
function bindReviewer(spine: RoutingSpine): void {
  spine.roles.patchRoles([{ roleId: "verifier", bots: ["rev-bot"] }], { botExists: () => true });
}
const outbox = (spine: RoutingSpine) => spine.hdb.db.prepare("SELECT key, kind, payload_json FROM outbox ORDER BY created_at, id").all() as { key: string; kind: string; payload_json: string }[];
const payloadOf = (spine: RoutingSpine, key: string) => {
  const row = outbox(spine).find((found) => found.key === key);
  return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null;
};
const chainEnds = (spine: RoutingSpine) => outbox(spine).filter((row) => row.key.startsWith("chain_end:"));
const result = (overrides: Partial<DelegatedResult> = {}): DelegatedResult => ({ status: "done", summary: "done", artifacts: [], openQuestions: [], proposedSplit: [], ...overrides });

type Project = Awaited<ReturnType<typeof spineProject>>;
let threads = 0;

/** A builder run of the lead's, in group `group`, working in a new slice
 * workspace of `componentId`; started, not ended. */
async function slice(spine: RoutingSpine, project: Project, key: string, options: { group?: string; risk?: RunRisk; componentId?: string; goal?: string; previousRunId?: string } = {}) {
  const { workspace, path } = await project.slice(key, {}, { commit: false, ...(options.componentId ? { componentId: options.componentId } : {}) });
  const threadId = `t-slice-${++threads}`;
  const request: DelegateRequest = { title: `Slice ${key}`, brief: { goal: options.goal ?? `Build part ${key}`, doneCheck: `part ${key} works` } };
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"],
    requester: LEAD, request, workspaceId: workspace.id, ...(options.risk ? { risk: options.risk } : {}), ...(options.previousRunId ? { previousRunId: options.previousRunId } : {}),
    ...(options.group !== undefined ? { reviewGroupId: spine.chains.ensureGroup(LEAD, options.group).id } : {}) });
  await project.begin(run.id);
  starting(spine, threadId);
  return { run, threadId, workspace, path, key };
}
type Slice = Awaited<ReturnType<typeof slice>>;

/** The slice commits its part and ends done, settled as the runtime settles it. */
async function finish(spine: RoutingSpine, project: Project, part: Slice, outcome: "done" | "failed" = "done") {
  const head = project.commit(part.path, { [`${part.key}.txt`]: `${part.key}\n` }, part.key);
  const stamp = await project.stamp(part.run.id);
  spine.delegations.submit(part.threadId, "builder-bot", result({ status: outcome, summary: `part ${part.key} ${outcome}`, workspace: stamp }));
  const settled = settleDelegatedRun(part.threadId, { ok: true, reply: "", failure: "" }, WATCH);
  return { run: spine.runs.get(part.run.id)!, settled, head };
}

/** A queued chain run taken off the line and run in a fresh thread, then
 * settled with `submitted`. */
function runQueued(spine: RoutingSpine, runId: string, botId: string, submitted: DelegatedResult): Run {
  const threadId = `t-chain-${++threads}`;
  spine.runs.atomic(() => {
    spine.delegations.assign(runId, botId, threadId);
    spine.queue.remove("run", runId);
  });
  starting(spine, threadId);
  expect(spine.delegations.submit(threadId, botId, submitted)).toMatchObject({ ok: true });
  settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
  return spine.runs.get(runId)!;
}

/** What a queued run was given to start with. */
function queuedRequest(spine: RoutingSpine, runId: string): DelegateRequest {
  const payload = spine.queue.get("run", runId)?.payload as { request: DelegateRequest } | undefined;
  if (!payload) throw new Error(`run ${runId} waits in no queue`);
  return payload.request;
}

const deps = (spine: RoutingSpine) => ({ runs: spine.runs, chains: spine.chains, workspaces: spine.workspaces, gitKind: spine.gitKind, projects: spine.projects });
const merge = (spine: RoutingSpine, project: Project, runs: readonly Run[]) => integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind,
  projects: spine.projects, checks: project.checks, reviewRefusal: (run) => spine.chains.integrateRefusal(run) }, { runs: runs.map((run) => run.id) }, spine.runs.askedBy(LEAD.botId, {}));
const BLOCKING = { severity: "blocking" as const, text: "the two parts disagree on the record format", evidence: "a.txt:1 against b.txt:1" };

describe("a grouped slice's review is deferred to its group (C3)", () => {
  it("takes review_group at delegate, a short label of the lead's own", () => {
    const base = { title: "T", brief: { goal: "g", doneCheck: "d" } };
    expect(parseDelegateRequest({ ...base, reviewGroup: "checkout-v2" })).toMatchObject({ ok: true, value: { reviewGroup: "checkout-v2" } });
    for (const bad of ["", "has space", "-lead", "x".repeat(41), 3]) expect(parseDelegateRequest({ ...base, reviewGroup: bad }), String(bad)).toMatchObject({ ok: false });
  });

  it("does not start the slice's own chain at its done: it records the deferral, the run reads grouped, and its card says so", async () => {
    const spine = openSpine();
    const project = await spineProject(spine);
    const { run, settled } = await finish(spine, project, await slice(spine, project, "a", { group: "feature" }));
    expect(run).toMatchObject({ status: "succeeded", reviewState: "grouped", reviewGroupId: spine.chains.groupByLabel(LEAD, "feature")!.id });
    expect(spine.chains.get(run.id)).toBeNull();
    expect(outbox(spine).some((row) => row.kind === "start_review")).toBe(false);
    expect(payloadOf(spine, `wake:${run.id}`)).not.toHaveProperty("chain");
    expect(settled?.reply).toContain('review: deferred to review group "feature"');
    expect(listRunsText([run], { page: 1, detailed: false })).toContain("unreviewed: deferred to its review group (awaits request_review)");
    // Needs you shows the work unreviewed until a review covers it.
    const places = { place: () => undefined, botExists: () => true, mode: () => "both" as const };
    expect(runItems(places, spine.runs.endedRoots(["succeeded"], 0))).toEqual([expect.objectContaining({ blocking: false, run: { runId: run.id, review: "grouped" } })]);
    // The group is the lead's, per conversation: another thread's label is another group.
    expect(spine.chains.groupByLabel({ botId: "lead", threadId: "t-other" }, "feature")).toBeNull();
    // A redo of a grouped slice stays in its group.
    expect(spine.runs.retryWith(run.id, { requested: { instanceId: "acct-a", model: "alpha-1" }, selectionSource: "lead" }).reviewGroupId).toBe(run.reviewGroupId);
  });

  it("lets integrate merge grouped slices without waiting", async () => {
    const spine = openSpine();
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a, b]);
    expect(merged.entries.map((found) => found.outcome)).toEqual(["merged", "merged"]);
  });

  it("still reviews a high-risk slice at its own end, and integrate waits for that review", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const { run } = await finish(spine, project, await slice(spine, project, "h", { group: "feature", risk: highRisk }));
    expect(run.reviewState).toBe("pending");
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", risk: "high", groupId: null });
    expect((await merge(spine, project, [run])).entries[0]).toMatchObject({ outcome: "refused", reason: expect.stringContaining("required review is pending") });
    const started = await ensureReview(spine, context, run.id);
    expect(started).toEqual({ kind: "queued", runId: expect.any(String) });
    runQueued(spine, (started as { runId: string }).runId, "rev-bot", result({ summary: "fine", review: { verdict: "approve", findings: [] } }));
    expect(spine.runs.get(run.id)!.reviewState).toBe("passed");
    expect((await merge(spine, project, [spine.runs.get(run.id)!])).entries[0]).toMatchObject({ outcome: "merged" });
  });
});

describe("the guard: the group awaits request_review", () => {
  it("tells the lead, at the group's last slice's end and not before, and does not hold that wake; a failed last slice says it too", async () => {
    const spine = openSpine();
    const project = await spineProject(spine);
    const a = await slice(spine, project, "a", { group: "feature" });
    const b = await slice(spine, project, "b", { group: "feature" });
    const first = await finish(spine, project, a);
    expect(first.settled?.reply).not.toContain("await the group's review");
    expect(payloadOf(spine, `wake:${a.run.id}`)).not.toHaveProperty("groupAwaits");
    const last = await finish(spine, project, b);
    expect(last.settled?.reply).toContain(`review group "feature": every slice has ended, and 2 await the group's review (run ${a.run.id}, ${b.run.id})`);
    expect(last.settled?.reply).toContain("call request_review with group \"feature\"");
    expect(payloadOf(spine, `wake:${b.run.id}`)).toMatchObject({ groupAwaits: true });
    // Another group whose last slice reported failed: the line rides on its report.
    const c = await slice(spine, project, "c", { group: "other" });
    const d = await slice(spine, project, "d", { group: "other" });
    await finish(spine, project, c);
    const failed = await finish(spine, project, d, "failed");
    expect(failed.run.status).toBe("failed");
    expect(payloadOf(spine, `wake:${d.run.id}`)).toMatchObject({ groupAwaits: true, reply: expect.stringContaining('review group "other": every slice has ended, and 1 await') });
  });
});

describe("request_review: one chain of the integration head", () => {
  async function twoMerged(spine: RoutingSpine) {
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a, b]);
    return { project, a, b, merged };
  }

  it("reads the group, and the integration workspace or the project and component", () => {
    expect(parseRequestReview({ group: "feature", workspaceId: "w1" })).toEqual({ ok: true, value: { group: "feature", workspaceId: "w1" } });
    expect(parseRequestReview({ group: "feature", project: "fixture", component: "app" })).toEqual({ ok: true, value: { group: "feature", project: "fixture", component: "app" } });
    expect(parseRequestReview({ group: "feature" })).toMatchObject({ ok: false });
    expect(parseRequestReview({ group: "feature", workspaceId: "w1", project: "p" })).toMatchObject({ ok: false });
    expect(parseRequestReview({ group: "bad label", workspaceId: "w1" })).toMatchObject({ ok: false });
    expect(parseRequestReview({ group: "feature", workspaceId: "w1", sha: "x" })).toMatchObject({ ok: false });
  });

  it("starts one chain of the integration head covering the group's slices, reviews it with the group's bundle, and reworks it in the integration workspace", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const { a, b, merged } = await twoMerged(spine);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    expect(asked).toMatchObject({ ok: true, created: true });
    if (!asked.ok) return;
    const chain = asked.chain;
    expect(chain).toMatchObject({ state: "pending", round: 1, workspaceId: merged.workspaceId, headSha: merged.head, risk: "normal", rounds: DOING_ASSURANCE.normal.rounds, anchorRunId: b.id, workRunId: b.id });
    expect(spine.chains.covered(chain.id).sort()).toEqual([a.id, b.id].sort());
    for (const id of [a.id, b.id]) expect(spine.runs.get(id)!.reviewState).toBe("pending");
    expect(payloadOf(spine, `start_review:${chain.id}:1`)).toEqual({ chainId: chain.id, reviewedRunId: b.id, round: 1 });
    expect(requestReviewText(asked)).toContain(`covering run ${a.id}, ${b.id}`);
    // integrate does not wait on a group's chain.
    expect(spine.chains.integrateRefusal(spine.runs.get(a.id)!)).toBeNull();
    // The review: a reader run under the anchor, on a review checkout of the integration head, briefed with both slices.
    const started = await ensureReview(spine, context, chain.id);
    expect(started).toEqual({ kind: "queued", runId: expect.any(String) });
    const review = spine.runs.get((started as { runId: string }).runId)!;
    expect(review).toMatchObject({ roleId: "verifier", parentRunId: b.id, rootRunId: b.rootRunId });
    expect(spine.workspaces.get(review.workspaceId!)).toMatchObject({ purpose: "review", baseSha: merged.head });
    const bundle = queuedRequest(spine, review.id).chain!.text;
    for (const part of ['the integration of review group "feature"', `Slice run ${a.id}:`, `Slice run ${b.id}:`, "Build part a", "part b works", "the integration's head"]) expect(bundle).toContain(part);
    // Blocking findings: the rework is a redo of the anchor, in the integration workspace, on its role and selection.
    runQueued(spine, review.id, "rev-bot", result({ summary: "a conflict", review: { verdict: "changes", findings: [BLOCKING] } }));
    const step = spine.chains.steps(chain.id).find((found) => found.step === "rework")!;
    const rework = spine.runs.get(step.runId)!;
    expect(rework).toMatchObject({ status: "queued", workspaceId: merged.workspaceId, roleId: "builder", requested: b.requested, previousRunId: b.id, rootRunId: b.rootRunId,
      reviewGroupId: null, brief: { title: "Review group feature" } });
    expect(spine.queue.get("run", rework.id)?.target).toEqual({ kind: "role", id: "builder" });
    const reworkRequest = queuedRequest(spine, rework.id);
    expect(reworkRequest.workspace).toEqual({ workspaceId: merged.workspaceId });
    expect(reworkRequest.chain!.text).toContain(`in the integration of a review group at ${merged.head.slice(0, 12)}, in this workspace (${merged.workspaceId})`);
    // A rework step is no slice of the group.
    expect(spine.chains.groupMembers(a.reviewGroupId!).map((found) => found.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("checks a finding's brief quote against every member slice's brief (A1): a line of the first slice's brief reworks the group's approve", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature", goal: "Write every record in the shared record format" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature", goal: "Read the records the other part writes" }))).run;
    const merged = await merge(spine, project, [a, b]);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    const first = await ensureReview(spine, context, asked.chain.id);
    // The anchor is b; the quote is a line of a's brief.
    const breaking = { severity: "minor" as const, text: "part a writes its own format", evidence: "a.txt:1", breaks: "every record in the shared record format" };
    const unverified = { severity: "minor" as const, text: "a guess", evidence: "b.txt:1", breaks: "the integrated work of review group" };
    runQueued(spine, (first as { runId: string }).runId, "rev-bot", result({ summary: "fine", review: { verdict: "approve", findings: [breaking, unverified] } }));
    expect(spine.chains.findings(asked.chain.id).map((found) => [found.severity, found.reviewerSeverity, found.breaksVerified])).toEqual([["blocking", "minor", true], ["minor", "minor", false]]);
    expect(spine.chains.get(asked.chain.id)).toMatchObject({ state: "pending", round: 1 });
    expect(spine.chains.steps(asked.chain.id).filter((found) => found.step === "rework")).toHaveLength(1);
  });

  it.each(["normal", "high"] as const)("holds the slices of a %s-risk group whose finding breaks a member brief: the lead decides, or the owner at high risk", async (risk) => {
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature", goal: "Write every record in the shared record format" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a, b]);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0, risk = ? WHERE id = ?").run(risk, asked.chain.id);
    const first = await ensureReview(spine, context, asked.chain.id);
    const breaks = "every record in the shared record format";
    runQueued(spine, (first as { runId: string }).runId, "rev-bot", result({ summary: "no", review: { verdict: "approve", findings: [{ severity: "minor", text: "part a writes its own format", evidence: "a.txt:1", breaks }] } }));
    const blockedA = spine.runs.get(a.id)!;
    expect(blockedA.reviewState).toBe("blocked");
    if (risk === "normal") {
      expect(spine.chains.integrateRefusal(blockedA)).toContain("you decide: redo it with previous_run");
      expect(spine.chains.ownerAcceptState(blockedA)).toMatchObject({ due: false, breaks: [] });
      expect((JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report.split("\n")[0]).toContain("or accept the slices with accept_review and a reason; until then integrate refuses them");
      expect(spine.chains.acceptReview(a.id, "the format is agreed for later", "lead")).toEqual({ ok: true });
      expect(spine.chains.integrateRefusal(spine.runs.get(a.id)!)).toBeNull();
      return;
    }
    // Integrate holds the slices by lineage until the owner accepts or a review answers it.
    expect(spine.chains.integrateRefusal(blockedA)).toContain("only the owner can accept it, in Needs you");
    expect(spine.chains.ownerAcceptDue(blockedA)).toBe(true);
    expect(spine.chains.ownerAcceptBreaks(blockedA)).toEqual([breaks]);
    const wake = JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake;
    expect(wake.report.split("\n")[0]).toContain("at high risk only the owner can accept it, in Needs you");
  });

  it("reviews a grouped redo of a slice whose group review found a break; its fix closes the break for that redo only, and the group's integration keeps it", async () => {
    // At high risk, where the owner is asked, so what they are shown is checked too.
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature", goal: "Write every record in the shared record format" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a, b]);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0, risk = 'high' WHERE id = ?").run(asked.chain.id);
    const breaks = "every record in the shared record format";
    const first = await ensureReview(spine, context, asked.chain.id);
    runQueued(spine, (first as { runId: string }).runId, "rev-bot", result({ summary: "no", review: { verdict: "changes", findings: [{ severity: "blocking", text: "part a writes its own format", evidence: "a.txt:1", breaks }] } }));
    const x = spine.chains.findings(asked.chain.id)[0]!;
    // The lead redoes slice a in the group. Its review would wait for the
    // group, but the open break makes its own review due now.
    const redo = (await finish(spine, project, await slice(spine, project, "a2", { group: "feature", goal: "Write every record in the shared record format", previousRunId: a.id }))).run;
    expect(redo.reviewState).toBe("pending");
    expect(spine.chains.get(redo.id)).toMatchObject({ state: "pending", groupId: null });
    expect(spine.chains.integrateRefusal(redo)).toContain("its review is under way and must answer them");
    expect(spine.chains.ownerAcceptState(redo)).toMatchObject({ due: true, breaks: [breaks], awaits: "review" });
    // A slice of the group that redoes nothing and was not covered is not held.
    const c = (await finish(spine, project, await slice(spine, project, "c", { group: "feature" }))).run;
    expect(spine.chains.integrateRefusal(c)).toBeNull();
    // The redo's review answers it fixed: closed for the redo only.
    const own = await ensureReview(spine, context, redo.id);
    runQueued(spine, (own as { runId: string }).runId, "rev-bot", result({ summary: "fixed", review: { verdict: "approve", findings: [], breaksFixed: [{ findingId: x.id, evidence: "a2.txt:1 writes the shared format" }] } }));
    expect(spine.chains.get(redo.id)!.state).toBe("passed");
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toBeNull();
    // The group's integration does not hold the redo's fix: it keeps the break.
    expect(spine.chains.integrateRefusal(spine.runs.get(b.id)!)).toContain(x.id);
    expect(spine.chains.ownerAcceptState(spine.runs.get(a.id)!)).toMatchObject({ due: true, breaks: [breaks] });
  });

  it("carries a group's open break to the review of its later head, and the slices of a high-risk group wait on the owner until that review answers it", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature", goal: "Write every record in the shared record format" }))).run;
    const b = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a, b]);
    const first = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!first.ok) throw new Error(first.error);
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0, risk = 'high' WHERE id = ?").run(first.chain.id);
    const breaks = "every record in the shared record format";
    const review1 = await ensureReview(spine, context, first.chain.id);
    runQueued(spine, (review1 as { runId: string }).runId, "rev-bot", result({ summary: "no", review: { verdict: "changes", findings: [{ severity: "blocking", text: "part a writes its own format", evidence: "a.txt:1", breaks }] } }));
    const x = spine.chains.findings(first.chain.id)[0]!;
    expect(spine.runs.get(a.id)!.reviewState).toBe("blocked");
    // The owner's fix lands on the integration branch: a later head, a new chain.
    spine.leases.ownerTake(merged.workspaceId);
    await spine.gitKind.noteWriter(merged.workspaceId);
    project.commit(spine.gitKind.pathOf(merged.workspaceId), { "a.txt": "a, in the shared format\n" }, "fix the format");
    spine.leases.ownerRelease(merged.workspaceId);
    const second = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!second.ok) throw new Error(second.error);
    expect(spine.chains.carried(second.chain.id).map((found) => found.id)).toEqual([x.id]);
    // Pending again, the slices still wait on the owner for the break.
    const pendingA = spine.runs.get(a.id)!;
    expect(pendingA.reviewState).toBe("pending");
    expect(spine.chains.ownerAcceptDue(pendingA)).toBe(true);
    expect(spine.chains.ownerAcceptBreaks(pendingA)).toEqual([breaks]);
    expect(spine.chains.ownerAcceptAwaits(pendingA)).toBe("new_head");
    // The new head's review sees it with its quote, and drops it: fixed.
    const review2 = await ensureReview(spine, context, second.chain.id);
    const bundle = queuedRequest(spine, (review2 as { runId: string }).runId).chain!.text;
    expect(bundle).toContain("Known breaks of the brief");
    expect(bundle).toContain(`[${x.id}]`);
    expect(bundle).toContain(`"${breaks}"`);
    runQueued(spine, (review2 as { runId: string }).runId, "rev-bot", result({ summary: "fixed", review: { verdict: "approve", findings: [], breaksFixed: [{ findingId: x.id, evidence: "a.txt:1 now writes the shared format" }] } }));
    // The answer is its own row, about the new head's work (its anchor).
    expect(spine.chains.answersFor([x.id])).toEqual([expect.objectContaining({ kind: "fixed", runId: second.chain.workRunId, evidence: "a.txt:1 now writes the shared format" })]);
    expect(spine.chains.get(second.chain.id)!.state).toBe("passed");
    expect(spine.chains.ownerAcceptDue(spine.runs.get(a.id)!)).toBe(false);
  });

  it("sets every grouped run's state to the chain's outcome at its end, and wakes the lead once", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const { a, b, merged } = await twoMerged(spine);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    const first = await ensureReview(spine, context, asked.chain.id);
    runQueued(spine, (first as { runId: string }).runId, "rev-bot", result({ summary: "a conflict", review: { verdict: "changes", findings: [BLOCKING] } }));
    const rework = spine.chains.steps(asked.chain.id).find((found) => found.step === "rework")!;
    const fixedHead = merged.head;
    runQueued(spine, rework.runId, "builder-bot", result({ summary: "aligned the format", workspace: { workspaceId: merged.workspaceId, purpose: "integration", branch: merged.branch, headSha: fixedHead, diff: { files: 2, added: 2, removed: 0 } },
      findingResponses: [{ findingId: spine.chains.findings(asked.chain.id)[0]!.id, response: "fixed", evidence: "" }] }));
    const second = await ensureReview(spine, context, asked.chain.id);
    expect(second).toEqual({ kind: "queued", runId: expect.any(String) });
    runQueued(spine, (second as { runId: string }).runId, "rev-bot", result({ summary: "fine now", review: { verdict: "approve", findings: [] } }));
    expect(spine.chains.get(asked.chain.id)).toMatchObject({ state: "passed" });
    for (const id of [a.id, b.id, rework.runId]) expect(spine.runs.get(id)!.reviewState).toBe("passed");
    const ends = chainEnds(spine);
    expect(ends).toHaveLength(1);
    const wake = JSON.parse(ends[0]!.payload_json) as ChainEndWake;
    expect(wake).toMatchObject({ kind: "chain_ended", state: "passed", group: "feature", executorRunId: b.id });
    expect(wake.report.split("\n")[0]).toBe(`Review of group "feature" passed: the integration at ${merged.head.slice(0, 12)} in workspace ${merged.workspaceId} (runs ${spine.chains.covered(asked.chain.id).join(", ")}) may go on; its last rework is run ${rework.runId}, in that workspace.`);
    // Nothing of the group awaits a review now.
    expect(spine.chains.groupAwaits(spine.runs.get(a.id)!)).toBeNull();
  });

  it("refuses an unknown group, a slice still going, a slice not merged, and a workspace that is not the lead's", async () => {
    const spine = openSpine();
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a]);
    const going = await slice(spine, project, "b", { group: "feature" });
    expect(await requestReview(deps(spine), LEAD, { group: "nothing", workspaceId: merged.workspaceId })).toMatchObject({ ok: false, status: 404 });
    expect(await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(`run ${going.run.id} of review group "feature" is still running`) });
    await finish(spine, project, going);
    expect(await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId })).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(`run ${going.run.id}'s slice`) });
    expect(await requestReview(deps(spine), { botId: "other-lead", threadId: "t-lead" }, { group: "feature", workspaceId: merged.workspaceId })).toMatchObject({ ok: false, status: 404 });
    expect(await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: "01NOWORKSPACE" })).toMatchObject({ ok: false, status: 404 });
  });

  it("finds the integration workspace from the project and component", async () => {
    const spine = openSpine();
    const { a, b, merged } = await twoMerged(spine);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", project: "fixture" });
    expect(asked).toMatchObject({ ok: true, created: true, workspace: { id: merged.workspaceId } });
    expect(asked.ok && asked.covered.map((run) => run.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("covers a high-risk slice its own review passed too, and the chain's level is the group's highest", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    const project = await spineProject(spine);
    const plain = (await finish(spine, project, await slice(spine, project, "p", { group: "feature" }))).run;
    const high = (await finish(spine, project, await slice(spine, project, "h", { group: "feature", risk: highRisk }))).run;
    const own = await ensureReview(spine, context, high.id);
    runQueued(spine, (own as { runId: string }).runId, "rev-bot", result({ summary: "fine", review: { verdict: "approve", findings: [] } }));
    const merged = await merge(spine, project, [plain, spine.runs.get(high.id)!]);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    expect(asked).toMatchObject({ ok: true, chain: { risk: "high", rounds: DOING_ASSURANCE.high.rounds } });
    expect(spine.runs.get(high.id)!.reviewState).toBe("pending");
    // The newest chain over the high-risk slice is its group's now.
    expect(asked.ok && spine.chains.chainOfWork(high.id)?.id).toBe(asked.ok ? asked.chain.id : null);
  });
});

describe("multi-component groups: one review per component's integration workspace", () => {
  it("covers only the named component's slices, keeps telling the lead what the other component awaits, and starts a second chain for it", async () => {
    const spine = openSpine();
    const project = await spineProject(spine, { components: ["app", "web"] });
    const app = (await finish(spine, project, await slice(spine, project, "a", { group: "feature", componentId: "app" }))).run;
    const web = (await finish(spine, project, await slice(spine, project, "w", { group: "feature", componentId: "web" }))).run;
    const appMerge = await merge(spine, project, [app]);
    const webMerge = await merge(spine, project, [web]);
    expect(appMerge.workspaceId).not.toBe(webMerge.workspaceId);
    // Several components: the project alone is not enough.
    expect(await requestReview(deps(spine), LEAD, { group: "feature", project: "fixture" })).toMatchObject({ ok: false, error: expect.stringContaining("several components") });
    const first = await requestReview(deps(spine), LEAD, { group: "feature", project: "fixture", component: "app" });
    expect(first).toMatchObject({ ok: true, created: true, workspace: { id: appMerge.workspaceId } });
    if (!first.ok) return;
    expect(spine.chains.covered(first.chain.id)).toEqual([app.id]);
    expect(spine.runs.get(web.id)!.reviewState).toBe("grouped");
    expect(spine.chains.groupAwaits(spine.runs.get(app.id)!)).toContain(`1 await the group's review (run ${web.id})`);
    const second = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: webMerge.workspaceId });
    expect(second).toMatchObject({ ok: true, created: true });
    if (!second.ok) return;
    expect(second.chain.id).not.toBe(first.chain.id);
    expect(spine.chains.covered(second.chain.id)).toEqual([web.id]);
    expect(spine.chains.groupAwaits(spine.runs.get(app.id)!)).toBeNull();
  });
});

describe("restarts and replays", () => {
  it("never doubles a request_review: a replay, before or after a restart, finds the chain it started, and one review starts", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-review-group-"));
    let spine = openSpine(dataDir);
    bindReviewer(spine);
    const project = await spineProject(spine);
    const a = (await finish(spine, project, await slice(spine, project, "a", { group: "feature" }))).run;
    const merged = await merge(spine, project, [a]);
    const ask = { group: "feature", workspaceId: merged.workspaceId };
    const [one, two] = await Promise.all([requestReview(deps(spine), LEAD, ask), requestReview(deps(spine), LEAD, ask)]);
    expect([one, two].filter((found) => found.ok && found.created)).toHaveLength(1);
    const chainId = one.ok ? one.chain.id : "";
    expect(two).toMatchObject({ ok: true, chain: { id: chainId } });
    stopRoutingSpine();
    spine = openSpine(dataDir);
    const again = await requestReview(deps(spine), LEAD, ask);
    expect(again).toMatchObject({ ok: true, created: false, chain: { id: chainId, state: "pending" } });
    expect(again.ok && requestReviewText(again)).toContain("already under way");
    expect(outbox(spine).filter((row) => row.kind === "start_review")).toHaveLength(1);
    expect(spine.hdb.db.prepare("SELECT count(*) AS n FROM review_chains WHERE group_id IS NOT NULL").get()).toEqual({ n: 1 });
    const [started, reconciled] = await Promise.all([ensureReview(spine, context, chainId), reconcileReviews(spine, context)]);
    expect([started, ...reconciled].filter((outcome) => outcome.kind === "queued")).toHaveLength(1);
    expect(spine.runs.list({ parentRunId: a.id })).toHaveLength(1);
  });
});

describe("migration 0083", () => {
  it("keeps a deferral, and a group chain's fields, whole", async () => {
    const spine = openSpine();
    const project = await spineProject(spine);
    const plain = (await finish(spine, project, await slice(spine, project, "a"))).run;
    // In no group: its own chain started, and no deferral can be written on it.
    expect(plain).toMatchObject({ reviewGroupId: null, reviewState: "pending" });
    expect(() => spine.hdb.db.prepare("UPDATE runs SET review_deferred_at = 1 WHERE id = ?").run(plain.id)).toThrow(/CHECK/);
    const grouped = (await finish(spine, project, await slice(spine, project, "b", { group: "feature" }))).run;
    const merged = await merge(spine, project, [grouped]);
    const asked = await requestReview(deps(spine), LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    expect(() => spine.hdb.db.prepare("UPDATE review_chains SET head_sha = NULL WHERE id = ?").run(asked.chain.id)).toThrow(/CHECK/);
    // A second pending chain for the same group and workspace is refused by the store itself.
    expect(() => spine.hdb.db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, group_id, workspace_id, head_sha, anchor_run_id)
      SELECT 'twin', root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, group_id, workspace_id, 'other', anchor_run_id FROM review_chains WHERE id = ?`).run(asked.chain.id)).toThrow(/UNIQUE/);
  });
});

describe("a sampled review of low-risk work (D6, 0084) is an ordinary chain", () => {
  const lowRisk: RunRisk = { level: "low", source: "lead", reason: "a rename", raisedAt: null, area: null };

  it("reviews on the reviewing role's default tier, reworks one round on the same selection, ends blocked, and the lead may accept it", async () => {
    const spine = openSpine();
    bindReviewer(spine);
    writeSampleRate(spine.hdb.db, 1);
    const project = await spineProject(spine);
    const part = await slice(spine, project, "a", { risk: lowRisk });
    const { run, settled } = await finish(spine, project, part);
    expect(run).toMatchObject({ reviewState: "pending", sample: { rate: 1, sampled: true } });
    expect(settled?.reply).toContain("sampled for review");
    expect(spine.chains.get(run.id)).toMatchObject({ sampled: true, risk: "low", rounds: DOING_ASSURANCE.normal.rounds, diversity: "preferred" });
    const first = await ensureReview(spine, context, run.id);
    expect(first).toEqual({ kind: "queued", runId: expect.any(String) });
    const review = spine.runs.get((first as { runId: string }).runId)!;
    // The default tier, another vendor first; the work's own low risk.
    expect(review).toMatchObject({ roleId: "verifier", parentRunId: run.id, requested: { instanceId: "acct-b", model: "beta-1" }, risk: lowRisk });
    runQueued(spine, review.id, "rev-bot", result({ review: { verdict: "changes", findings: [BLOCKING] } }));
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    expect(spine.runs.get(rework.runId)).toMatchObject({ previousRunId: run.id, requested: run.requested, workspaceId: part.workspace.id });
    await project.begin(rework.runId);
    project.commit(part.path, { "a.txt": "a, fixed\n" }, "fix a");
    runQueued(spine, rework.runId, "builder-bot", result({ summary: "fixed", workspace: await project.stamp(rework.runId) }));
    const second = await ensureReview(spine, context, run.id);
    expect(second).toEqual({ kind: "queued", runId: expect.any(String) });
    runQueued(spine, (second as { runId: string }).runId, "rev-bot", result({ review: { verdict: "changes", findings: [{ ...BLOCKING, repeats: spine.chains.findings(run.id)[0]!.id }] } }));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked", sampled: true });
    const ends = chainEnds(spine);
    expect(ends).toHaveLength(1);
    const wake = JSON.parse(ends[0]!.payload_json) as ChainEndWake;
    expect(wake.report).toContain("a sampled review: this work needed none");
    expect(wake.report.split("\n")[0]).toContain("accept it at integrate with accept_review and a reason");
    const blocked = spine.runs.get(rework.runId)!;
    expect(spine.chains.integrateRefusal(blocked)).toMatch(/blocked with 1 blocking finding\(s\) open.*accept it with accept_review/);
    expect(spine.chains.acceptReview(blocked.id, "the owner asked for it as it is", "lead")).toEqual({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(blocked.id)!)).toBeNull();
  });

  it("reviews a sampled grouped slice at its own end: a group of low-risk slices gets no review that would cover it", async () => {
    const spine = openSpine();
    writeSampleRate(spine.hdb.db, 1);
    const project = await spineProject(spine);
    const { run } = await finish(spine, project, await slice(spine, project, "a", { group: "feature", risk: lowRisk }));
    expect(run.reviewState).toBe("pending");
    expect(spine.chains.get(run.id)).toMatchObject({ sampled: true, groupId: null });
    // Not sampled: deferred to the group as before, and then nothing reviews it.
    writeSampleRate(spine.hdb.db, 0);
    const other = (await finish(spine, project, await slice(spine, project, "b", { group: "feature", risk: lowRisk }))).run;
    expect(other).toMatchObject({ reviewState: "none", sample: { rate: 0, sampled: false } });
  });
});

describe("a review checkout that cannot be made is a failed attempt, counted only when due (reviewer lookup, bounded waits)", () => {
  let clock = 1_800_000_000_000;
  const spineAt = (dataDir: string) => startRoutingSpine({ dataDir, appVersion: "9.9.9", now: () => clock });
  /** createReview fails while `failing()` says so, else works as before. */
  function checkoutFails(spine: RoutingSpine, failing: () => boolean): void {
    const real = spine.gitKind.createReview.bind(spine.gitKind);
    spine.gitKind.createReview = async (input) => {
      if (failing()) throw new Error("fatal: bad object");
      return real(input);
    };
  }
  async function reviewedSlice(spine: RoutingSpine) {
    bindReviewer(spine);
    const project = await spineProject(spine);
    return (await finish(spine, project, await slice(spine, project, "pay", { risk: highRisk }))).run;
  }

  it("fails when due across a restart, an early trigger in between counts nothing, and the third due failure ends the chain unreviewed with the last error", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-review-checkout-"));
    let spine = spineAt(dataDir);
    const run = await reviewedSlice(spine);
    checkoutFails(spine, () => true);
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("bad object") });
    expect(spine.chains.get(run.id)).toMatchObject({ waitingReason: "checkout", startFailures: 1, retryDueAt: clock + REVIEW_RECHECK_MS });
    // A role change or a Bind before the recheck: it tries, it does not count.
    clock += 1_000;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.startFailures).toBe(1);
    // A restart: a new spine on the same hattera.db keeps the count and the due time.
    stopRoutingSpine();
    spine = spineAt(dataDir);
    checkoutFails(spine, () => true);
    expect(await reconcileReviews(spine, context)).toEqual([expect.objectContaining({ kind: "waiting" })]);
    expect(spine.chains.get(run.id)!.startFailures).toBe(1);
    clock += REVIEW_RECHECK_MS;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.startFailures).toBe(2);
    clock += REVIEW_RECHECK_MS;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringMatching(/^3 attempt\(s\) to review round 1 failed, the last: the review checkout of \w+ could not be made: fatal: bad object/) });
    expect(chainEnds(spine)).toHaveLength(1);
    expect(spine.runs.list({ parentRunId: run.id })).toEqual([]);
  });

  it("fails once, then works: the review starts", async () => {
    const spine = spineAt(mkdtempSync(join(tmpdir(), "omb-review-checkout-")));
    const run = await reviewedSlice(spine);
    let failures = 1;
    checkoutFails(spine, () => failures-- > 0);
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting" });
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "queued" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waiting: null, waitingReason: null, startFailures: 1 });
  });

  it("one failed review run and two due checkout failures add up to the limit; an early checkout failure after the run does not count", async () => {
    const spine = spineAt(mkdtempSync(join(tmpdir(), "omb-review-checkout-")));
    const run = await reviewedSlice(spine);
    let failing = false;
    checkoutFails(spine, () => failing);
    const started = await ensureReview(spine, context, run.id);
    expect(started).toEqual({ kind: "queued", runId: expect.any(String) });
    const reviewId = (started as { runId: string }).runId;
    const threadId = `t-failed-review-${++threads}`;
    spine.runs.atomic(() => {
      spine.delegations.assign(reviewId, "rev-bot", threadId);
      spine.queue.remove("run", reviewId);
    });
    starting(spine, threadId);
    settleDelegatedRun(threadId, { ok: false, reply: "", failure: "invalid request" }, WATCH);
    expect(spine.runs.get(reviewId)!.status).toBe("failed");
    failing = true;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.startFailures).toBe(0);
    clock += REVIEW_RECHECK_MS;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.startFailures).toBe(1);
    clock += REVIEW_RECHECK_MS;
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringContaining("3 attempt(s) to review round 1 failed") });
  });

  it("removes a checkout made before the diff failed", async () => {
    const spine = spineAt(mkdtempSync(join(tmpdir(), "omb-review-checkout-")));
    const run = await reviewedSlice(spine);
    const realDiff = spine.gitKind.diff.bind(spine.gitKind);
    let made: string | null = null;
    const realCreate = spine.gitKind.createReview.bind(spine.gitKind);
    spine.gitKind.createReview = async (input) => {
      const checkout = await realCreate(input);
      made = checkout.id;
      return checkout;
    };
    spine.gitKind.diff = async (id, options) => (id === made ? Promise.reject(new Error("diff failed")) : realDiff(id, options));
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("diff failed") });
    expect(made).not.toBeNull();
    expect(spine.workspaces.get(made!)?.state).toBe("removed");
  });
});

describe("a sampled review waits for a reviewer at most a day, then is a skipped sample (reviewer lookup plan R5, 0086)", () => {
  const lowRisk: RunRisk = { level: "low", source: "lead", reason: "a rename", raisedAt: null, area: null };
  let clock = 1_800_000_000_000;
  const spineAt = (dataDir: string) => startRoutingSpine({ dataDir, appVersion: "9.9.9", now: () => clock, timerAlarm: testClock({ now: () => clock }).alarm });
  const freshDir = () => mkdtempSync(join(tmpdir(), "omb-review-sample-wait-"));
  const deadlines = (spine: RoutingSpine, chainId: string) => spine.timers.pending({ kind: "review_wait_deadline", ref: chainId });
  /** Needs you's derived item for waiting reviews, as the runtime builds it. */
  const waitingItem = (spine: RoutingSpine) => {
    const [facts] = spineReviewWaitingFacts(spine, { roles: context.roles(spine), bots: ["lead", "qa-bot", "builder-bot"], refusal: () => () => null });
    return facts ? reviewWaitingItem(facts) : null;
  };
  /** A low-risk slice that ends done with a change: `rate` 1 samples it, 0
   * does not. A verifier is bound, and the lead cannot reach it
   * now unless the context says so: a reviewer that exists (R5). */
  async function settledSlice(spine: RoutingSpine, risk: RunRisk | null, rate: number, diversity: "required" | "preferred" = "preferred") {
    writeSampleRate(spine.hdb.db, rate);
    bindReviewer(spine);
    const project = await spineProject(spine);
    const { run } = await finish(spine, project, await slice(spine, project, "a", risk ? { risk } : {}));
    spine.hdb.db.prepare("UPDATE review_chains SET diversity = ? WHERE id = ?").run(diversity, run.id);
    return run;
  }

  /** The bound reviewer is out of the lead's reach for now. */
  const away: ReviewStartContext = { ...context, refusal: () => () => "hidden" };

  it("does not wait where no reviewer exists at all: the sample ends unreviewed and says why", async () => {
    clock = 1_800_000_000_000;
    const spine = spineAt(freshDir());
    const run = await settledSlice(spine, lowRisk, 1);
    spine.roles.forgetBots(() => true);
    expect(await ensureReview(spine, context, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ sampled: true, state: "unreviewed", unreviewedFor: "no_reviewer", skippedFor: null });
    expect(deadlines(spine, run.id)).toEqual([]);
    expect(waitingItem(spine)).toBeNull();
  });

  it("ends unreviewed after 24 hours of waiting for the owner, wakes the lead once, leaves Needs you, and the report counts the skipped sample", async () => {
    clock = 1_800_000_000_000;
    const spine = spineAt(freshDir());
    const run = await settledSlice(spine, lowRisk, 1);
    const since = clock;
    expect(await ensureReview(spine, away, run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
    expect(spine.chains.get(run.id)).toMatchObject({ sampled: true, state: "pending", waitingReason: "no_reviewer", ownerWaitSince: since, skippedFor: null });
    expect(deadlines(spine, run.id)).toEqual([expect.objectContaining({ dueAt: since + SAMPLE_OWNER_WAIT_MS })]);
    // While it waits, the owner's derived item shows the sampled chain.
    expect(waitingItem(spine)).toMatchObject({ id: "reviews:no_reviewer", blocking: true, review: { reason: "no_reviewer", held: 1, chains: 1 } });
    // A recheck half way keeps the wait's start and its deadline.
    clock += 12 * 3_600_000;
    expect(await ensureReview(spine, away, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.ownerWaitSince).toBe(since);
    expect(deadlines(spine, run.id)).toEqual([expect.objectContaining({ dueAt: since + SAMPLE_OWNER_WAIT_MS })]);
    // Not before the deadline.
    clock = since + SAMPLE_OWNER_WAIT_MS - 1;
    await spine.timers.fireDue();
    expect(spine.chains.get(run.id)!.state).toBe("pending");
    expect(chainEnds(spine)).toHaveLength(0);
    clock = since + SAMPLE_OWNER_WAIT_MS;
    expect((await spine.timers.fireDue()).map((timer) => timer.kind)).toContain("review_wait_deadline");
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", skippedFor: "no_reviewer", waiting: null, ownerWaitSince: null,
      endReason: expect.stringContaining("no reviewer for a sampled review") });
    expect(spine.runs.get(run.id)!.reviewState).toBe("unreviewed");
    // The lead is woken by the chain's end, as usual, once.
    expect(chainEnds(spine)).toHaveLength(1);
    expect(JSON.parse(chainEnds(spine)[0]!.payload_json)).toMatchObject({ kind: "chain_ended", state: "unreviewed", executorRunId: run.id });
    expect(waitingItem(spine)).toBeNull();
    expect(spine.chains.ownerWaitExpired(run.id)).toBe(false);
    // The routing report's sampling section counts it as a skipped sample.
    const sampling = computeAssurance(readAssuranceRecords(spine.hdb.db), spine.runs.list({}), [], { since: null, until: clock, sinceSource: "none" }).sampling;
    expect(sampling).toMatchObject({ sampled: 1, skipped: 1, ends: { chains: 1, unreviewed: 1 } });
  });

  it("keeps the deadline across a restart: the wait's start is stored, the boot reconcile does not move it, and it fires once", async () => {
    clock = 1_800_000_000_000;
    const dataDir = freshDir();
    let spine = spineAt(dataDir);
    const run = await settledSlice(spine, lowRisk, 1);
    const since = clock;
    await ensureReview(spine, away, run.id);
    clock += 10 * 3_600_000;
    stopRoutingSpine();
    spine = spineAt(dataDir);
    expect(await reconcileReviews(spine, away)).toEqual([expect.objectContaining({ kind: "waiting" })]);
    expect(spine.chains.get(run.id)!.ownerWaitSince).toBe(since);
    expect(deadlines(spine, run.id)).toEqual([expect.objectContaining({ dueAt: since + SAMPLE_OWNER_WAIT_MS })]);
    clock = since + SAMPLE_OWNER_WAIT_MS;
    await spine.timers.fireDue();
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", skippedFor: "no_reviewer" });
    // A later restart neither fires it again nor wakes the lead twice.
    stopRoutingSpine();
    spine = spineAt(dataDir);
    clock += SAMPLE_OWNER_WAIT_MS;
    expect((await spine.timers.fireDue()).filter((timer) => timer.kind === "review_wait_deadline")).toEqual([]);
    expect(spine.timers.history("review_wait_deadline", run.id).map((timer) => timer.state)).toEqual(["fired"]);
    expect(chainEnds(spine)).toHaveLength(1);
  });

  it("a reviewer back in reach before the deadline starts the review and cancels the deadline", async () => {
    clock = 1_800_000_000_000;
    const spine = spineAt(freshDir());
    const run = await settledSlice(spine, lowRisk, 1);
    await ensureReview(spine, away, run.id);
    expect(deadlines(spine, run.id)).toHaveLength(1);
    clock += 3_600_000;
    expect(await reconcileReviews(spine, context)).toEqual([expect.objectContaining({ kind: "queued" })]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waiting: null, waitingReason: null, ownerWaitSince: null });
    expect(deadlines(spine, run.id)).toEqual([]);
    expect(spine.timers.history("review_wait_deadline", run.id).map((timer) => timer.state)).toEqual(["cancelled"]);
    clock += 2 * SAMPLE_OWNER_WAIT_MS;
    await spine.timers.fireDue();
    expect(spine.chains.get(run.id)!.state).toBe("pending");
    expect(chainEnds(spine)).toHaveLength(0);
  });

  it("a normal-risk chain whose policy requires another reviewer keeps waiting: its owner wait is recorded but has no deadline, and an expiry never ends it", async () => {
    clock = 1_800_000_000_000;
    const spine = spineAt(freshDir());
    const run = await settledSlice(spine, null, 1, "required");
    expect(spine.chains.get(run.id)).toMatchObject({ sampled: false, risk: "normal" });
    await ensureReview(spine, away, run.id);
    expect(spine.chains.get(run.id)).toMatchObject({ waitingReason: "no_reviewer", ownerWaitSince: clock });
    expect(deadlines(spine, run.id)).toEqual([]);
    clock += 3 * SAMPLE_OWNER_WAIT_MS;
    await spine.timers.fireDue();
    expect(spine.chains.ownerWaitExpired(run.id)).toBe(false);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_reviewer", skippedFor: null });
    expect(chainEnds(spine)).toHaveLength(0);
    expect(waitingItem(spine)).toMatchObject({ review: { chains: 1 } });
  });
});
