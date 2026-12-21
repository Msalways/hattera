// Assurance routing, slice 3a: the review chain. Spine tests over a real
// hattera.db: the checking policy frozen per run, when a chain starts, its
// atomic start, the reviewer's pick by the diversity order, findings and
// disputes, rework on the same tier, the end states and their one wake,
// liveness for the held wake, cancel and Needs you, the integrate gate, and
// restarts. No engine, server or keychain: runs move through the run store
// and the spine's settle as the runtime moves them. Neutral names only
// (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNCHECKED_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type PoolEntry, type RolePolicy } from "../../shared/routing.ts";
import { runItems } from "../needs-you/runs.ts";
import { reviewDue } from "./assurance.ts";
import { checkRedo, holdsLeadWake, parseSubmittedResult, routeSelection, type DelegatedResult, type DelegateRequest } from "./delegate.ts";
import { isCapabilityFailure, outcomeClassOf, REVIEW_BLOCKED_CLASS } from "./failures.ts";
import { reviewBundle, reviewPick, reviewRoleOf, type ChainEndWake, type ReviewChain } from "./review-chain.ts";
import { ensureReview, reconcileReviews, type ReviewStartContext } from "./review-start.ts";
import { manualQaNote } from "./delegate-internal.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import { listRunsText } from "./run-tools.ts";
import { DEFAULT_SAMPLE_RATE, rateText, readSampleRate, samplePoint, sampledAt, writeSampleRate } from "./sampling.ts";
import type { RunRisk } from "./risk.ts";
import type { Run } from "./runs.ts";
import { cancelSpineRequest, cancelSpineRun, settleDelegatedRun, startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const TIERS = ["economy", "standard", "premium"];
const NOW = 1_800_000_000_000;

function entry(instanceId: string, model: string, vendor: string | null, tier: string): PoolEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null,
  };
}

function capability(instanceId: string): EngineCapability {
  return {
    instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
    effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
    contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
  };
}

function world(entries: PoolEntry[]): RouterWorld {
  return {
    pool: { version: 1, tiers: TIERS, entries },
    engines: [...new Set(entries.map((found) => found.instanceId))].map(capability),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
    quota: UNKNOWN_HEADROOM,
    now: NOW,
  };
}

const FULL_POOL = [entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-mid", "vendor-b", "standard"),
  entry("acct-a", "a-top", "vendor-a", "premium"), entry("acct-b", "b-top", "vendor-b", "premium"), entry("acct-b", "b-low", "vendor-b", "economy")];

const verifier = (overrides: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId: "verifier", defaultTier: "standard", writerClass: "reader", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: UNCHECKED_ASSURANCE,
  allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"], diversity: [], required: {}, bots: ["rev-bot"], botsSource: "owner", source: "seed", updatedAt: 1, ...overrides,
});

function open(): RoutingSpine {
  return startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-review-chain-")), appVersion: "9.9.9" });
}

const roles = (spine: RoutingSpine) => spine.roles.list({ chiefBotIds: [] });
function bindReviewer(spine: RoutingSpine, roleId = "verifier", bots = ["rev-bot"]): void {
  spine.roles.patchRoles([{ roleId, bots }], { tiers: spine.pool.tiers(), botExists: () => true });
}
const context = (entries = FULL_POOL): ReviewStartContext => ({ world: () => world(entries), roles });

const STAMP = { workspaceId: "ws-1", purpose: "slice" as const, branch: "hattera/parser", headSha: "a".repeat(40), diff: { files: 2, added: 10, removed: 1 } };
function result(overrides: Partial<DelegatedResult> = {}): DelegatedResult {
  return { status: "done", summary: "fixed the parser", artifacts: ["src/parser.ts"], openQuestions: [], proposedSplit: [], ...overrides };
}
const highRisk: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };
const lowRisk: RunRisk = { level: "low", source: "lead", reason: "a typo", raisedAt: null, area: null };
const REQUEST: DelegateRequest = { title: "Fix the parser", brief: { goal: "Make the parser accept trailing commas", doneCheck: "the parser tests pass" } };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };

let threads = 0;
/** A delegated run of the lead's that runs and submits `submitted`, then
 * settles as the runtime settles it. */
function executor(spine: RoutingSpine, submitted: DelegatedResult, options: { risk?: RunRisk; wakeEach?: boolean; lead?: string; leadThread?: string } = {}) {
  const threadId = `t-exec-${++threads}`;
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
    requester: { botId: options.lead ?? "lead", threadId: options.leadThread ?? "t-lead" }, request: { ...REQUEST, ...(options.wakeEach ? { wake: "each" as const } : {}) },
    ...(options.risk ? { risk: options.risk } : {}) });
  spine.delegations.starting(threadId);
  expect(spine.delegations.submit(threadId, "builder-bot", submitted).ok).toBe(true);
  const settled = settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
  return { run: spine.runs.get(run.id)!, settled, threadId };
}

/** A queued chain run (review or rework) taken off the line and run by
 * `botId` in a fresh thread, as dispatchQueued and the turn loop do, then
 * settled with `submitted`. */
function runQueued(spine: RoutingSpine, runId: string, botId: string, submitted: DelegatedResult | null, outcome: { ok: boolean; failure?: string } = { ok: true }): Run {
  const threadId = `t-chain-${++threads}`;
  spine.runs.atomic(() => {
    spine.delegations.assign(runId, botId, threadId);
    spine.queue.remove("run", runId);
  });
  spine.delegations.starting(threadId);
  if (submitted) expect(spine.delegations.submit(threadId, botId, submitted)).toMatchObject({ ok: true });
  settleDelegatedRun(threadId, { ok: outcome.ok, reply: "", failure: outcome.failure ?? "" }, WATCH);
  return spine.runs.get(runId)!;
}

const outbox = (spine: RoutingSpine) => spine.hdb.db.prepare("SELECT key, kind, target, payload_json FROM outbox ORDER BY created_at, id").all() as { key: string; kind: string; target: string; payload_json: string }[];
const payloadOf = (spine: RoutingSpine, key: string) => {
  const row = outbox(spine).find((found) => found.key === key);
  return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null;
};
const chainEnds = (spine: RoutingSpine) => outbox(spine).filter((row) => row.key.startsWith("chain_end:"));
const queuedRequest = (spine: RoutingSpine, runId: string) => (spine.queue.get("run", runId)?.payload as { request: DelegateRequest } | undefined)?.request;

async function queuedReview(spine: RoutingSpine, chainId: string, entries = FULL_POOL): Promise<Run> {
  const started = await ensureReview(spine, context(entries), chainId);
  expect(started.kind).toBe("queued");
  return spine.runs.get((started as { runId: string }).runId)!;
}

const approve = (findings: NonNullable<DelegatedResult["review"]>["findings"] = []) => result({ summary: "looks right", review: { verdict: "approve", findings } });
const changes = (findings: NonNullable<DelegatedResult["review"]>["findings"]) => result({ summary: "two problems", review: { verdict: "changes", findings } });
const BLOCKING = { severity: "blocking" as const, text: "a trailing comma after a spread is still refused", evidence: "src/parser.ts:41 returns early on a spread" };

describe("the checking policy, versioned with the role and frozen per run (0082)", () => {
  it("seeds doing roles off at low, lasting at normal with one round, always at high with two and diversity required; reviewing roles and knowledge off", () => {
    const spine = open();
    const byRole = Object.fromEntries(roles(spine).map((role) => [role.roleId, role.assurance]));
    expect(DOING_ASSURANCE).toEqual({
      low: { review: "off", rounds: 0, diversity: "preferred" },
      normal: { review: "lasting", rounds: 1, diversity: "preferred" },
      high: { review: "always", rounds: 2, diversity: "required" },
    });
    for (const doing of ["builder", "mechanical", "planner", "general", "lead"]) expect(byRole[doing]).toEqual(DOING_ASSURANCE);
    // writer class reader (the verifier, and the designer as seeded) and knowledge: never reviewed.
    for (const unchecked of ["verifier", "designer", "knowledge"]) expect(byRole[unchecked]).toEqual(UNCHECKED_ASSURANCE);
    expect(spine.roles.versions("builder").at(-1)!.assurance).toEqual(DOING_ASSURANCE);
  });

  it("freezes the executor role's policy on the delegated root run at creation: an owner edit never changes a live chain", () => {
    const spine = open();
    const before = executor(spine, result({ workspace: STAMP })).run;
    expect(before.assurance).toEqual(DOING_ASSURANCE);
    // The owner makes the builder a reviewing role: a new version, its class's seed.
    spine.roles.patchRoles([{ roleId: "builder", writerClass: "reader" }], { tiers: spine.pool.tiers(), botExists: () => true });
    expect(spine.roles.versions("builder").at(-1)!.assurance).toEqual(UNCHECKED_ASSURANCE);
    expect(spine.runs.get(before.id)!.assurance).toEqual(DOING_ASSURANCE);
    expect(spine.chains.get(before.id)?.state).toBe("pending");
    const after = executor(spine, result({ workspace: STAMP })).run;
    expect(after.assurance).toEqual(UNCHECKED_ASSURANCE);
    expect(spine.chains.get(after.id)).toBeNull();
    // A chain step or a redo freezes nothing of its own: the root's holds.
    expect(spine.runs.retryWith(after.id, { requested: { instanceId: "acct-a", model: "a-mid" }, selectionSource: "lead" }).assurance).toBeNull();
  });

  it("keeps the run's effective risk on the run delegate opens (a slice 2 gap: open and openWaiting dropped it)", () => {
    const spine = open();
    expect(executor(spine, result(), { risk: highRisk }).run.risk).toEqual(highRisk);
  });
});

describe("when a chain starts (D3, C10)", () => {
  const due = (risk: "low" | "normal" | "high", submitted: DelegatedResult | null) => reviewDue({ policy: DOING_ASSURANCE, risk, result: submitted })?.step.review ?? "none";

  it("follows the frozen policy: low never; normal only for a lasting result; high always; partial only with workspace changes", () => {
    expect(due("low", result({ workspace: STAMP }))).toBe("none");
    expect(due("normal", result({ workspace: STAMP }))).toBe("lasting");
    // Not lasting: no workspace, a review checkout, or an empty change.
    expect(due("normal", result())).toBe("none");
    expect(due("normal", result({ workspace: { ...STAMP, purpose: "review" } }))).toBe("none");
    expect(due("normal", result({ workspace: { ...STAMP, diff: { files: 0, added: 0, removed: 0 } } }))).toBe("none");
    // High: always, a result with no workspace included.
    expect(due("high", result())).toBe("always");
    expect(due("high", result({ status: "partial", workspace: STAMP }))).toBe("always");
    expect(due("normal", result({ status: "partial", workspace: STAMP }))).toBe("lasting");
    expect(due("high", result({ status: "partial" }))).toBe("none");
    // Nothing delivered, or not in submit_result's shape: nothing reviewed.
    for (const status of ["blocked", "too_big", "failed", "unstructured"] as const) expect(due("high", result({ status }))).toBe("none");
    expect(reviewDue({ policy: null, risk: "high", result: result() })).toBeNull();
  });

  it("writes the chain, the pending state, one start_review row and the requester's suppressed wake together, and labels the result card", () => {
    const spine = open();
    const { run, settled } = executor(spine, result({ workspace: STAMP }));
    expect(run.status).toBe("succeeded");
    expect(run.reviewState).toBe("pending");
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", risk: "normal", rounds: 1, diversity: "preferred", lasting: true, round: 1, workRunId: run.id });
    expect(payloadOf(spine, `start_review:${run.id}:1`)).toEqual({ chainId: run.id, reviewedRunId: run.id, round: 1 });
    const wake = payloadOf(spine, `wake:${run.id}`)!;
    expect(wake).toMatchObject({ kind: "ended", chain: "pending", ok: true });
    expect(String(wake.reply)).toContain("review: pending");
    expect(settled?.reply).toContain("review: pending");
  });

  it("writes none of them when the transaction fails: the run is not recorded as done either", () => {
    const spine = open();
    spine.hdb.db.exec("CREATE TRIGGER no_start BEFORE INSERT ON outbox WHEN NEW.kind = 'start_review' BEGIN SELECT RAISE(ABORT, 'no start'); END;");
    const threadId = "t-atomic";
    const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"], requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST });
    spine.delegations.starting(threadId);
    spine.delegations.submit(threadId, "builder-bot", result({ workspace: STAMP }));
    const settled = settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
    expect(settled).toMatchObject({ ok: false, failure: expect.stringContaining("could not be recorded") });
    expect(spine.runs.get(run.id)).toMatchObject({ status: "running", reviewState: "none" });
    expect(spine.chains.get(run.id)).toBeNull();
    expect(outbox(spine)).toEqual([]);
  });

  it("starts nothing at low risk, or at normal risk for a result that is not lasting, and then the wake is an ordinary one", () => {
    const spine = open();
    // With the low-risk sample off (D6, below): a low-risk lasting result is
    // otherwise sampled at its rate.
    writeSampleRate(spine.hdb.db, 0);
    const low = executor(spine, result({ workspace: STAMP }), { risk: lowRisk }).run;
    const plain = executor(spine, result()).run;
    for (const run of [low, plain]) {
      expect(run.reviewState).toBe("none");
      expect(spine.chains.get(run.id)).toBeNull();
      expect(payloadOf(spine, `wake:${run.id}`)).not.toHaveProperty("chain");
    }
    expect(outbox(spine).some((row) => row.kind === "start_review")).toBe(false);
    // High risk with no workspace: always.
    expect(executor(spine, result(), { risk: highRisk }).run.reviewState).toBe("pending");
  });
});

describe("the reviewer's model: the diversity order, keyed to the reviewed run's actual model (D4)", () => {
  const reviewed = { instanceId: "acct-a", model: "a-mid", vendor: "vendor-a" };
  const pick = (entries: PoolEntry[], options: { risk?: "normal" | "high"; diversity?: "preferred" | "required"; model?: typeof reviewed } = {}) =>
    reviewPick(world(entries), verifier(), { risk: options.risk ?? "normal", diversity: options.diversity ?? "preferred", reviewed: options.model ?? reviewed });

  it("takes another vendor in the review tier first", () => {
    const picked = pick(FULL_POOL);
    expect(picked).toMatchObject({ ok: true, decision: { chosen: { instanceId: "acct-b", model: "b-mid", tier: "standard" } }, diversity: { step: 1, met: true } });
  });

  it("else another model of the same vendor in the review tier", () => {
    const picked = pick([entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-a", "a-mid-2", "vendor-a", "standard"), entry("acct-b", "b-low", "vendor-b", "economy")]);
    expect(picked).toMatchObject({ ok: true, decision: { chosen: { model: "a-mid-2" } }, diversity: { step: 2, met: true } });
  });

  it("else another vendor one tier down", () => {
    const picked = pick([entry("acct-a", "a-mid", "vendor-a", "standard"), entry("acct-b", "b-low", "vendor-b", "economy")]);
    expect(picked).toMatchObject({ ok: true, decision: { chosen: { model: "b-low", tier: "economy" } }, diversity: { step: 3, met: true } });
  });

  it("else the same model, recorded as not met; required still proceeds only when the pool offers no alternative", () => {
    for (const diversity of ["preferred", "required"] as const) {
      const picked = pick([entry("acct-a", "a-mid", "vendor-a", "standard")], { diversity });
      expect(picked).toMatchObject({ ok: true, decision: { chosen: { model: "a-mid" } }, diversity: { step: 4, met: false, policy: diversity } });
      expect(picked.ok && picked.diversity.note).toContain("diversity not met");
    }
    // With an alternative, required takes it.
    expect(pick(FULL_POOL, { diversity: "required" })).toMatchObject({ diversity: { step: 1, met: true } });
  });

  it("never takes the lead's reserved quota share: an account kept for the lead is no candidate", () => {
    const reserved: RouterWorld = { ...world(FULL_POOL), quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key),
      ...(key.instanceId === "acct-b" ? { refusal: { reason: "lead-reserve" as const, until: null } } : {}) }), snapshotAt: () => null } };
    const picked = reviewPick(reserved, verifier(), { risk: "normal", diversity: "preferred", reviewed });
    // Only the same vendor is left: diversity is recorded as not met, never bought with the lead's share.
    expect(picked).toMatchObject({ ok: true, decision: { chosen: { instanceId: "acct-a" } }, diversity: { met: false } });
  });

  it("reviews at the reviewing role's high-risk tier at high risk", () => {
    expect(pick(FULL_POOL, { risk: "high", diversity: "required" })).toMatchObject({ ok: true, decision: { chosen: { instanceId: "acct-b", model: "b-top", tier: "premium" } } });
  });

  it("is keyed to the model the reviewed run actually ran, not its role or its request", () => {
    // The run asked for a-mid but its engine ran b-mid: another vendor than b's.
    expect(pick(FULL_POOL, { model: { instanceId: "acct-b", model: "b-mid", vendor: "vendor-b" } })).toMatchObject({ decision: { chosen: { model: "a-mid" } }, diversity: { step: 1 } });
  });

  it("goes to the verifier role first, else any reader-class role with bots bound", () => {
    const designer = verifier({ roleId: "designer", bots: ["d-bot"] });
    expect(reviewRoleOf([designer, verifier()])?.roleId).toBe("verifier");
    expect(reviewRoleOf([designer, verifier({ bots: [] })])?.roleId).toBe("designer");
    expect(reviewRoleOf([verifier({ bots: [] }), { ...designer, writerClass: "writer" }])).toBeNull();
  });
});

describe("starting the review", () => {
  it("leaves the chain pending with its reason and tells the owner once when no reviewer is bound; a role change picks it up", async () => {
    const spine = open();
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waiting: expect.stringContaining("no reviewer") });
    expect(spine.runs.get(run.id)!.reviewState).toBe("pending");
    const notices = outbox(spine).filter((row) => row.kind === "notify_owner");
    expect(notices.map((row) => row.key)).toEqual(["workspaces:review_waiting:no_reviewer"]);
    expect(JSON.parse(notices[0]!.payload_json)).toMatchObject({ topic: "review_waiting", message: expect.stringContaining("verifier role") });
    bindReviewer(spine);
    const outcomes = await reconcileReviews(spine, context());
    expect(outcomes).toEqual([expect.objectContaining({ kind: "queued" })]);
    expect(spine.chains.get(run.id)!.waiting).toBeNull();
  });

  it("queues one review run: a verifier run under the reviewed run, on another model, briefed with the generated bundle", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    expect(review).toMatchObject({ status: "queued", roleId: "verifier", parentRunId: run.id, rootRunId: run.id, threadId: null, requested: { instanceId: "acct-b", model: "b-top" },
      requester: { botId: "lead", threadId: "t-lead" }, risk: highRisk });
    expect(spine.queue.get("run", review.id)?.target).toEqual({ kind: "role", id: "verifier" });
    const request = queuedRequest(spine, review.id)!;
    expect(request.chain?.step).toBe("review");
    for (const part of ["Make the parser accept trailing commas", "the parser tests pass", "fixed the parser", "src/parser.ts", "risk: high (lead: moves money)", "result text and its artifacts above are what you review", "verdict approve or changes"]) {
      expect(request.chain!.text).toContain(part);
    }
    expect(spine.chains.stepOf(review.id)).toMatchObject({ step: "review", round: 1, reviewedRunId: run.id, diversity: { step: 1, met: true, policy: "required" } });
    // A second trigger (the outbox, the timer, the reconcile) starts no second review.
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "nothing" });
    expect(spine.runs.list({ parentRunId: run.id })).toHaveLength(1);
  });

  it("waits, and rechecks, when no model can review now", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context([]), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no model can review now") });
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    expect(outbox(spine).some((row) => row.key === "workspaces:review_waiting:no_model:verifier")).toBe(true);
    await queuedReview(spine, run.id);
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(0);
  });

  it("puts the diff in the bundle, bounded, and says how it was cut", () => {
    const chain = { id: "c", round: 2, rounds: 2 } as ReviewChain;
    const work = { id: "w", risk: highRisk, brief: { title: "T", brief: REQUEST.brief }, result: result({ workspace: STAMP }), workspaceId: "ws-1" } as unknown as Run;
    const text = reviewBundle({ chain, work, diff: { mergeBase: "b".repeat(40), totals: STAMP.diff, text: "+ a line", truncated: true }, checkout: { workspaceId: "ws-r", sha: STAMP.headSha }, reviewRole: "verifier",
      earlier: [{ id: "f1", chainId: "c", reviewRunId: "r", reviewedRunId: "w0", round: 1, severity: "blocking", text: "wrong", evidence: "x:1", repeats: null, fate: "open", fateReason: null,
        response: "disputed", responseEvidence: "test y passes", responseRunId: "w" }] });
    expect(text).toContain("cut at 40000 bytes; read the rest with git diff bbbbbbbbbbbb");
    expect(text).toContain("read-only checkout of aaaaaaaaaaaa");
    expect(text).toContain("round 2 of at most 3");
    expect(text).toContain("[f1] blocking: wrong (evidence: x:1) -> rework: disputed (evidence: test y passes)");
  });
});

describe("findings and their evidence", () => {
  it("takes a verdict and findings from a review run only, each finding with its evidence", () => {
    const base = { status: "done", summary: "s" };
    expect(parseSubmittedResult({ ...base, verdict: "approve" })).toMatchObject({ ok: false, error: "verdict and findings are a review run's only" });
    expect(parseSubmittedResult({ ...base, findingResponses: [] }, "review")).toMatchObject({ ok: false, error: "finding_responses are a rework run's only" });
    expect(parseSubmittedResult(base, "review")).toMatchObject({ ok: false, error: expect.stringContaining("verdict is approve or changes") });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [{ severity: "blocking", text: "t" }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("evidence") });
    expect(parseSubmittedResult({ ...base, verdict: "approve", findings: [BLOCKING] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("no blocking finding") });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [BLOCKING] }, "review")).toMatchObject({ ok: true, value: { review: { verdict: "changes", findings: [BLOCKING] } } });
  });

  it("refuses a rework's dispute without evidence (a test, a trace or a quote)", () => {
    const base = { status: "done", summary: "s" };
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "disputed", evidence: " " }] }, "rework"))
      .toMatchObject({ ok: false, error: expect.stringContaining("the dispute of finding f1 has no evidence") });
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "fixed" }] }, "rework")).toMatchObject({ ok: true, value: { findingResponses: [{ findingId: "f1", response: "fixed", evidence: "" }] } });
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "fixed" }] })).toMatchObject({ ok: false });
  });
});

describe("rounds: rework on the same tier, the next review, and the chain's end", () => {
  it("reworks blocking findings through runs.next on the same selection, and a disputed finding the next review drops ends disputed", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    runQueued(spine, review.id, "rev-bot", changes([BLOCKING, { severity: "minor", text: "a name", evidence: "src/parser.ts:3" }]));
    const chain = spine.chains.get(run.id)!;
    expect(chain).toMatchObject({ state: "pending", round: 1 });
    const found = spine.chains.findings(run.id);
    expect(found.map((finding) => [finding.severity, finding.fate])).toEqual([["blocking", "open"], ["minor", "open"]]);
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    const reworkRun = spine.runs.get(rework.runId)!;
    // A redo (previous_run_id) in the same root, on the same selection and role (P1: no climb), with no thread yet.
    expect(reworkRun).toMatchObject({ status: "queued", previousRunId: run.id, rootRunId: run.id, roleId: "builder", requested: run.requested, threadId: null, parentRunId: null, risk: highRisk,
      brief: { title: REQUEST.title, brief: REQUEST.brief } });
    expect(spine.queue.get("run", reworkRun.id)?.target).toEqual({ kind: "role", id: "builder" });
    const brief = queuedRequest(spine, reworkRun.id)!;
    expect(brief.brief).toEqual(REQUEST.brief);
    expect(brief.chain?.text).toContain(`[${found[0]!.id}] blocking: ${BLOCKING.text}`);
    // The rework disputes the blocking finding, with evidence.
    runQueued(spine, reworkRun.id, "builder-bot", result({ summary: "the spread case was already right", findingResponses: [{ findingId: found[0]!.id, response: "disputed", evidence: "test spread-comma passes" }] }));
    expect(spine.chains.get(run.id)).toMatchObject({ round: 2, workRunId: reworkRun.id, state: "pending" });
    expect(spine.runs.get(reworkRun.id)!.reviewState).toBe("pending");
    expect(payloadOf(spine, `start_review:${reworkRun.id}:2`)).toEqual({ chainId: run.id, reviewedRunId: reworkRun.id, round: 2 });
    const second = await queuedReview(spine, run.id);
    expect(second.parentRunId).toBe(reworkRun.id);
    expect(queuedRequest(spine, second.id)!.chain!.text).toContain("-> rework: disputed (evidence: test spread-comma passes)");
    runQueued(spine, second.id, "rev-bot", approve());
    expect(spine.chains.get(run.id)).toMatchObject({ state: "passed" });
    expect(spine.chains.findings(run.id).map((finding) => finding.fate)).toEqual(["disputed", "open"]);
    for (const id of [run.id, reworkRun.id]) expect(spine.runs.get(id)!.reviewState).toBe("passed");
  });

  it("marks a blocking finding fixed when the next review does not repeat it, and ends blocked with review_blocked when the rounds run out", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    let reviewed = run;
    for (let round = 1; round <= 3; round += 1) {
      const review = await queuedReview(spine, run.id);
      const earlier = spine.chains.findings(run.id).filter((finding) => finding.round === round - 1);
      // Round 1 finds A; round 2 says A is gone but finds B; round 3 repeats B.
      const finding = round === 1 ? { ...BLOCKING, text: "A" } : round === 2 ? { ...BLOCKING, text: "B" } : { ...BLOCKING, text: "B", repeats: earlier[0]!.id };
      runQueued(spine, review.id, "rev-bot", changes([finding]));
      if (round === 3) break;
      const rework = spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === round)!;
      reviewed = runQueued(spine, rework.runId, "builder-bot", result({ summary: `round ${round} fixes` }));
    }
    const chain = spine.chains.get(run.id)!;
    expect(chain).toMatchObject({ state: "blocked", round: 3, rounds: 2, endReason: expect.stringContaining("after 2 rework round(s)") });
    expect(spine.chains.findings(run.id).map((finding) => [finding.text, finding.fate])).toEqual([["A", "fixed"], ["B", "open"], ["B", "open"]]);
    const blocked = spine.runs.get(reviewed.id)!;
    expect(blocked.reviewState).toBe("blocked");
    expect(outcomeClassOf(blocked)).toBe(REVIEW_BLOCKED_CLASS);
    expect(isCapabilityFailure(outcomeClassOf(blocked))).toBe(true);
    // checkRedo counts it as the worker's failure, and the ladder opens one tier up on a redo.
    // Every run of the chain's work reads blocked; the outcome counts once.
    expect([run.id, ...spine.chains.steps(run.id).filter((step) => step.step === "rework").map((step) => step.runId)].map((id) => spine.runs.get(id)!.reviewState))
      .toEqual(["blocked", "blocked", "blocked"]);
    const reworked = (id: string) => spine.chains.reworked(id);
    expect(checkRedo(blocked.id, spine.runs, reworked)).toMatchObject({ ok: true, value: { workerFailures: 1 } });
    const builder = roles(spine).find((role) => role.roleId === "builder")!;
    const redo = checkRedo(blocked.id, spine.runs, reworked);
    const routed = routeSelection({ role: "builder" }, world(FULL_POOL), [builder], { botId: "lead" }, () => ({ effortLevels: null, variants: [] }), redo.ok ? redo.value : undefined);
    expect(routed).toMatchObject({ ok: true, value: { decision: { chosen: { tier: "premium" }, constraints: { evidence: { runId: blocked.id, tier: "premium" } } } } });
    // One wake for the lead, at the chain's end, saying what to do.
    const ends = chainEnds(spine);
    expect(ends).toHaveLength(1);
    const wake = JSON.parse(ends[0]!.payload_json) as ChainEndWake;
    expect(wake).toMatchObject({ kind: "chain_ended", state: "blocked", runId: blocked.id, executorRunId: run.id });
    expect(wake.report.split("\n")[0]).toMatch(/^Review blocked: 1 blocking finding\(s\) open on run .*only the owner can accept it/);
  });

  it("approves with notes when the findings are minor only, and passes in one round", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([{ severity: "minor", text: "a name", evidence: "x:1" }]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "passed", endReason: expect.stringContaining("approved with notes") });
    expect(spine.chains.steps(run.id).filter((step) => step.step === "rework")).toEqual([]);
  });

  it("ends the chain unreviewed when the review run is cancelled on its own: the chain's end wakes the lead, the cancel's notice does not", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    const report = cancelSpineRun(review.id, "owner", "the owner cancelled it", () => undefined);
    expect(report?.cancelled.map((found) => found.id)).toEqual([review.id]);
    expect(report?.noticeId).toBeNull();
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringContaining("was cancelled") });
    expect(spine.runs.get(run.id)!.reviewState).toBe("unreviewed");
    const ends = chainEnds(spine);
    expect(ends).toHaveLength(1);
    expect(JSON.parse(ends[0]!.payload_json)).not.toHaveProperty("quiet");
    // The review run's own wake row is the chain's, which wakes nobody.
    expect(payloadOf(spine, `wake:${review.id}`)).toMatchObject({ kind: "chain_step", step: "review" });
  });

  it("tries a failed review again, and ends unreviewed after the attempts run out", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const review = await queuedReview(spine, run.id);
      runQueued(spine, review.id, "rev-bot", null, { ok: false, failure: "invalid request" });
      expect(spine.runs.get(review.id)!.status).toBe("failed");
      if (attempt < 3) {
        expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waiting: expect.stringContaining("failed") });
        expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
      }
    }
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringContaining("3 review run(s) of round 1 failed") });
  });

  it("ends blocked when the rework does not finish", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([BLOCKING]));
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    runQueued(spine, rework.runId, "builder-bot", result({ status: "blocked", summary: "cannot reach the fixture" }));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked", endReason: expect.stringContaining("did not finish") });
  });
});

describe("one wake per chain, and the lead's held wake", () => {
  it("counts an ended run whose chain still goes as going, so parallel slices wake the lead once, when the last chain ends (C9)", async () => {
    const spine = open();
    bindReviewer(spine);
    const a = executor(spine, result(), { risk: highRisk }).run;
    const b = executor(spine, result(), { risk: highRisk }).run;
    // Ended, with a review due and none queued yet: still live.
    expect(spine.runs.liveAskedFrom({ botId: "lead", threadId: "t-lead" }).map((found) => found.id)).toEqual([a.id, b.id]);
    expect(spine.chains.goingStatus(spine.runs.get(a.id)!)).toBe("queued");
    const reviewA = await queuedReview(spine, a.id);
    const reviewB = await queuedReview(spine, b.id);
    // Both executors ended; both are live for the lead's request.
    expect(spine.runs.liveAskedFrom({ botId: "lead", threadId: "t-lead" }).map((found) => found.id)).toEqual([a.id, b.id]);
    const held = (run: Run) => holdsLeadWake(spine.runs.get(run.id)!, "all", spine.runs.liveAskedFrom({ botId: "lead", threadId: "t-lead" })
      .filter((other) => other.rootRunId !== run.rootRunId).map((other) => ({ status: spine.chains.goingStatus(other) })));
    runQueued(spine, reviewA.id, "rev-bot", approve());
    // A's chain passed while B's review is queued: A's end is posted, the lead sleeps on.
    expect(held(a)).toBe(true);
    runQueued(spine, reviewB.id, "rev-bot", approve());
    expect(held(b)).toBe(false);
    expect(chainEnds(spine)).toHaveLength(2);
    // Nothing else of the chains wakes: the executors' rows are pending cards, the reviews' are chain steps.
    for (const row of outbox(spine).filter((found) => found.kind === "wake_requester" && !found.key.startsWith("chain_end:"))) {
      const payload = JSON.parse(row.payload_json) as { kind: string; chain?: string };
      expect(payload.kind === "chain_step" || payload.chain === "pending").toBe(true);
    }
    // A blocked or unreviewed end is never held: the lead decides.
    expect(holdsLeadWake({ status: "succeeded", result: result(), reviewState: "blocked" }, "all", [{ status: "running" }])).toBe(false);
  });

  it("wakes at the chain's end, not the executor's, for wake: each", () => {
    const spine = open();
    const { run } = executor(spine, result({ workspace: STAMP }), { wakeEach: true });
    expect(payloadOf(spine, `wake:${run.id}`)).toMatchObject({ chain: "pending" });
    expect(payloadOf(spine, `wake:${run.id}`)).not.toHaveProperty("wakeEach");
    expect(spine.chains.get(run.id)!.wakeEach).toBe(true);
  });
});

describe("liveness: cancel, Needs you, list_runs", () => {
  it("reaches a chain under an ended root when the owner stops the request", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    const report = cancelSpineRequest({ botId: "lead", threadId: "t-lead" }, "owner", "stopped", () => undefined);
    expect(report?.cancelled.map((found) => found.id)).toEqual([review.id]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed" });
    // Its end is posted, not waking: the stop's own notice reports it.
    expect(JSON.parse(chainEnds(spine)[0]!.payload_json)).toMatchObject({ quiet: true });
    expect(spine.runs.liveAskedFrom({ botId: "lead", threadId: "t-lead" })).toEqual([]);
  });

  it("reaches a rework under an ended root when the owner cancels that root", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([BLOCKING]));
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    const report = cancelSpineRun(run.id, "owner", "the owner cancelled it", () => undefined);
    expect(report?.cancelled.map((found) => found.id)).toEqual([rework.runId]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked" });
  });

  it("shows the root as in review, not done, in Needs you and list_runs; a run its rework replaced is left out", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const places = { place: () => undefined, botExists: () => true, mode: () => "both" as const };
    const items = () => runItems(places, spine.runs.endedRoots(["succeeded", "completed_with_held", "failed", "interrupted"], 0));
    expect(items()).toEqual([expect.objectContaining({ kind: "result", run: { runId: run.id, review: "pending" } })]);
    expect(listRunsText([spine.runs.get(run.id)!], { page: 1, detailed: false })).toContain("succeeded · in review");
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([BLOCKING]));
    // While the rework runs, the work still reads in review.
    expect(items().map((item) => item.run)).toEqual([{ runId: run.id, review: "pending" }]);
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    runQueued(spine, rework.runId, "builder-bot", result());
    expect(items().map((item) => item.run)).toEqual([{ runId: rework.runId, review: "pending" }]);
  });
});

describe("the integrate gate (C13, D5)", () => {
  it("refuses a run whose required review is pending, naming the state and the review run", async () => {
    const spine = open();
    bindReviewer(spine);
    const normal = executor(spine, result({ workspace: STAMP })).run;
    expect(spine.chains.integrateRefusal(normal)).toMatch(/review is pending \(round 1, no review run yet\).*accept it with accept_review/);
    const high = executor(spine, result(), { risk: highRisk }).run;
    const review = await queuedReview(spine, high.id);
    expect(spine.chains.integrateRefusal(spine.runs.get(high.id)!)).toContain(`review run ${review.id}`);
    // A run that was never reviewed, or passed, is not refused.
    expect(spine.chains.integrateRefusal(executor(spine, result(), { risk: lowRisk }).run)).toBeNull();
  });

  it("lets the lead accept at normal risk with a reason, recorded, its open findings accepted-open; refuses that at high risk", async () => {
    const spine = open();
    bindReviewer(spine);
    const normal = executor(spine, result({ workspace: STAMP })).run;
    expect(spine.chains.acceptReview(normal.id, " ", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("needs a reason") });
    expect(spine.chains.acceptReview(normal.id, "the owner asked for it today", "lead lead")).toEqual({ ok: true });
    expect(spine.chains.get(normal.id)!.accepted).toMatchObject({ reason: "the owner asked for it today", by: "lead lead" });
    expect(spine.chains.integrateRefusal(spine.runs.get(normal.id)!)).toBeNull();
    const high = executor(spine, result(), { risk: highRisk }).run;
    runQueued(spine, (await queuedReview(spine, high.id)).id, "rev-bot", changes([BLOCKING]));
    expect(spine.chains.acceptReview(high.id, "ship it", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("only the owner can accept") });
    expect(spine.chains.findings(high.id)[0]!.fate).toBe("open");
  });

  it("marks findings accepted-open through the override", async () => {
    const spine = open();
    bindReviewer(spine);
    const run = executor(spine, result({ workspace: STAMP })).run;
    // A normal-risk chain run here without a checkout: its review is recorded directly.
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "b-mid" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", changes([BLOCKING]));
    expect(spine.runs.get(run.id)!.reviewState).toBe("blocked");
    expect(spine.chains.acceptReview(run.id, "known issue, tracked", "lead")).toEqual({ ok: true });
    expect(spine.chains.findings(run.id).map((finding) => finding.fate)).toEqual(["accepted-open"]);
  });
});

describe("the owner's acceptance (slice 3b, D5)", () => {
  const places = { place: () => undefined, botExists: () => true, mode: () => "both" as const };
  const items = (spine: RoutingSpine) => runItems(places, spine.runs.endedRoots(["succeeded", "completed_with_held", "failed", "interrupted"], 0), () => null,
    (run) => spine.chains.ownerAcceptDue(run));

  async function blockedHigh(spine: RoutingSpine) {
    const { run } = executor(spine, result(), { risk: highRisk });
    // Two rounds, all blocking: the chain ends blocked.
    for (let round = 1; round <= 3; round += 1) {
      runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([{ ...BLOCKING, text: `round ${round}` }]));
      if (round === 3) break;
      const rework = spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === round)!;
      runQueued(spine, rework.runId, "builder-bot", result({ summary: `round ${round} fixes` }));
    }
    const work = spine.runs.get(spine.chains.get(run.id)!.workRunId)!;
    expect(work.reviewState).toBe("blocked");
    return { run, work };
  }

  it("makes a high-risk chain that ended blocked a blocking Needs you item with Accept, linking to the run; the lead cannot accept it", async () => {
    const spine = open();
    bindReviewer(spine);
    const { work } = await blockedHigh(spine);
    expect(spine.chains.ownerAcceptDue(work)).toBe(true);
    expect(items(spine)).toEqual([expect.objectContaining({ kind: "result", blocking: true, link: `/?settings=routing#routing-run-${work.id}`,
      run: { runId: work.id, review: "blocked", accept: true } })]);
    expect(spine.chains.acceptReview(work.id, "ship it", "lead lead")).toMatchObject({ ok: false, error: expect.stringContaining("the owner can accept it in Needs you") });
    expect(spine.chains.integrateRefusal(work)).toContain("at high risk only the owner can accept it, in Needs you");
    const report = (JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report;
    expect(report.split("\n")[0]).toContain("(at high risk only the owner can accept it, in Needs you)");
  });

  it("records the owner's acceptance with its reason, marks the open findings accepted-open by the owner, and lets integrate through", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, work } = await blockedHigh(spine);
    expect(spine.chains.ownerAccept(work.id, "  ")).toMatchObject({ ok: false, status: 400 });
    expect(spine.chains.ownerAccept(work.id, "the ledger was checked by hand")).toEqual({ ok: true, chainId: run.id });
    expect(spine.chains.get(run.id)!.accepted).toMatchObject({ reason: "the ledger was checked by hand", by: "owner" });
    const open_ = spine.chains.findings(run.id).filter((finding) => finding.fate === "accepted-open");
    expect(open_.length).toBeGreaterThan(0);
    for (const finding of open_) expect(finding.fateReason).toBe("accepted by the owner: the ledger was checked by hand");
    expect(spine.chains.integrateRefusal(spine.runs.get(work.id)!)).toBeNull();
    expect(spine.chains.ownerAcceptDue(spine.runs.get(work.id)!)).toBe(false);
    // The item stays as a result, no longer waiting on the owner.
    expect(items(spine)).toEqual([expect.objectContaining({ blocking: false, run: { runId: work.id, review: "blocked" } })]);
  });

  it("accepts a pending or unreviewed review too, and refuses a passed one, a run with no review and an unknown run", async () => {
    const spine = open();
    bindReviewer(spine);
    const pending = executor(spine, result(), { risk: highRisk }).run;
    expect(spine.chains.ownerAccept(pending.id, "urgent fix, reviewed in the call")).toMatchObject({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(pending.id)!)).toBeNull();
    const unreviewed = executor(spine, result(), { risk: highRisk }).run;
    cancelSpineRun((await queuedReview(spine, unreviewed.id)).id, "owner", "not now", () => undefined);
    expect(spine.runs.get(unreviewed.id)!.reviewState).toBe("unreviewed");
    expect(items(spine).find((item) => item.run?.runId === unreviewed.id)).toMatchObject({ blocking: true, run: { review: "unreviewed", accept: true } });
    expect(spine.chains.ownerAccept(unreviewed.id, "looked at it myself")).toMatchObject({ ok: true });
    const passed = executor(spine, result(), { risk: highRisk }).run;
    runQueued(spine, (await queuedReview(spine, passed.id)).id, "rev-bot", approve());
    expect(spine.chains.ownerAccept(passed.id, "r")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("passed") });
    expect(spine.chains.ownerAccept(executor(spine, result(), { risk: lowRisk }).run.id, "r")).toMatchObject({ ok: false, status: 409 });
    expect(spine.chains.ownerAccept("01NOSUCHRUN", "r")).toMatchObject({ ok: false, status: 404 });
    // A normal-risk chain that ended blocked is the lead's to accept: no owner item.
    const normal = executor(spine, result({ workspace: STAMP })).run;
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(normal.id);
    // Its review is recorded directly: this test has no checkout to make.
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "b-mid" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: normal.id });
    spine.chains.recordReview({ chainId: normal.id, round: 1, runId: review.id, reviewedRunId: normal.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", changes([BLOCKING]));
    expect(spine.runs.get(normal.id)!.reviewState).toBe("blocked");
    expect(spine.chains.ownerAcceptDue(spine.runs.get(normal.id)!)).toBe(false);
  });
});

describe("the lead's manual QA after a review (slice 3b, D7)", () => {
  it("names the review's state and run when a reviewing role is delegated work about a reviewed run, by related_run or a review workspace at its head", async () => {
    const spine = open();
    bindReviewer(spine);
    const all = roles(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    const reviewed = spine.runs.get(run.id)!;
    expect(manualQaNote(spine, all, "verifier", "lead", reviewed, null))
      .toBe(`Hattera already reviews run ${run.id}'s work: in review (review run ${review.id}). This manual check goes ahead; if it only repeats that review, you need not pay for it twice.`);
    // A review checkout at a reviewed run's stamped head, with no related_run.
    const stamped = executor(spine, result({ workspace: STAMP })).run;
    expect(manualQaNote(spine, all, "verifier", "lead", null, { purpose: "review", baseSha: STAMP.headSha }))
      .toBe(`Hattera already reviews run ${stamped.id}'s work: in review. This manual check goes ahead; if it only repeats that review, you need not pay for it twice.`);
    runQueued(spine, review.id, "rev-bot", approve());
    expect(manualQaNote(spine, all, "verifier", "lead", spine.runs.get(run.id)!, null)).toContain(`review passed (review run ${review.id})`);
    // Not a reviewing role, another lead's runs, another head, or a run never reviewed: no line.
    expect(manualQaNote(spine, all, "builder", "lead", spine.runs.get(run.id)!, null)).toBeNull();
    expect(manualQaNote(spine, all, "verifier", "other-lead", null, { purpose: "review", baseSha: STAMP.headSha })).toBeNull();
    expect(manualQaNote(spine, all, "verifier", "lead", null, { purpose: "review", baseSha: "b".repeat(40) })).toBeNull();
    expect(manualQaNote(spine, all, "verifier", "lead", executor(spine, result(), { risk: lowRisk }).run, null)).toBeNull();
    expect(manualQaNote(spine, all, undefined, "lead", spine.runs.get(run.id)!, null)).toBeNull();
  });
});

describe("restarts", () => {
  it("replays outbox rows without doubling a review or a wake", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-review-chain-"));
    let spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    // The start_review row was never delivered (no handler in this test): a stopped server.
    stopRoutingSpine();
    spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending" });
    const [first, second] = await Promise.all([ensureReview(spine, context(), run.id), reconcileReviews(spine, context())]);
    expect([first.kind, ...second.map((outcome) => outcome.kind)].filter((kind) => kind === "queued")).toHaveLength(1);
    expect(spine.runs.list({ parentRunId: run.id })).toHaveLength(1);
    // A queued review survives the restart and is not started again.
    stopRoutingSpine();
    spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    const review = spine.runs.list({ parentRunId: run.id })[0]!;
    expect(review.status).toBe("queued");
    expect(await reconcileReviews(spine, context())).toEqual([expect.objectContaining({ kind: "nothing" })]);
    runQueued(spine, review.id, "rev-bot", approve());
    // The chain's end and its wake are written once, whatever replays.
    spine.chains.runEnded(spine.runs.get(review.id)!);
    expect(chainEnds(spine)).toHaveLength(1);
  });

  it("ends the chain unreviewed when a restart interrupts its running review", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-review-chain-"));
    let spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    spine.runs.atomic(() => {
      spine.delegations.assign(review.id, "rev-bot", "t-review");
      spine.queue.remove("run", review.id);
    });
    spine.delegations.starting("t-review");
    spine.runs.segments.noteToolCall(review.id, []);
    stopRoutingSpine();
    spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    expect(spine.runs.get(review.id)!.status).toBe("interrupted");
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringContaining("interrupted") });
    // The reconciler's own wake for the review is the chain step's: it wakes nobody.
    expect(payloadOf(spine, `wake:${review.id}`)).toMatchObject({ kind: "chain_step" });
    expect(chainEnds(spine)).toHaveLength(1);
  });
});

describe("the sampled review of low-risk lasting results (D6, 0084)", () => {
  /** A run id the sample draws at `rate`, or one it does not. */
  const idDrawn = (rate: number, drawn: boolean) => Array.from({ length: 200 }, (_, index) => `run-${index}`).find((id) => sampledAt(id, rate) === drawn)!;

  it("draws from the run id alone: the same id always gives the same answer, never at 0, always at 1, near the rate over many ids", () => {
    const ids = Array.from({ length: 2_000 }, (_, index) => `01J${String(index).padStart(8, "0")}`);
    for (const id of ids.slice(0, 50)) {
      expect(samplePoint(id)).toBe(samplePoint(id));
      expect(samplePoint(id)).toBeGreaterThanOrEqual(0);
      expect(samplePoint(id)).toBeLessThan(1);
      expect(sampledAt(id, 0)).toBe(false);
      expect(sampledAt(id, 1)).toBe(true);
    }
    const share = ids.filter((id) => sampledAt(id, 0.1)).length / ids.length;
    expect(share).toBeGreaterThan(0.07);
    expect(share).toBeLessThan(0.13);
    expect([rateText(0.1), rateText(0.25), rateText(0.3), rateText(1), rateText(0)]).toEqual(["1 in 10", "1 in 4", "30% of", "all", "none of the"]);
  });

  it("starts at 1 in 10, kept with the owner's routing settings; refuses a rate that is not a share", () => {
    const spine = open();
    expect(readSampleRate(spine.hdb.db)).toBe(DEFAULT_SAMPLE_RATE);
    expect(DEFAULT_SAMPLE_RATE).toBe(0.1);
    expect(writeSampleRate(spine.hdb.db, 0)).toBe(0);
    for (const bad of [-0.1, 1.5, Number.NaN]) expect(() => writeSampleRate(spine.hdb.db, bad)).toThrow(/share from 0/);
    expect(() => spine.hdb.db.prepare("UPDATE pool_meta SET low_risk_sample_rate = 2 WHERE id = 1").run()).toThrow();
  });

  it("starts a sampled chain on the normal-risk policy for a drawn low-risk lasting result, in settle's transaction, and keeps the decision with its rate", () => {
    const spine = open();
    writeSampleRate(spine.hdb.db, 1);
    const { run, settled } = executor(spine, result({ workspace: STAMP }), { risk: lowRisk });
    expect(run).toMatchObject({ status: "succeeded", reviewState: "pending", sample: { rate: 1, sampled: true } });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", sampled: true, risk: "low", rounds: DOING_ASSURANCE.normal.rounds,
      diversity: DOING_ASSURANCE.normal.diversity, lasting: true, round: 1 });
    expect(payloadOf(spine, `start_review:${run.id}:1`)).toEqual({ chainId: run.id, reviewedRunId: run.id, round: 1 });
    // It holds the lead's wake and the integrate gate like any chain.
    expect(payloadOf(spine, `wake:${run.id}`)).toMatchObject({ chain: "pending" });
    expect(settled?.reply).toContain("sampled for review, as all low-risk results that left a change are");
    expect(spine.chains.integrateRefusal(run)).toMatch(/review is pending.*accept it with accept_review/);
  });

  it("at rate 0 never samples, and records that it decided; a result with no lasting change gets no decision", () => {
    const spine = open();
    writeSampleRate(spine.hdb.db, 0);
    const low = executor(spine, result({ workspace: STAMP }), { risk: lowRisk }).run;
    expect(low).toMatchObject({ reviewState: "none", sample: { rate: 0, sampled: false } });
    expect(spine.chains.get(low.id)).toBeNull();
    writeSampleRate(spine.hdb.db, 1);
    // Not lasting, or not low: no sampling decision at all.
    expect(executor(spine, result(), { risk: lowRisk }).run.sample).toBeNull();
    expect(executor(spine, result({ workspace: STAMP })).run).toMatchObject({ sample: null, reviewState: "pending" });
    expect(spine.chains.get(executor(spine, result({ workspace: STAMP })).run.id)!.sampled).toBe(false);
  });

  it("never draws again: a second settle, or a rate changed since, keeps the decision taken", () => {
    const spine = open();
    writeSampleRate(spine.hdb.db, 0);
    const { run } = executor(spine, result({ workspace: STAMP }), { risk: lowRisk });
    writeSampleRate(spine.hdb.db, 1);
    // What a replayed settle after a restart does: the decision is read back.
    expect(spine.chains.startFor(spine.runs.get(run.id)!)).toBeNull();
    expect(spine.runs.get(run.id)!.sample).toEqual({ rate: 0, sampled: false });
    expect(spine.runs.recordSample(run.id, { rate: 1, sampled: true })).toEqual({ rate: 0, sampled: false });
    expect(spine.chains.get(run.id)).toBeNull();
  });

  it("decides from the run id against the rate in force, so the same run is drawn the same way at the same rate", () => {
    const spine = open();
    writeSampleRate(spine.hdb.db, 0.5);
    const runs = Array.from({ length: 12 }, () => executor(spine, result({ workspace: STAMP }), { risk: lowRisk }).run);
    for (const run of runs) {
      expect(run.sample).toEqual({ rate: 0.5, sampled: sampledAt(run.id, 0.5) });
      expect(spine.chains.get(run.id) !== null).toBe(sampledAt(run.id, 0.5));
    }
    expect(idDrawn(0.5, true)).not.toBe(idDrawn(0.5, false));
  });
});
