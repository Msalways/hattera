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
import { afterEach, describe, expect, it, vi } from "vitest";

import { DOING_ASSURANCE, UNCHECKED_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type Level, type ModelIdentity, type RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { runItems } from "../needs-you/runs.ts";
import { reviewDue } from "./assurance.ts";
import { PARENT_CANCELLED } from "./cancel.ts";
import { checkRedo, holdsLeadWake, parseSubmittedResult, routeSelection, type DelegatedResult, type DelegateRequest } from "./delegate.ts";
import { outcomeClassOf, REVIEW_BLOCKED_CLASS } from "./failures.ts";
import { notKnown } from "./model-identity.ts";
import { workSoFar } from "./work-so-far.ts";
import { routeRework } from "./rework-route.ts";
import { briefBreaking, LEAD_READS_MS, LINEAGE_MAX, OWNER_WAITS, poolNeedsOwner, REVIEWER_UNUSABLE, reviewBundle, reviewPick, reviewRoleOf, type ChainEndWake, type ReviewChain } from "./review-chain.ts";
import { bindingEffects, reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { createDelegateInternal, noReviewerNote, queuedRunCandidates, settleUnservable, type KnowledgeEnvelopeInput } from "./delegate-internal.ts";
import { buildEnvelope, OWNER_RULES_HEADER } from "../knowledge/envelope.ts";
import { STANDING_RULE } from "../knowledge/predicates.ts";
import { createKnowledgeStore } from "../knowledge/store.ts";
import { migration0085ReviewWaitingReason } from "../hdb/migrations/0085_review_waiting_reason.ts";
import { migration0088FindingBreaks } from "../hdb/migrations/0088_finding_breaks.ts";
import { usableRoleBots } from "./role-target.ts";
import { RoleEditError } from "./roles.ts";
import { ensureReview, reconcileReviews, type ReviewStartContext } from "./review-start.ts";
import { manualQaNote, settledForRedo } from "./delegate-internal.ts";
import { matchOutcome, readMatchFacts } from "./match-record.ts";
import { NEEDS_YOU_REVIEW_WAITS, type NeedsYouReviewItem } from "../../shared/api/needs-you.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import { listRunsText } from "./run-tools.ts";
import { DEFAULT_SAMPLE_RATE, rateText, readSampleRate, samplePoint, sampledAt, writeSampleRate } from "./sampling.ts";
import type { RunRisk } from "./risk.ts";
import type { Run } from "./runs.ts";
import { cancelSpineRequest, cancelSpineRun, settleDelegatedRun, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

// The chain's mechanics, with every model known. What an unknown one leads to
// is independent-review.test.ts's.
/** The one identity of a model, known: each id here is a model of its own. */
const known = (id: string): ModelIdentity => ({ known: true, maker: `maker-${id.split("-")[0]}`, id, name: id, base: id, released: null, source: "engine-listing" });
/** A run's turn starts, and its engine reports the model asked for. */
function starting(spine: RoutingSpine, threadId: string): void {
  spine.delegations.starting(threadId);
  const { id } = spine.hdb.db.prepare("SELECT id FROM runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(threadId) as { id: string };
  const run = spine.runs.get(id)!;
  if (run.status === "running") spine.runs.recordActual(id, { actualModel: run.requested.model, actualSource: "engine_reported" }, known(run.requested.model));
}

afterEach(() => stopRoutingSpine());

const TIERS = ["economy", "standard", "premium"];
const NOW = 1_800_000_000_000;

function entry(instanceId: string, model: string, vendor: string | null, tier: string): FixtureEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, identity: known(model), status: "in_pool", place: "host",
    addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
  };
}

function capability(instanceId: string): EngineCapability {
  return {
    instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
    effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
    contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
  };
}

function world(entries: FixtureEntry[]): RouterWorld {
  return {
    pool: poolOf(entries),
    engines: [...new Set(entries.map((found) => found.instanceId))].map(capability),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
    quota: UNKNOWN_HEADROOM,
    now: NOW,
  };
}

const FULL_POOL = [entry("acct-a", "alpha-1", "vendor-a", "standard"), entry("acct-b", "beta-1", "vendor-b", "standard"),
  entry("acct-a", "alpha-2", "vendor-a", "premium"), entry("acct-b", "beta-2", "vendor-b", "premium"), entry("acct-b", "beta-0", "vendor-b", "economy")];

const verifier = (overrides: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId: "verifier", writerClass: "reader", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: UNCHECKED_ASSURANCE,
  diversity: [], required: {}, bots: ["rev-bot"], botsSource: "owner", source: "seed", updatedAt: 1, ...overrides,
});

function open(now?: () => number): RoutingSpine {
  return startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-review-chain-")), appVersion: "9.9.9", ...(now ? { now } : {}) });
}

const roles = (spine: RoutingSpine) => spine.roles.list({ chiefBotIds: [] });
function bindReviewer(spine: RoutingSpine, roleId = "verifier", bots = ["rev-bot"]): void {
  spine.roles.patchRoles([{ roleId, bots }], { botExists: () => true });
}
/** `refused`: bots the requester may not reach (gone, hidden, another
 * section), by bot id, as the runtime's peerHandoffRefusal says. */
const context = (entries = FULL_POOL, refused: Record<string, string> = {}, gone: readonly string[] = []): ReviewStartContext => ({ world: () => world(entries), roles,
  refusal: () => (botId) => refused[botId] ?? null, botExists: (botId) => !gone.includes(botId) });

const STAMP = { workspaceId: "ws-1", purpose: "slice" as const, branch: "hattera/parser", headSha: "a".repeat(40), diff: { files: 2, added: 10, removed: 1 } };
function result(overrides: Partial<DelegatedResult> = {}): DelegatedResult {
  return { status: "done", summary: "fixed the parser", artifacts: ["src/parser.ts"], openQuestions: [], proposedSplit: [], ...overrides };
}
const highRisk: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };
const lowRisk: RunRisk = { level: "low", source: "lead", reason: "a typo", raisedAt: null, area: null };
const REQUEST: DelegateRequest = { title: "Fix the parser", brief: { goal: "Make the parser accept trailing commas", doneCheck: "the parser tests pass" } };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };

/** A kept decision that hands work out at `level`. */
function decidedAt(spine: RoutingSpine, level: Level): string {
  return spine.routeDecisions.record({ roleId: "builder", requestedBy: { kind: "lead", botId: "lead" }, profile: {}, constraints: {}, policy: {}, poolVersion: 1, quotaSnapshotAt: null,
    candidates: [], excluded: [], level, chosen: { instanceId: "acct-a", model: "alpha-1", variant: "", vendor: null, level }, chosenBy: "router-top", reason: null, why: null, concerns: [], decidedAt: 1 } as never).id;
}

let threads = 0;
/** A delegated run of the lead's that runs and submits `submitted`, then
 * settles as the runtime settles it. */
function executor(spine: RoutingSpine, submitted: DelegatedResult, options: { risk?: RunRisk; wakeEach?: boolean; lead?: string; leadThread?: string; request?: DelegateRequest; previousRunId?: string; level?: Level; alsoBy?: string } = {}) {
  const threadId = `t-exec-${++threads}`;
  const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"],
    requester: { botId: options.lead ?? "lead", threadId: options.leadThread ?? "t-lead" }, request: { ...(options.request ?? REQUEST), ...(options.wakeEach ? { wake: "each" as const } : {}) },
    ...(options.risk ? { risk: options.risk } : {}), ...(options.previousRunId ? { previousRunId: options.previousRunId } : {}),
    ...(options.level ? { routeDecisionId: decidedAt(spine, options.level) } : {}) });
  starting(spine, threadId);
  // As a run hands in: who made the work stands in its stamp, and is recorded
  // only once its turn is over (commit-makers.ts).
  const handed: DelegatedResult = submitted.workspace && submitted.workspace.purpose !== "review"
    ? { ...submitted, workspace: { ...submitted.workspace, makers: [`run:${run.id}`, ...(options.alsoBy ? [`run:${options.alsoBy}` as const] : [])] } } : submitted;
  expect(spine.delegations.submit(threadId, "builder-bot", handed).ok).toBe(true);
  const settled = settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
  if (submitted.workspace) {
    // The stamp's one commit, recorded as the run's (commit-makers.ts).
    const { workspaceId, headSha } = submitted.workspace;
    const { commits } = spine.workspaces;
    const began = commits.last(workspaceId)?.id ?? 0;
    commits.put({ id: workspaceId, projectId: "p1", componentId: "web" }, [], { head: headSha, defaults: [], uncommitted: null, leftBy: [], heads: [] }, { began, made: [{ sha: headSha, patch: null, makers: [`run:${run.id}`] }, ...(options.alsoBy ? [{ sha: "c".repeat(40), patch: null, makers: [`run:${options.alsoBy}` as const] }] : [])] });
    commits.setWork(run.id, { base: "b".repeat(40), head: headSha, commits: [headSha, ...(options.alsoBy ? ["c".repeat(40)] : [])] });
  }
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
  starting(spine, threadId);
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
    spine.roles.patchRoles([{ roleId: "builder", writerClass: "reader" }], { botExists: () => true });
    expect(spine.roles.versions("builder").at(-1)!.assurance).toEqual(UNCHECKED_ASSURANCE);
    expect(spine.runs.get(before.id)!.assurance).toEqual(DOING_ASSURANCE);
    expect(spine.chains.get(before.id)?.state).toBe("pending");
    const after = executor(spine, result({ workspace: STAMP })).run;
    expect(after.assurance).toEqual(UNCHECKED_ASSURANCE);
    expect(spine.chains.get(after.id)).toBeNull();
    // A chain step or a redo freezes nothing of its own: the root's holds.
    expect(spine.runs.retryWith(after.id, { requested: { instanceId: "acct-a", model: "alpha-1" }, selectionSource: "lead" }).assurance).toBeNull();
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
    const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST });
    starting(spine, threadId);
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

describe("the reviewer's model: at the work's level or above, and among those another than the work's where there is one", () => {
  const reviewed = { instanceId: "acct-a", model: "alpha-1", vendor: "vendor-a" };
  /** The work's one maker, on this model. An id's first word is its maker. */
  const madeBy = ({ instanceId, model, vendor }: typeof reviewed) => [{ runId: "work", botId: "builder-bot", requested: { instanceId, model }, turns: [{ instanceId, model, identity: known(model) }], vendor }];
  interface Options { risk?: "normal" | "high"; diversity?: "preferred" | "required"; model?: typeof reviewed; level?: Level; failed?: { instanceId: string; model: string }[] }
  const pick = (entries: FixtureEntry[], options: Options = {}, at: Partial<RouterWorld> = {}) =>
    reviewPick({ ...world(entries), ...at }, verifier(), { risk: options.risk ?? "normal", level: options.level ?? "normal", diversity: options.diversity ?? "preferred", makers: madeBy(options.model ?? reviewed), ...(options.failed ? { failed: options.failed } : {}) });
  const chosen = (picked: ReturnType<typeof pick>) => (picked.ok ? `${picked.decision.chosen.instanceId}/${picked.decision.chosen.model}` : picked.reason);

  it("takes another maker's model in the level of the work", () => {
    expect(pick(FULL_POOL)).toMatchObject({ ok: true, diversity: { step: 1, met: true }, decision: { level: "normal", chosen: { instanceId: "acct-b", model: "beta-1", level: "normal" }, chosenBy: "router-top",
      why: "It reviews work that was normal. Another maker's model takes it, for a second opinion." } });
  });

  it("another maker's above before one of the same maker beside the work; then the same maker's; the maker of a model, not the account it runs on", () => {
    const same = entry("acct-a", "alpha-9", "vendor-a", "standard");
    expect(chosen(pick([entry("acct-a", "alpha-1", "vendor-a", "standard"), same, entry("acct-b", "beta-2", "vendor-b", "premium")]))).toBe("acct-b/beta-2");
    expect(pick([entry("acct-a", "alpha-1", "vendor-a", "standard"), same])).toMatchObject({ decision: { chosen: { model: "alpha-9" } }, diversity: { step: 2, note: "another model; no other maker's can" } });
    // The other account serves the same maker's models; a third one another's.
    expect(chosen(pick([entry("acct-a", "alpha-1", "vendor-a", "standard"), entry("acct-b", "alpha-9", "vendor-b", "standard"), entry("acct-a", "gamma-1", "vendor-a", "standard")]))).toBe("acct-a/gamma-1");
  });

  it("the level is the work's: hard work is reviewed in hard, by the model that did it before a weaker one of another maker", () => {
    expect(chosen(pick(FULL_POOL, { level: "hard" }))).toBe("acct-b/beta-2");
    const same = pick([entry("acct-a", "alpha-1", "vendor-a", "premium"), entry("acct-b", "beta-1", "vendor-b", "standard")], { level: "hard" });
    expect(same).toMatchObject({ ok: true, diversity: { step: 4, met: false }, decision: { level: "hard", chosen: { model: "alpha-1", level: "hard" }, concerns: [], why: "It reviews work that was hard. No other model can, so the model that did the work checks it, on another bot in a chat of its own.",
      excluded: [expect.objectContaining({ key: expect.objectContaining({ model: "beta-1" }), code: "too-easy" })] } });
  });

  it("never below normal: easy work is reviewed in normal or above", () => {
    const pool = [entry("acct-a", "alpha-1", "vendor-a", "standard"), entry("acct-b", "beta-0", "vendor-b", "economy")];
    for (const level of ["easy", "very_easy"] as const) expect(chosen(pick(pool, { level }))).toBe("acct-a/alpha-1");
  });

  it("a level nothing can do reads as the nearest above, else the nearest below; one whose models are only at their limit does not", () => {
    const refusing = (...accounts: string[]): Partial<RouterWorld> => ({ quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...(accounts.includes(key.instanceId) ? { refusal: { reason: "limit" as const, until: null } } : {}) }), snapshotAt: () => null } });
    const pool = [entry("acct-a", "alpha-1", "vendor-a", "standard"), entry("acct-b", "beta-2", "vendor-b", "premium")];
    expect(chosen(pick([pool[0]!], { level: "hard" }))).toBe("acct-a/alpha-1");
    // Signed out: only the owner brings it back, so the level has nothing.
    const signedOut = { engines: [capability("acct-a"), { ...capability("acct-b"), state: "signed-out" as const }] };
    expect(pick(pool, { level: "hard" }, signedOut)).toMatchObject({ ok: true, decision: { level: "normal", chosen: { model: "alpha-1" }, why: expect.stringContaining("Nothing in hard or above can do it, so it looks in normal.") } });
    // At its limit: the check waits for it.
    expect(pick(pool, { level: "hard" }, refusing("acct-b"))).toMatchObject({ ok: false, reason: "no_model", passing: true });
    expect(chosen(pick([...pool, entry("acct-c", "gamma-3", "vendor-c", "extra_hard")], { level: "hard" }, refusing("acct-b")))).toBe("acct-c/gamma-3");
  });

  it("high-risk work: in hard or above, else normal, never lower, and the refusal says when the limit ends", () => {
    expect(chosen(pick(FULL_POOL, { risk: "high", diversity: "required" }))).toBe("acct-b/beta-2");
    const maker = { ...reviewed, model: "alpha-2" };
    const pool = [entry("acct-a", "alpha-2", "vendor-a", "premium"), entry("acct-b", "beta-1", "vendor-b", "standard"), entry("acct-c", "gamma-0", "vendor-c", "economy")];
    expect(chosen(pick(pool, { risk: "high", level: "hard", model: maker }))).toBe("acct-a/alpha-2");
    expect(chosen(pick(pool.slice(1), { risk: "high", level: "hard", model: maker }))).toBe("acct-b/beta-1");
    const until = world(pool).now + 3_600_000;
    const refused = pick(pool, { risk: "high", level: "hard", model: maker }, { quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...(key.instanceId === "acct-c" ? {} : { refusal: { reason: "limit" as const, until } }) }), snapshotAt: () => null } });
    expect(refused).toMatchObject({ ok: false, passing: true });
    if (refused.ok) throw new Error("a reviewer was found");
    expect(refused.error).toContain(`(too-easy). The first limit ends at ${new Date(until).toISOString()}.`);
    // The chain's lead reads it: ids, no names.
    for (const name of ["acct-", "alpha", "beta", "gamma", "vendor"]) expect(refused.error).not.toContain(name);
  });

  it("of the same level: another maker's, another, one not known to be another, then the one that did the work, in whatever program or account it runs", () => {
    const own = entry("acct-a", "alpha-1", "vendor-a", "standard");
    const elsewhere = { ...entry("acct-b", "short", "vendor-b", "standard"), identity: known("alpha-1") };
    const unknown = { ...entry("acct-b", "beta-1", "vendor-b", "standard"), identity: notKnown("maker-unknown") };
    const another = entry("acct-a", "alpha-9", "vendor-a", "standard");
    const maker = entry("acct-c", "gamma-1", "vendor-c", "standard");
    expect([[own, elsewhere, unknown, another, maker], [own, elsewhere, unknown, another], [own, elsewhere, unknown], [own, elsewhere]].map((pool) => {
      const picked = pick(pool, { diversity: "required" });
      return [chosen(picked), picked.ok && picked.diversity.step, picked.ok && picked.diversity.met];
    })).toEqual([["acct-c/gamma-1", 1, true], ["acct-a/alpha-9", 2, true], ["acct-b/beta-1", 4, false], ["acct-a/alpha-1", 4, false]]);
  });

  it("an older version reviews only while its newer one cannot", () => {
    const older = { ...entry("acct-b", "beta-0", "vendor-b", "standard"), olderThan: { instanceId: "acct-b", model: "beta-1", variant: "" } };
    const newer = entry("acct-b", "beta-1", "vendor-b", "standard");
    const same = entry("acct-a", "alpha-9", "vendor-a", "standard");
    const maker = { instanceId: "acct-b", model: "beta-1", vendor: "vendor-b" };
    // The newer one did the work: another model beside it comes first.
    expect(chosen(pick([newer, older, same], { model: maker }))).toBe("acct-a/alpha-9");
    expect(chosen(pick([newer, older], { model: maker }))).toBe("acct-b/beta-1");
    const last = pick([{ ...newer, available: false }, older], { model: maker });
    expect(last).toMatchObject({ ok: true, decision: { chosen: { model: "beta-0" }, why: expect.stringContaining("Only an older version can run now.") } });
  });

  it("one whose review of this round failed is asked again only when no other is left", () => {
    const failed = [{ instanceId: "acct-b", model: "beta-1" }];
    expect(chosen(pick([...FULL_POOL.slice(0, 2), entry("acct-a", "alpha-9", "vendor-a", "standard")], { failed }))).toBe("acct-a/alpha-9");
    expect(chosen(pick(FULL_POOL.slice(0, 2), { failed }))).toBe("acct-a/alpha-1");
    expect(chosen(pick([FULL_POOL[1]!], { failed }))).toBe("acct-b/beta-1");
  });

  it("a model that stands in no level reviews only while no level holds a model", () => {
    const loose = { ...entry("acct-b", "beta-1", "vendor-b", "standard"), tier: null };
    expect(chosen(pick([entry("acct-a", "alpha-1", "vendor-a", "standard"), loose]))).toBe("acct-a/alpha-1");
    expect(pick([loose])).toMatchObject({ ok: true, decision: { chosen: { model: "beta-1", level: null }, concerns: ["fallback"] } });
    // The placed one is at its limit: the check waits for it.
    const limited = pick([entry("acct-a", "alpha-1", "vendor-a", "standard"), loose], {}, { quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key),
      ...(key.instanceId === "acct-a" ? { refusal: { reason: "limit" as const, until: null } } : {}) }), snapshotAt: () => null } });
    expect(limited).toMatchObject({ ok: false, passing: true });
  });

  it("never takes the lead's reserved quota share: an account kept for the lead is no candidate", () => {
    const pool = FULL_POOL.filter((found) => found.model !== "alpha-2");
    const picked = pick(pool, {}, { quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key),
      ...(key.instanceId === "acct-b" ? { refusal: { reason: "lead-reserve" as const, until: null } } : {}) }), snapshotAt: () => null } });
    // The share is never bought for the review: the model that did the work does it.
    expect(chosen(picked)).toBe("acct-a/alpha-1");
  });

  it("is keyed to the model the reviewed run actually ran, not its role or its request", () => {
    // The run asked for alpha-1 but its engine ran beta-1.
    expect(chosen(pick(FULL_POOL, { model: { instanceId: "acct-b", model: "beta-1", vendor: "vendor-b" } }))).toBe("acct-a/alpha-1");
  });

  it("goes to the verifier role only: a designer never reviews, bound or not (reviewer lookup 4.1, S5)", () => {
    const designer = verifier({ roleId: "designer", bots: ["d-bot"] });
    expect(reviewRoleOf([designer, verifier()])?.roleId).toBe("verifier");
    // The verifier with no bot is still the reviewing role: the chain waits
    // for one of its bots; the bound designer never reviews.
    expect(reviewRoleOf([designer, verifier({ bots: [] })])?.roleId).toBe("verifier");
    expect(reviewRoleOf([designer])).toBeNull();
    expect(reviewRoleOf([verifier({ writerClass: "writer" })])).toBeNull();
  });
});

describe("starting the review", () => {
  it("leaves the chain pending with its reason, rechecking, and tells the lead once for the chain when no reviewer is bound; a role change picks it up", async () => {
    const spine = open();
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waiting: expect.stringContaining("no reviewer"), waitingReason: "no_reviewer" });
    expect(spine.runs.get(run.id)!.reviewState).toBe("pending");
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    // The once-per-install owner notice is retired: Needs you derives a
    // blocking item from the chain instead (review-waiting tests below).
    expect(outbox(spine).filter((row) => row.kind === "notify_owner")).toEqual([]);
    const leadNotices = outbox(spine).filter((row) => row.key.startsWith("review_waiting:"));
    expect(leadNotices.map((row) => [row.key, row.kind, row.target])).toEqual([[`review_waiting:no_reviewer:${run.id}`, "wake_requester", "lead"]]);
    expect(JSON.parse(leadNotices[0]!.payload_json)).toMatchObject({ kind: "review_waiting", chainId: run.id, runId: run.id, executorRunId: run.id, reason: "no_reviewer",
      text: expect.stringContaining("The owner was asked in Needs you") });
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
    expect(review).toMatchObject({ status: "queued", roleId: "verifier", parentRunId: run.id, rootRunId: run.id, threadId: null, requested: { instanceId: "acct-b", model: "beta-2" },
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

  it("waits, and rechecks, when no model can review now: a wait only the owner can end, so a blocking item and the lead told once, no once-per-install notice", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context([]), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no model can review now") });
    expect(await ensureReview(spine, context([]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.waitingReason).toBe("no_model");
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    expect(outbox(spine).filter((row) => row.kind === "notify_owner")).toEqual([]);
    expect(outbox(spine).filter((row) => row.key.startsWith("review_waiting:")).map((row) => row.key)).toEqual([`review_waiting:no_model:${run.id}`]);
    expect(payloadOf(spine, `review_waiting:no_model:${run.id}`)).toMatchObject({ kind: "review_waiting", reason: "no_model", text: expect.stringContaining("no model in the pool") });
    const items = () => spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["lead", "rev-bot", "qa-bot"], refusal: () => () => null })
      .map(reviewWaitingItem).filter((item) => item !== null) as NeedsYouReviewItem[];
    // The same derived item, generic over the owner's waits: no Bind, the pool is the remedy.
    expect(items()).toEqual([expect.objectContaining({ id: "reviews:no_model", blocking: true,
      review: expect.objectContaining({ reason: "no_model", remedy: "pool", held: 1, chains: 1, ahead: 0, bots: [] }) })]);
    await queuedReview(spine, run.id);
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(0);
    expect(items()).toEqual([]);
  });

  it("waits model_unavailable, not on the owner, when the pool's models are out for a cause that ends on its own (quota, sign-in, an engine down)", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const out = FULL_POOL.map((found) => ({ ...found, available: false, unavailableReason: "the engine does not offer it now" }));
    expect(await ensureReview(spine, context(out), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no model can review now") });
    expect(spine.chains.get(run.id)!.waitingReason).toBe("model_unavailable");
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    expect(outbox(spine).filter((row) => row.key.startsWith("review_waiting:"))).toEqual([]);
    expect(spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["lead", "rev-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter(Boolean)).toEqual([]);
  });

  it("asks the owner only when no model was left out for a cause that ends on its own", () => {
    const quota = { key: { instanceId: "acct-a", model: "alpha-1", variant: "" }, vendor: "vendor-a", level: "normal" as const, code: "quota-limited" as const, detail: "" };
    const tool = { ...quota, code: "tool-scope" as const };
    expect(poolNeedsOwner([])).toBe(true);
    expect(poolNeedsOwner([tool])).toBe(true);
    expect(poolNeedsOwner([{ ...quota, code: "needs-yes" }])).toBe(true);
    expect(poolNeedsOwner([quota, tool])).toBe(false);
  });

  it("leaves a lead that no longer exists out of the item: its chains end, they are not held", async () => {
    const spine = open();
    const { run } = executor(spine, result(), { risk: highRisk });
    await ensureReview(spine, context(), run.id);
    expect(spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["qa-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter(Boolean)).toEqual([]);
    expect(await reconcileReviews(spine, context(FULL_POOL, {}, ["lead"]))).toEqual([expect.objectContaining({ kind: "ended" })]);
  });

  it("offers the owner an item for every wait only the owner can end, and only those", () => {
    expect([...OWNER_WAITS].sort()).toEqual([...NEEDS_YOU_REVIEW_WAITS].sort());
  });

  it("puts the diff in the bundle, bounded, and says how it was cut", () => {
    const chain = { id: "c", round: 2, rounds: 2 } as ReviewChain;
    const work = { id: "w", risk: highRisk, brief: { title: "T", brief: REQUEST.brief }, result: result({ workspace: STAMP }), workspaceId: "ws-1" } as unknown as Run;
    const text = reviewBundle({ chain, work, diff: { mergeBase: "b".repeat(40), totals: STAMP.diff, text: "+ a line", truncated: true }, checkout: { workspaceId: "ws-r", sha: STAMP.headSha }, reviewRole: "verifier",
      earlier: [{ id: "f1", chainId: "c", reviewRunId: "r", reviewedRunId: "w0", round: 1, severity: "blocking", reviewerSeverity: "blocking", text: "wrong", evidence: "x:1", repeats: null,
        breaks: null, breaksVerified: false, forLead: null, fate: "open", fateReason: null, createdAt: 1, response: "disputed", responseEvidence: "test y passes", responseRunId: "w", givenRunId: null }] });
    expect(text).toContain("cut at 40000 bytes; read the rest with git diff bbbbbbbbbbbb");
    // A4: the checkout is a clone of the reviewer's own to run tools in,
    // thrown away at the end, HEAD kept detached at the reviewed commit; it
    // is not called read-only.
    expect(text).toContain("Your working folder is a checkout of aaaaaaaaaaaa");
    expect(text).toContain("thrown away when your review ends");
    expect(text).toContain("It is a clone of its own");
    expect(text).toContain("Keep HEAD detached at aaaaaaaaaaaa");
    expect(text).toContain("An approve is refused while any tracked file differs from how the checkout left it, or a new untracked file is there");
    expect(text).toContain("Files the repository's own .gitignore files or the owner's global excludes file ignore are not checked.");
    expect(text).toContain("Large files kept with Git LFS are pointer files in this copy and their contents are not available, so tests that need them cannot run here.");
    expect(text).not.toMatch(/read-only/);
    expect(text).toContain("round 2 of at most 3");
    expect(text).toContain("[f1] blocking: wrong (evidence: x:1) -> rework: disputed (evidence: test y passes)");
    // Lines whose ending alone changed are left out, and the reviewer is told.
    const endings = reviewBundle({ chain, work, diff: { mergeBase: "b".repeat(40), totals: STAMP.diff, text: "+ a line", truncated: true, lineEndings: ["a.txt", "b.txt"] }, checkout: null, reviewRole: "verifier", earlier: [] });
    expect(endings).toContain("read the rest with git diff --ignore-cr-at-eol bbbbbbbbbbbb");
    expect(endings).toContain("Line endings changed as well, which the diff leaves out: a.txt, b.txt.");
    expect(text).not.toContain("Line endings");
  });
});

describe("findings and their evidence", () => {
  it("takes a verdict and findings from a review run only, each finding with its evidence", () => {
    const base = { status: "done", summary: "s" };
    expect(parseSubmittedResult({ ...base, verdict: "approve" })).toMatchObject({ ok: false, error: "verdict and findings are a review run's only" });
    expect(parseSubmittedResult({ ...base, findingResponses: [] }, "review")).toMatchObject({ ok: false, error: "finding_responses are a rework run's only" });
    expect(parseSubmittedResult(base, "review")).toMatchObject({ ok: false, error: expect.stringContaining("verdict is approve or changes") });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [{ severity: "blocking", text: "t", breaks: "none" }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("evidence") });
    // A1: every finding says which brief line it breaks, or none; leaving it out is refused like a missing evidence.
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [BLOCKING] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("each finding needs breaks") });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [{ ...BLOCKING, breaks: "  " }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("each finding needs breaks") });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [{ ...BLOCKING, breaks: "None" }] }, "review")).toMatchObject({ ok: true, value: { review: { verdict: "changes", findings: [{ ...BLOCKING, breaks: null }] } } });
    expect(parseSubmittedResult({ ...base, verdict: "changes", findings: [{ ...BLOCKING, breaks: " accept trailing commas " }] }, "review"))
      .toMatchObject({ ok: true, value: { review: { findings: [{ ...BLOCKING, breaks: "accept trailing commas" }] } } });
    // breaks_fixed: a known break answered fixed, each with its evidence; a review run's only.
    expect(parseSubmittedResult({ ...base, verdict: "approve", breaksFixed: [{ findingId: "f1" }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("breaks_fixed entry") });
    expect(parseSubmittedResult({ ...base, verdict: "approve", breaksFixed: [{ findingId: "f1", evidence: "e" }, { findingId: "f1", evidence: "e" }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("twice") });
    expect(parseSubmittedResult({ ...base, verdict: "approve", breaksFixed: [{ findingId: "f1", evidence: "test x passes" }] }, "review"))
      .toMatchObject({ ok: true, value: { review: { breaksFixed: [{ findingId: "f1", evidence: "test x passes" }] } } });
    expect(parseSubmittedResult({ ...base, breaksFixed: [] })).toMatchObject({ ok: false, error: "verdict and findings are a review run's only" });
    // An approve that carries a blocking finding is taken: the chain's end follows the findings, not the word.
    expect(parseSubmittedResult({ ...base, verdict: "approve", findings: [{ ...BLOCKING, breaks: "none" }] }, "review")).toMatchObject({ ok: true, value: { review: { verdict: "approve" } } });
  });

  it("refuses a rework's dispute without evidence (a test, a trace or a quote)", () => {
    const base = { status: "done", summary: "s" };
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "disputed", evidence: " " }] }, "rework"))
      .toMatchObject({ ok: false, error: expect.stringContaining("the dispute of finding f1 has no evidence") });
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "fixed" }] }, "rework")).toMatchObject({ ok: true, value: { findingResponses: [{ findingId: "f1", response: "fixed", evidence: "" }] } });
    expect(parseSubmittedResult({ ...base, findingResponses: [{ findingId: "f1", response: "fixed" }] })).toMatchObject({ ok: false });
  });
});

describe("a recheck, and how often one job is checked", () => {
  type Found = NonNullable<DelegatedResult["review"]>["findings"][number];
  const FAULT: Found = { severity: "blocking", text: "a race between two saves", evidence: "src/save.ts:4", breaks: null };
  const OUTSIDE: Found = { severity: "blocking", text: "an old file is never closed", evidence: "src/old.ts:9", breaks: null, forLead: "outside" };
  const SETTLED = { open: "Which save wins", decided: "The later one", example: "Two saves in one second keep the second" };
  /** A check of the chain, with these findings: what it was given to read. */
  const check = async (spine: RoutingSpine, chainId: string, findings: Found[]): Promise<string> => {
    const review = await queuedReview(spine, chainId);
    const text = queuedRequest(spine, review.id)!.chain!.text!;
    runQueued(spine, review.id, "rev-bot", findings.length ? changes(findings) : approve());
    return text;
  };
  const reworks = (spine: RoutingSpine, chainId: string) => spine.chains.steps(chainId).filter((step) => step.step === "rework");
  const rework = (spine: RoutingSpine, chainId: string): string => {
    const { runId } = reworks(spine, chainId).at(-1)!;
    const text = queuedRequest(spine, runId)!.chain!.text!;
    runQueued(spine, runId, "builder-bot", result({ summary: "another try" }));
    return text;
  };
  const start = (rounds?: number, previousRunId?: string, spine = open()) => {
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, ...(previousRunId ? { previousRunId } : {}) });
    if (rounds !== undefined) spine.hdb.db.prepare("UPDATE review_chains SET rounds = ? WHERE id = ?").run(rounds, run.id);
    return { spine, run };
  };
  const reportOf = (spine: RoutingSpine) => (JSON.parse(chainEnds(spine).at(-1)!.payload_json) as ChainEndWake).report;

  it("reads all of the work the first time, and after that whether each finding is gone and what the fix broke", async () => {
    const { spine, run } = start();
    expect(await check(spine, run.id, [FAULT])).not.toContain("This is a recheck");
    rework(spine, run.id);
    const again = await check(spine, run.id, []);
    expect(again).toContain("This is a recheck: the review before yours judged the result given below. Say for each finding below whether it is gone");
    // Work with no commits: the two results show what changed.
    expect(again).toContain("Summary: another try");
    expect(again).toContain("Summary: fixed the parser");
    expect(again).toContain("gets for_lead outside");
    expect(again).toContain(FAULT.text);
    expect(spine.chains.get(run.id)!.state).toBe("passed");
  });

  it("leaves what a recheck noticed beside the fix to the lead: it is not lost, and it costs no round", async () => {
    const { spine, run } = start();
    await check(spine, run.id, [FAULT]);
    rework(spine, run.id);
    await check(spine, run.id, [OUTSIDE]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked", round: 2, endReason: expect.stringContaining("beside what the recheck was for") });
    expect(reworks(spine, run.id)).toHaveLength(1);
    expect(reportOf(spine)).toContain("there before the last change, and beside what this recheck was for");
    expect(reportOf(spine)).toContain(OUTSIDE.text);
    // What a redo of it is checked for first.
    const next = start(undefined, run.id, spine);
    const text = await check(spine, next.run.id, []);
    expect(text).toContain("Other findings the check before left open");
    expect(text).toContain(OUTSIDE.text);
    expect(text).not.toContain(FAULT.text);
  });

  it("sends the worker back for what still fails alone, and tells the lead of the rest once that is right", async () => {
    const { spine, run } = start();
    await check(spine, run.id, [FAULT]);
    rework(spine, run.id);
    const [first] = spine.chains.findings(run.id);
    await check(spine, run.id, [{ ...FAULT, repeats: first!.id }, OUTSIDE]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending" });
    const asked = rework(spine, run.id);
    expect(asked).toContain(FAULT.text);
    expect(asked).not.toContain(OUTSIDE.text);
    expect(await check(spine, run.id, [])).not.toContain(OUTSIDE.text);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked" });
    expect(spine.chains.findings(run.id).filter((found) => found.fate === "open").map((found) => found.text)).toEqual([OUTSIDE.text]);
  });

  it("a first check has nothing before it, so what it finds is the work's own", async () => {
    const { spine, run } = start();
    await check(spine, run.id, [OUTSIDE]);
    expect(spine.chains.findings(run.id)[0]).toMatchObject({ forLead: null });
    expect(reworks(spine, run.id)).toHaveLength(1);
  });

  it("counts the checks of one job over the lead's redos too: after three the lead decides how it goes on", async () => {
    const { spine, run } = start(1);
    await check(spine, run.id, [FAULT]);
    rework(spine, run.id);
    await check(spine, run.id, [{ ...FAULT, repeats: spine.chains.findings(run.id)[0]!.id }]);
    expect(spine.chains.get(run.id)!.state).toBe("blocked");
    expect(spine.chains.failedChecks(run.id)).toEqual({ count: 2, spent: false });
    expect(settledForRedo(spine, spine.runs.get(run.id)!, [])).toMatchObject({ ok: true });

    // Two reworks of its own are allowed, and none is used: it is the third.
    const redo = start(undefined, run.id, spine).run;
    expect(await check(spine, redo.id, [FAULT])).toContain("This is a recheck");
    expect(spine.chains.get(redo.id)).toMatchObject({ state: "blocked", round: 1, endReason: expect.stringContaining("3 checks in a row found this job not ready") });
    expect(reworks(spine, redo.id)).toHaveLength(0);
    expect(reportOf(spine)).toContain("3 checks in a row found this job not ready, so another round of the same will not help");
    expect(reportOf(spine)).not.toContain("have it fixed in a redo");
    const last = spine.runs.get(redo.id)!;
    expect(settledForRedo(spine, last, [])).toMatchObject({ ok: false, error: expect.stringContaining("so the same is not sent once more") });
    expect(settledForRedo(spine, last, [SETTLED])).toEqual({ ok: true, value: [SETTLED] });
  });

  it("starts the count again once a check let the work through", async () => {
    const { spine, run } = start();
    await check(spine, run.id, [FAULT]);
    rework(spine, run.id);
    await check(spine, run.id, []);
    expect(spine.chains.failedChecks(run.id)).toEqual({ count: 0, spent: false });
    const next = start(undefined, run.id, spine).run;
    expect(await check(spine, next.id, [FAULT])).not.toContain("This is a recheck");
    expect(reworks(spine, next.id)).toHaveLength(1);
  });
});

describe("a finding that breaks the brief (A1, L6)", () => {
  // The shape of the review that passed work against its brief: a brief
  // that says what the lead is woken for, and a review that approves with
  // findings it calls minor, one of which breaks that line.
  const WAKE_REQUEST: DelegateRequest = { title: "Release waiting siblings", brief: {
    goal: "Release a waiting sibling when its chain ends, so that the lead is woken once for the whole group.",
    scopeOut: "Any other release: only quota parks and owner pauses release a waiting sibling.",
    doneCheck: "The release tests pass, and the lead's wake is counted once per group.",
  } };
  const STALE = { severity: "minor" as const, text: "a stale release can wake the lead again", evidence: "src/release.ts:88 wakes on every release", breaks: "the lead is woken once for the whole group" };
  const NOTE = { severity: "minor" as const, text: "a log line is noisy", evidence: "src/release.ts:12", breaks: "none" };
  /** A review's submit_result body, taken as the result route takes it. */
  const submittedWith = (verdict: "approve" | "changes", findings: unknown[], breaksFixed?: unknown[]): DelegatedResult => {
    const parsed = parseSubmittedResult({ status: "done", summary: "looked at it", verdict, findings, ...(breaksFixed ? { breaksFixed } : {}) }, "review");
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const submitted = (verdict: "approve" | "changes", findings: unknown[]): DelegatedResult => submittedWith(verdict, findings);
  const items = (spine: RoutingSpine) => runItems({ place: () => undefined, botExists: () => true, mode: () => "both" as const }, spine.runs.endedRoots(["succeeded"], 0), () => null,
    (found) => spine.chains.ownerAcceptState(found));

  it("reworks an approve whose minor finding quotes a brief line: the finding is stored blocking, the reviewer's label kept apart", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [STALE, NOTE]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", round: 1 });
    const found = spine.chains.findings(run.id);
    expect(found.map((finding) => [finding.severity, finding.reviewerSeverity, finding.breaks, finding.breaksVerified])).toEqual([
      ["blocking", "minor", STALE.breaks, true],
      ["minor", "minor", null, false],
    ]);
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework");
    expect(rework).toBeDefined();
    // The reviewer's word is kept; what decided is stored next to it.
    expect(spine.chains.steps(run.id).find((step) => step.step === "review")).toMatchObject({ verdict: "approve", outcome: "rework" });
    const text = queuedRequest(spine, rework!.runId)!.chain!.text;
    expect(text).toContain(`[${found[0]!.id}] blocking: ${STALE.text}`);
    expect(text).toContain(`[breaks the brief: "${STALE.breaks}" (verified; the reviewer said minor)]`);
    expect(chainEnds(spine)).toEqual([]);
  });

  it("ends blocked, never passed, when the rounds run out on an approve that breaks the brief, and says so in the lead's report: the lead decides", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted("approve", [STALE]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked" });
    const report = (JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report;
    expect(report.split("\n")[0]).toContain("or accept it at integrate with accept_review and a reason");
    expect(report).toContain(`[breaks the brief: "${STALE.breaks}" (verified; the reviewer said minor)]`);
  });

  it("gives the lead the reviewer's summary whole, end included", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    const summary = `Ran the suite. ${"Read each changed file. ".repeat(55)}Nothing covers an empty list.`;
    expect(summary.length).toBeGreaterThan(1_300);
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", { ...submitted("approve", []), summary });
    const report = (JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report;
    expect(report).toContain(`the reviewer's summary: ${summary}`);
  });

  it("keeps a minor finding with breaks none minor, and an approve with notes passes", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [NOTE]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "passed" });
    expect(spine.chains.findings(run.id)).toEqual([expect.objectContaining({ severity: "minor", reviewerSeverity: "minor", breaks: null, breaksVerified: false })]);
    // Work in no work copy: no later job can be known to hold it, and none is promised.
    const report = (JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report;
    expect(report).toContain(`start no job for one, and tell the person those they would want to know. One that shows something the person asked for is missing or does not work is no note: redo it with previous_run ${run.id}):\n- [${spine.chains.findings(run.id)[0]!.id}] round 1: ${NOTE.text}`);
  });

  it("keeps the label of a finding whose quote is not in the brief, or is under 5 words, and marks it unverified; the submission is taken", async () => {
    const spine = open();
    bindReviewer(spine);
    const summary = "the release now wakes the lead at each chain end";
    const { run } = executor(spine, result({ summary }), { risk: highRisk, request: WAKE_REQUEST });
    const invented = { ...STALE, breaks: "the lead must never be woken twice by anything" };
    const short = { ...STALE, text: "short quote", breaks: "woken once" };
    // A quote of the result or the diff is no brief line either.
    const fromResult = { ...STALE, text: "quotes the result", breaks: summary };
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [invented, short, fromResult]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "passed" });
    expect(spine.chains.findings(run.id).map((finding) => [finding.severity, finding.breaksVerified, finding.breaks])).toEqual([
      ["minor", false, invented.breaks], ["minor", false, "woken once"], ["minor", false, summary],
    ]);
    const report = (JSON.parse(chainEnds(spine)[0]!.payload_json) as ChainEndWake).report;
    expect(report).toContain(`[breaks the brief: "${invented.breaks}" (quote unverified)]`);
    // One said to break the brief is never called a note: the lead weighs it.
    expect(report).toContain("round 1 minor, open: ");
    expect(report).not.toContain("notes (");
  });

  it("verifies a quote written differently: case, line breaks, curly quotes, dashes, backticks and markdown", async () => {
    const spine = open();
    bindReviewer(spine);
    const request: DelegateRequest = { title: "Format", brief: { goal: "Keep the `--strict` flag — it **must** reject a \u201cbad\u201d record\nbefore the write.", doneCheck: "tests pass" } };
    const { run } = executor(spine, result(), { risk: highRisk, request });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [{ ...NOTE, text: "writes first", breaks: "\"it must reject a \"bad\" record before the write.\"" }]));
    expect(spine.chains.findings(run.id)[0]).toMatchObject({ severity: "blocking", reviewerSeverity: "minor", breaksVerified: true });
  });

  /** Work blocked by one verified break of its brief, at this risk. */
  function broken(spine: RoutingSpine, risk?: RunRisk) {
    bindReviewer(spine);
    const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST, ...(risk ? { risk } : {}) });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted("changes", [STALE]));
    return run;
  }

  it("below high risk the lead, who wrote the brief, decides about work that breaks it: it accepts with a reason, and the owner is not asked", () => {
    const spine = open();
    const run = broken(spine);
    const blocked = spine.runs.get(run.id)!;
    expect(blocked.reviewState).toBe("blocked");
    expect(spine.chains.integrateRefusal(blocked)).toContain("you decide: redo it with previous_run, settling in decisions what the line means when it can be read two ways, or accept it with accept_review and a reason");
    expect(spine.chains.ownerAcceptState(blocked)).toMatchObject({ due: false, breaks: [] });
    expect(spine.chains.acceptReview(run.id, " ", "lead")).toMatchObject({ ok: false });
    expect(spine.chains.integrateRefusal(blocked)).not.toBeNull();
    expect(spine.chains.acceptReview(run.id, "the second wake is harmless here", "lead")).toEqual({ ok: true });
    expect(spine.chains.findings(run.id)[0]!.fate).toBe("accepted-open");
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    // It is no open break for work that goes on from it either.
    const { run: next } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST, previousRunId: run.id });
    expect(spine.chains.carried(next.id)).toEqual([]);
  });

  it("refuses the lead's accept_review at high risk; the owner's accept works and needs a reason", async () => {
    const spine = open();
    const run = broken(spine, highRisk);
    const blocked = spine.runs.get(run.id)!;
    expect(blocked.reviewState).toBe("blocked");
    expect(spine.chains.acceptReview(run.id, "good enough", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("only the owner can accept its review, not the lead") });
    expect(spine.chains.findings(run.id)[0]!.fate).toBe("open");
    expect(spine.chains.integrateRefusal(blocked)).toContain("only the owner can accept it, in Needs you");
    expect(spine.chains.ownerAcceptDue(blocked)).toBe(true);
    // The owner's item carries the quoted line, so the owner sees what they accept.
    const places = { place: () => undefined, botExists: () => true, mode: () => "both" as const };
    const item = runItems(places, spine.runs.endedRoots(["succeeded"], 0), () => null, (found) => spine.chains.ownerAcceptState(found))
      .find((found) => found.run?.runId === run.id);
    expect(item).toMatchObject({ blocking: true, run: { review: "blocked", accept: true, breaks: [STALE.breaks] } });
    expect(spine.chains.ownerAccept(run.id, " ")).toMatchObject({ ok: false, status: 400 });
    expect(spine.chains.ownerAccept(run.id, "the second wake is harmless here, checked by hand")).toEqual({ ok: true, chainId: run.id });
    expect(spine.chains.findings(run.id)[0]!.fate).toBe("accepted-open");
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    expect(spine.chains.ownerAcceptDue(spine.runs.get(run.id)!)).toBe(false);
  });

  describe("a brief that can be read two ways", () => {
    const UNCLEAR = { severity: "blocking" as const, text: "\"once\" is read as once per release; it can also mean once per day", evidence: "src/release.ts:88 wakes on every release", breaks: STALE.breaks, for_lead: "unclear" };
    const asSent = ({ for_lead: forLead, ...finding }: typeof UNCLEAR) => ({ ...finding, forLead });
    const SETTLED = { open: "How often is \"once\"", decided: "Once per release", example: "Two releases on one day wake the lead twice" };
    const stopped = async (spine: RoutingSpine, findings: unknown[], options: { risk?: RunRisk } = {}) => {
      bindReviewer(spine);
      const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST, ...options });
      const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
      spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
      runQueued(spine, review.id, "rev-bot", submitted("changes", findings));
      return spine.runs.get(run.id)!;
    };
    const reportOf = (spine: RoutingSpine) => (JSON.parse(chainEnds(spine).at(-1)!.payload_json) as ChainEndWake).report;

    it("goes to the lead at once, with rounds left and beside a real fault: a rework would guess again", async () => {
      for (const found of [[asSent(UNCLEAR)], [asSent(UNCLEAR), { ...NOTE, severity: "blocking", text: "a race" }]]) {
        const spine = open();
        const run = await stopped(spine, found);
        expect(spine.chains.get(run.id)).toMatchObject({ state: "blocked", round: 1 });
        expect(spine.chains.steps(run.id).some((step) => step.step === "rework")).toBe(false);
        const [unclear] = spine.chains.findings(run.id);
        expect(unclear).toMatchObject({ forLead: "unclear", severity: "blocking", breaksVerified: true });
        expect(reportOf(spine)).toContain(`${unclear!.id}: the brief can be read two ways here. Decide which reading holds.`);
        expect(reportOf(spine)).toContain("[for the lead: unclear]");
        expect(reportOf(spine)).not.toContain("start no job for one");
        stopRoutingSpine();
      }
    });

    it("a redo of it settles the line, or is refused; what is settled is carried and the next check reads it", async () => {
      const spine = open();
      const run = await stopped(spine, [asSent(UNCLEAR)]);
      expect(settledForRedo(spine, run, [])).toMatchObject({ ok: false, error: expect.stringContaining("nobody has settled which reading holds") });
      expect(settledForRedo(spine, run, [SETTLED])).toEqual({ ok: true, value: [SETTLED] });
      const { run: redo } = executor(spine, result(), { request: { ...WAKE_REQUEST, brief: { ...WAKE_REQUEST.brief, decisions: [SETTLED] } }, previousRunId: run.id });
      const bundle = queuedRequest(spine, (await queuedReview(spine, redo.id)).id)!.chain!.text;
      expect(bundle).toContain("Decided: Once per release. Example: Two releases on one day wake the lead twice.");
      // Another run of the job settles nothing anew: there is nothing open.
      expect(settledForRedo(spine, redo, [])).toEqual({ ok: true, value: [SETTLED] });
    });

    it("the lead, who wrote the brief, may also say the work fits: at high risk too, but not for a rule of the owner's or beside a real fault", async () => {
      const spine = open();
      const run = await stopped(spine, [asSent(UNCLEAR)], { risk: highRisk });
      expect(spine.chains.ownerAcceptDue(run)).toBe(false);
      expect(spine.chains.integrateRefusal(run)).toContain("you decide");
      expect(spine.chains.acceptReview(run.id, "once means once per release", "lead")).toEqual({ ok: true });
      expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
      stopRoutingSpine();
      const mixed = open();
      const both = await stopped(mixed, [asSent(UNCLEAR), { ...NOTE, severity: "blocking", text: "a race" }], { risk: highRisk });
      expect(mixed.chains.acceptReview(both.id, "fine", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("only the owner can accept") });
      expect(mixed.chains.ownerAcceptDue(both)).toBe(true);
    });

    it("is no failure of the work: neither its level nor the model's record moves", async () => {
      const spine = open();
      const run = await stopped(spine, [asSent(UNCLEAR)]);
      expect(workSoFar(spine, run)).toEqual({});
      expect(matchOutcome(run, readMatchFacts(spine.hdb.db))).toMatchObject({ outcome: "not_counted" });
      stopRoutingSpine();
      const real = open();
      const wrong = await stopped(real, [asSent(UNCLEAR), { ...NOTE, severity: "blocking", text: "a race" }]);
      expect(workSoFar(real, wrong).fix).toMatchObject({ runId: wrong.id });
      expect(matchOutcome(wrong, readMatchFacts(real.hdb.db))).toMatchObject({ outcome: "review_blocked" });
    });

    it("a minor one is a note, with nothing in it for the lead to settle, and only the words the tool offers are taken", async () => {
      const spine = open();
      // The lead decides on these words alone: a note cut before its second reading reads as an open question.
      const both = `Two changes at one place: ${"the first reading, and why it may be meant. ".repeat(12)}The second reading, which the work does.`;
      const run = await stopped(spine, [{ ...asSent(UNCLEAR), severity: "minor", breaks: "none", text: both }]);
      expect(spine.chains.get(run.id)!.state).toBe("passed");
      expect(spine.chains.findings(run.id)[0]).toMatchObject({ severity: "minor", forLead: null });
      expect(reportOf(spine)).not.toContain("for the lead");
      expect(reportOf(spine)).toContain(`round 1: ${both}`);
      expect(settledForRedo(spine, run, [])).toMatchObject({ ok: true });
      expect(parseSubmittedResult({ status: "done", summary: "s", verdict: "approve", findings: [{ ...asSent(UNCLEAR), forLead: "maybe" }] }, "review")).toMatchObject({ ok: false, error: expect.stringContaining("for_lead is unclear") });
    });
  });

  it("still lets the lead accept at normal risk when the open findings break no brief line", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted("changes", [{ ...STALE, severity: "blocking", breaks: "none" }]));
    expect(spine.runs.get(run.id)!.reviewState).toBe("blocked");
    expect(spine.chains.ownerAcceptDue(spine.runs.get(run.id)!)).toBe(false);
    expect(spine.chains.acceptReview(run.id, "known issue, tracked", "lead")).toEqual({ ok: true });
  });

  it("reworks an approve with a finding the reviewer labelled blocking and breaks none", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [{ ...NOTE, severity: "blocking", text: "the release races the park" }]));
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", round: 1 });
    expect(spine.chains.findings(run.id)[0]).toMatchObject({ severity: "blocking", reviewerSeverity: "blocking", breaks: null, breaksVerified: false });
    expect(spine.chains.steps(run.id).map((step) => [step.step, step.verdict, step.outcome])).toEqual([["review", "approve", "rework"], ["rework", null, null]]);
  });

  it("verifies a short whole line of the brief, and not a fragment that stops inside its clause", async () => {
    const spine = open();
    bindReviewer(spine);
    const request: DelegateRequest = { title: "Index", brief: { ...WAKE_REQUEST.brief, scopeOut: "No schema changes." } };
    const { run } = executor(spine, result(), { risk: highRisk, request });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [
      { ...NOTE, text: "adds a column", breaks: "No schema changes." },
      { ...NOTE, text: "a fragment", breaks: "so that the lead is" },
    ]));
    expect(spine.chains.findings(run.id).map((finding) => [finding.severity, finding.breaksVerified])).toEqual([["blocking", true], ["minor", false]]);
  });

  it("keeps a verified break open when the next round repeats it labelled minor with breaks none", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [STALE]));
    const first = spine.chains.findings(run.id)[0]!;
    expect(first).toMatchObject({ severity: "blocking", breaksVerified: true });
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    runQueued(spine, rework.runId, "builder-bot", result({ summary: "tried again" }));
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", [{ ...NOTE, text: "the stale release still wakes it", repeats: first.id }]));
    const found = spine.chains.findings(run.id);
    expect(found.map((finding) => [finding.round, finding.severity, finding.reviewerSeverity, finding.breaks, finding.breaksVerified, finding.fate])).toEqual([
      [1, "blocking", "minor", STALE.breaks, true, "open"],
      [2, "blocking", "minor", STALE.breaks, true, "open"],
    ]);
    expect(spine.chains.get(run.id)!.state).not.toBe("passed");
  });

  it("asks the lead again when a verified finding lands after it accepted a pending review", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    expect(spine.chains.acceptReview(run.id, "the owner asked for it today", "lead")).toEqual({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted("approve", [STALE]));
    const blocked = spine.runs.get(run.id)!;
    expect(blocked.reviewState).toBe("blocked");
    expect(spine.chains.integrateRefusal(blocked)).toContain("you decide");
    expect(spine.chains.ownerAcceptDue(blocked)).toBe(false);
    expect(spine.chains.acceptReview(run.id, "a second wake is fine here", "lead")).toEqual({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
  });

  it("reads an acceptance's cover by fate, not time: a verified finding in the same millisecond as the lead's accept still asks it again", () => {
    const spine = open(() => NOW);
    bindReviewer(spine);
    const { run } = executor(spine, result({ workspace: STAMP }), { request: WAKE_REQUEST });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    expect(spine.chains.acceptReview(run.id, "the owner asked for it today", "lead")).toEqual({ ok: true });
    expect(spine.chains.get(run.id)!.accepted!.at).toBe(NOW);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted("approve", [STALE]));
    expect(spine.chains.findings(run.id)[0]!.createdAt).toBe(NOW);
    const blocked = spine.runs.get(run.id)!;
    expect(spine.chains.integrateRefusal(blocked)).toContain("you decide");
  });

  it("asks the owner again when a verified finding lands after the owner accepted a pending review early", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    // The owner may accept early, while the review is pending.
    expect(spine.chains.ownerAccept(run.id, "ship it, I will look myself")).toMatchObject({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    // The review still runs its rounds, and one breaks the brief every time.
    for (let round = 1; round <= 3; round += 1) {
      runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [{ ...STALE, text: `round ${round}` }]));
      if (round === 3) break;
      const rework = spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === round)!;
      runQueued(spine, rework.runId, "builder-bot", result({ summary: `round ${round} fixes` }));
    }
    const work = spine.runs.get(spine.chains.get(run.id)!.workRunId)!;
    expect(work.reviewState).toBe("blocked");
    expect(spine.chains.integrateRefusal(work)).toContain("only the owner can accept it, in Needs you");
    expect(spine.chains.ownerAcceptDue(work)).toBe(true);
    expect(spine.chains.ownerAcceptBreaks(work)).toEqual([STALE.breaks]);
    expect(spine.chains.ownerAccept(work.id, "seen the second wake, fine")).toMatchObject({ ok: true });
    expect(spine.chains.ownerAcceptDue(spine.runs.get(work.id)!)).toBe(false);
  });

  it("never loses a review over a quote: a run that ends after a refusal has its refused submission taken, the quote unverified", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    const review = await queuedReview(spine, run.id);
    const invented = { ...STALE, breaks: "the lead must never be woken twice by anything" };
    expect(spine.chains.quoteRefusal(review.id, submitted("approve", [invented, NOTE]))).toContain("not taken");
    // The reviewer never submits again; its run ends.
    runQueued(spine, review.id, "rev-bot", null);
    expect(spine.chains.findings(run.id).map((finding) => [finding.severity, finding.breaks, finding.breaksVerified])).toEqual([
      ["minor", invented.breaks, false], ["minor", null, false],
    ]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "passed" });
    expect(spine.chains.steps(run.id)[0]).toMatchObject({ outcome: "passed" });
  });

  it("sends a submission back twice for a quote not in the brief, then takes it with the quote unverified", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    const review = await queuedReview(spine, run.id);
    const invented = { ...STALE, breaks: "the lead must never be woken twice by anything" };
    const findings = submitted("approve", [invented, STALE]);
    const first = spine.chains.quoteRefusal(review.id, findings);
    expect(first).toContain(`"${invented.breaks}"`);
    expect(first).not.toContain(`"${STALE.breaks}"`);
    expect(first).toContain("After 1 more refusal(s)");
    expect(spine.chains.quoteRefusal(review.id, findings)).toContain("The next submission is taken as it is");
    expect(spine.chains.quoteRefusal(review.id, findings)).toBeNull();
    // A quote that verifies, or none, is never sent back.
    const other = await queuedReview(spine, executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST }).run.id);
    expect(spine.chains.quoteRefusal(other.id, submitted("approve", [STALE, NOTE]))).toBeNull();
    // Not a review run: nothing to check.
    expect(spine.chains.quoteRefusal(run.id, findings)).toBeNull();
  });

  it("names why each quote failed in the refusal, and says a whole sentence always verifies", async () => {
    const spine = open();
    bindReviewer(spine);
    const request: DelegateRequest = { title: "Export", brief: { goal: "Export to CSV; no JSON.", scopeOut: "The worker isn't allowed to wake the lead twice.", doneCheck: "the export tests pass" } };
    const { run } = executor(spine, result(), { risk: highRisk, request });
    const review = await queuedReview(spine, run.id);
    const refusal = spine.chains.quoteRefusal(review.id, submitted("approve", [
      { ...NOTE, text: "writes json", breaks: "no JSON" },
      { ...NOTE, text: "wakes twice", breaks: "allowed to wake the lead twice" },
      { ...NOTE, text: "made up", breaks: "the export must stream every row" },
      { ...NOTE, text: "whole", breaks: "Export to CSV; no JSON." },
    ]))!;
    expect(refusal).toContain("not taken: 3 breaks quote(s) did not verify");
    expect(refusal).toContain('"no JSON" (a run of clauses under 3 words that is not a whole sentence)');
    expect(refusal).toContain('"allowed to wake the lead twice" (drops a negation from the front of its clause)');
    expect(refusal).toContain('"the export must stream every row" (not found in the brief)');
    expect(refusal).not.toContain('"Export to CSV; no JSON."');
    expect(refusal).toContain("a whole sentence always verifies");
  });

  it("takes a kept refused submission when the run ends any way but a stop: a closed handoff or a room cancel yes, an owner cancel or a parent cancel no", async () => {
    const outcome = async (end: (spine: RoutingSpine, reviewId: string) => void) => {
      stopRoutingSpine();
      const spine = open();
      bindReviewer(spine);
      const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
      const review = await queuedReview(spine, run.id);
      const threadId = `t-cancel-${review.id}`;
      spine.runs.atomic(() => {
        spine.delegations.assign(review.id, "rev-bot", threadId);
        spine.queue.remove("run", review.id);
      });
      starting(spine, threadId);
      expect(spine.chains.quoteRefusal(review.id, submitted("approve", [{ ...STALE, breaks: "the lead must never be woken twice by anything" }]))).toContain("not taken");
      end(spine, review.id);
      return { state: spine.chains.get(run.id)!.state, findings: spine.chains.findings(run.id).length };
    };
    expect(await outcome((spine, id) => spine.runs.transition(id, "cancelled", { reason: "handoff closed: the thread was closed" }))).toEqual({ state: "passed", findings: 1 });
    expect(await outcome((spine, id) => spine.runs.transition(id, "cancelled", { reason: "Stopped before it started" }))).toEqual({ state: "passed", findings: 1 });
    expect(await outcome((_spine, id) => cancelSpineRun(id, "owner", "the owner cancelled it", () => undefined))).toEqual({ state: "unreviewed", findings: 0 });
    expect(await outcome((spine, id) => spine.runs.transition(id, "cancelled", { reason: PARENT_CANCELLED }))).toEqual({ state: "unreviewed", findings: 0 });
  });

  it("drops a kept refused submission once a later one is taken, so the final answer is never overridden", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    const review = await queuedReview(spine, run.id);
    const threadId = "t-final-answer";
    spine.runs.atomic(() => {
      spine.delegations.assign(review.id, "rev-bot", threadId);
      spine.queue.remove("run", review.id);
    });
    starting(spine, threadId);
    expect(spine.chains.quoteRefusal(review.id, submitted("approve", [{ ...STALE, breaks: "the lead must never be woken twice by anything" }]))).toContain("not taken");
    // The final answer is taken; then the run fails on its way out.
    expect(spine.delegations.submit(threadId, "rev-bot", submitted("approve", [NOTE])).ok).toBe(true);
    spine.chains.submissionTaken(review.id);
    expect(spine.hdb.db.prepare("SELECT refused_result_json FROM review_runs WHERE run_id = ?").get(review.id)).toEqual({ refused_result_json: null });
    settleDelegatedRun(threadId, { ok: false, reply: "", failure: "engine crashed" }, WATCH);
    // The kept refused submission is not used: the failed review is tried again.
    expect(spine.chains.findings(run.id)).toEqual([]);
    expect(spine.chains.get(run.id)!.state).toBe("pending");
  });

  it("settles a repeat chain together: X verified, repeated by Y, then not repeated: both fixed, neither held for the owner", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [STALE]));
    const x = spine.chains.findings(run.id)[0]!;
    runQueued(spine, spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === 1)!.runId, "builder-bot", result({ summary: "try 1" }));
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [{ ...STALE, repeats: x.id }]));
    // X is carried on by Y: only Y counts.
    expect(spine.chains.findings(run.id).map((finding) => finding.fate)).toEqual(["open", "open"]);
    expect(briefBreaking(spine.chains.findings(run.id)).map((finding) => finding.round)).toEqual([2]);
    runQueued(spine, spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === 2)!.runId, "builder-bot", result({ summary: "try 2" }));
    const y = spine.chains.findings(run.id)[1]!;
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submittedWith("approve", [], [{ findingId: y.id, evidence: "test wake-once passes" }]));
    expect(spine.chains.get(run.id)!.state).toBe("passed");
    expect(spine.chains.findings(run.id).map((finding) => [finding.round, finding.fate])).toEqual([[1, "fixed"], [2, "fixed"]]);
    expect(briefBreaking(spine.chains.findings(run.id))).toEqual([]);
  });

  /** X, a high-risk run whose one-round review found STALE: blocked. */
  async function blockedWithBreak(spine: RoutingSpine) {
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [STALE]));
    expect(spine.runs.get(run.id)!.reviewState).toBe("blocked");
    return { run, x: spine.chains.findings(run.id)[0]! };
  }
  const answerKinds = (spine: RoutingSpine, id: string) => spine.chains.answersFor([id]).map((answer) => [answer.kind, answer.runId]);

  it("carries a blocked chain's verified break into a redo's review; the redo waits on the owner until that review answers it fixed with evidence", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, x } = await blockedWithBreak(spine);
    // The lead redoes it; the redo succeeds and its review is pending.
    const redo = executor(spine, result({ summary: "redone" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    expect(spine.chains.carried(redo.id).map((finding) => finding.id)).toEqual([x.id]);
    // The old run's item goes with the redo; the redo's carries the break, waiting for its review.
    expect(items(spine).find((item) => item.run?.runId === run.id)).toBeUndefined();
    expect(items(spine).find((item) => item.run?.runId === redo.id)).toMatchObject({ blocking: true, run: { review: "pending", accept: true, breaks: [STALE.breaks], awaits: "review" } });
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toContain("its review is under way and must answer them");
    // The redo's review sees it, with its quote, and must answer it.
    const review = await queuedReview(spine, redo.id);
    const bundle = queuedRequest(spine, review.id)!.chain!.text;
    expect(bundle).toContain("Known breaks of the brief, open on the work this follows");
    expect(bundle).toContain(`[${x.id}] blocking: ${STALE.text}`);
    expect(bundle).toContain(`"${STALE.breaks}"`);
    runQueued(spine, review.id, "rev-bot", submittedWith("approve", [], [{ findingId: x.id, evidence: "src/release.ts:88 now wakes once" }]));
    // The answer is its own row, about the redo; the original keeps its chain's fate.
    expect(spine.chains.findings(run.id)[0]).toMatchObject({ fate: "open" });
    expect(spine.chains.answersFor([x.id])).toEqual([expect.objectContaining({ kind: "fixed", runId: redo.id, reviewRunId: review.id, evidence: "src/release.ts:88 now wakes once" })]);
    expect(spine.chains.get(redo.id)!.state).toBe("passed");
    expect(items(spine).find((item) => item.run?.runId === redo.id)).toMatchObject({ blocking: false });
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toBeNull();
    // For the old run itself nothing changed: the fix is not in its work.
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toContain(x.id);
  });

  it("never fixes a verified break by silence: one left out of a redo's review is sent back, then stays open and holds the chain", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, x } = await blockedWithBreak(spine);
    const redo = executor(spine, result({ summary: "redone" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(redo.id);
    const review = await queuedReview(spine, redo.id);
    const silent = submitted("approve", []);
    expect(spine.chains.quoteRefusal(review.id, silent)).toContain(`1 known break(s) of the brief have no answer: ${x.id}`);
    expect(spine.chains.quoteRefusal(review.id, submittedWith("approve", [], [{ findingId: "nope", evidence: "e" }]))).toContain("breaks_fixed names nope");
    expect(spine.chains.quoteRefusal(review.id, silent)).toBeNull();
    // Taken after the limit: the break stays open, and the redo's chain does not pass.
    runQueued(spine, review.id, "rev-bot", silent);
    expect(answerKinds(spine, x.id)).toEqual([]);
    expect(spine.chains.get(redo.id)!.state).toBe("blocked");
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toContain("only the owner can accept it");
  });

  it("within one chain, a verified break the next round leaves out stays open; an unverified blocking finding left out is fixed as before", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [STALE, { ...NOTE, severity: "blocking", text: "a race" }]));
    runQueued(spine, spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === 1)!.runId, "builder-bot", result({ summary: "try" }));
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("approve", []));
    expect(spine.chains.findings(run.id).map((finding) => [finding.text, finding.fate])).toEqual([[STALE.text, "open"], ["a race", "fixed"]]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", round: 2 });
    expect(spine.chains.steps(run.id).at(-1)).toMatchObject({ step: "rework", round: 2 });
  });

  it("starts a review for a low-risk redo whose lineage holds an open break, holds it at integrate until it answers, and the owner's Accept clears it for that run only", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, x } = await blockedWithBreak(spine);
    // A low-risk redo: its policy reviews nothing, but the open break makes a review due.
    const redo = executor(spine, result({ summary: "redone" }), { risk: lowRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    expect(spine.chains.get(redo.id)).toMatchObject({ state: "pending", risk: "low" });
    expect(redo.reviewState).toBe("pending");
    expect(spine.chains.integrateRefusal(redo)).toContain("its review is under way and must answer them");
    expect(spine.chains.acceptReview(redo.id, "fine", "lead")).toMatchObject({ ok: false });
    expect(spine.chains.ownerAcceptState(redo)).toEqual({ due: true, breaks: [STALE.breaks], awaits: "review", tooLong: false, unreviewedFor: null, changedChecks: null });
    expect(spine.chains.ownerAccept(redo.id, "the second wake is harmless here")).toMatchObject({ ok: true, chainId: redo.id });
    expect(answerKinds(spine, x.id)).toEqual([["accepted", redo.id]]);
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toBeNull();
    // The owner accepted the redo, not the old run.
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toContain(x.id);
  });

  it("counts an answer only for the work it is about: R1's fix and the owner's accept of R1 leave sibling R2 held, and R2's review is asked", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, x } = await blockedWithBreak(spine);
    const first = executor(spine, result({ summary: "one way" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    const second = executor(spine, result({ summary: "another way" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    runQueued(spine, (await queuedReview(spine, first.id)).id, "rev-bot", submittedWith("approve", [], [{ findingId: x.id, evidence: "R1 wakes once" }]));
    expect(spine.chains.get(first.id)!.state).toBe("passed");
    expect(spine.chains.integrateRefusal(spine.runs.get(first.id)!)).toBeNull();
    // R2 does not contain R1's fix.
    expect(spine.chains.integrateRefusal(spine.runs.get(second.id)!)).toContain(x.id);
    expect(spine.chains.carried(second.id).map((finding) => finding.id)).toEqual([x.id]);
    const review = await queuedReview(spine, second.id);
    expect(queuedRequest(spine, review.id)!.chain!.text).toContain(`[${x.id}]`);
    expect(spine.chains.quoteRefusal(review.id, submitted("approve", []))).toContain(`have no answer: ${x.id}`);
    // The owner's accept of R1 does not clear R2 either.
    expect(spine.chains.ownerAccept(first.id, "fine for R1")).toMatchObject({ ok: false, status: 409 });
    const third = executor(spine, result({ summary: "a third way" }), { risk: lowRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    expect(spine.chains.ownerAccept(third.id, "fine for the third")).toMatchObject({ ok: true });
    expect(spine.chains.integrateRefusal(spine.runs.get(third.id)!)).toBeNull();
    expect(spine.chains.integrateRefusal(spine.runs.get(second.id)!)).toContain(x.id);
  });

  it("counts only ancestors: a fix answered on a later rework W of X0 does not close the break for a redo built on X0, but does for a rework built on W", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk, request: WAKE_REQUEST });
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", submitted("changes", [STALE]));
    const x = spine.chains.findings(run.id)[0]!;
    const w = spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === 1)!.runId;
    runQueued(spine, w, "builder-bot", result({ summary: "rework one" }));
    // Round 2 answers X fixed for W, and finds another problem: W2 reworks W.
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot",
      submittedWith("changes", [{ ...NOTE, severity: "blocking", text: "a race" }], [{ findingId: x.id, evidence: "W wakes once" }]));
    expect(answerKinds(spine, x.id)).toEqual([["fixed", w]]);
    const w2 = spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === 2)!.runId;
    // W2 is built on W: it sees W's fix, and its review is not asked about X again.
    expect(spine.chains.integrateRefusal(spine.runs.get(w2)!) ?? "").not.toContain(x.id);
    runQueued(spine, w2, "builder-bot", result({ summary: "rework two" }));
    const third = await queuedReview(spine, run.id);
    expect(spine.chains.quoteRefusal(third.id, submitted("approve", []))).toBeNull();
    // A redo the lead builds on X0 does not contain W's fix: still held, and asked.
    const redo = executor(spine, result({ summary: "from X0" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    expect(spine.chains.integrateRefusal(spine.runs.get(redo.id)!)).toContain(x.id);
    expect(spine.chains.carried(redo.id).map((finding) => finding.id)).toEqual([x.id]);
    const review = await queuedReview(spine, redo.id);
    expect(spine.chains.quoteRefusal(review.id, submitted("approve", []))).toContain(`have no answer: ${x.id}`);
  });

  it("repeats move a line only for the work they are about: a sibling's repeat leaves R2 on the original", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run, x } = await blockedWithBreak(spine);
    const first = executor(spine, result({ summary: "one way" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    const second = executor(spine, result({ summary: "another way" }), { risk: highRisk, request: WAKE_REQUEST, previousRunId: run.id }).run;
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(first.id);
    runQueued(spine, (await queuedReview(spine, first.id)).id, "rev-bot", submitted("approve", [{ ...NOTE, text: "still wakes twice", repeats: x.id }]));
    const y = spine.chains.findings(first.id)[0]!;
    expect(y).toMatchObject({ repeats: x.id, breaksVerified: true });
    expect(answerKinds(spine, x.id)).toEqual([["repeat", first.id]]);
    expect(spine.chains.integrateRefusal(spine.runs.get(first.id)!)).toContain(y.id);
    expect(spine.chains.integrateRefusal(spine.runs.get(second.id)!)).toContain(x.id);
    expect(spine.chains.integrateRefusal(spine.runs.get(second.id)!)).not.toContain(y.id);
  });

  it("fails closed when a lineage is too long to check: integrate refuses, the owner is asked, and the owner's accept of the run lets it through", () => {
    const spine = open();
    let previous: string | undefined;
    // A redo of a redo, more than LINEAGE_MAX deep (linked in the store directly: building each through settle is slow).
    for (let index = 0; index <= LINEAGE_MAX; index += 1) {
      const id = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: `t-long-${index}`, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"],
        requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST }).id;
      if (previous) spine.hdb.db.prepare("UPDATE runs SET previous_run_id = ? WHERE id = ?").run(previous, id);
      previous = id;
    }
    const last = spine.runs.get(previous!)!;
    expect(spine.chains.integrateRefusal(last)).toContain("lineage is too long to check");
    expect(spine.chains.ownerAcceptState(last)).toMatchObject({ due: true, tooLong: true });
    expect(spine.chains.acceptReview(last.id, "fine", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("too long to check") });
    expect(spine.chains.ownerAccept(last.id, "I checked the history myself")).toMatchObject({ ok: true });
    expect(spine.chains.integrateRefusal(last)).toBeNull();
    expect(spine.chains.ownerAcceptState(last)).toMatchObject({ due: false, tooLong: false });
  });

  it("0088 leaves old findings as they read: no quote, not verified, the reviewer's label their stored severity", () => {
    const spine = open();
    const db = spine.hdb.db;
    const { run } = executor(spine, result(), { risk: highRisk });
    // The table as it stood before 0088, with a finding of that time.
    db.exec("ALTER TABLE review_findings DROP COLUMN breaks_verified; ALTER TABLE review_findings DROP COLUMN breaks; ALTER TABLE review_findings DROP COLUMN reviewer_severity;");
    db.exec("ALTER TABLE review_runs DROP COLUMN outcome; ALTER TABLE review_runs DROP COLUMN quote_refusals; ALTER TABLE review_runs DROP COLUMN refused_result_json; DROP TABLE review_answers;");
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, verdict, created_at) VALUES ('r-old', ?, 'review', 1, ?, 'approve', 1)").run(run.id, run.id);
    db.prepare(`INSERT INTO review_findings (id, chain_id, review_run_id, reviewed_run_id, round, severity, text, evidence, created_at, updated_at)
      VALUES ('f-old', ?, 'r-old', ?, 1, 'blocking', 'an old finding', 'x:1', 1, 1)`).run(run.id, run.id);
    db.exec(migration0088FindingBreaks.sql);
    expect(spine.chains.findings(run.id)).toEqual([expect.objectContaining({ id: "f-old", severity: "blocking", reviewerSeverity: "blocking", breaks: null, breaksVerified: false, fate: "open" })]);
    expect(spine.chains.steps(run.id)).toEqual([expect.objectContaining({ runId: "r-old", verdict: "approve", outcome: null })]);
    expect(() => db.prepare("UPDATE review_runs SET outcome = 'maybe' WHERE run_id = 'r-old'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE review_findings SET breaks_verified = 1 WHERE id = 'f-old'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE review_findings SET reviewer_severity = 'major' WHERE id = 'f-old'").run()).toThrow(/CHECK/);
  });
});

describe("the owner's standing rules in the reviewer's brief (benchmark fix F2c)", () => {
  const OWNER_RULE = "Every commit message ends with a Tested-with line naming the command you ran.";
  const LATER_RULE = "From now on, every changelog entry names its ticket key.";
  /** An owner's rule for all work, as extraction files it. */
  function plantRule(spine: RoutingSpine, text: string): number {
    const store = createKnowledgeStore(spine.hdb.db);
    const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:test");
    return store.addFact({ subjectEntityId: owner, predicate: STANDING_RULE, object: { literal: text }, statement: text, scope: "work_prefs:owner", audience: ["owner"],
      status: "active", confidence: 0.95, trust: "owner" }, [], "owner");
  }
  /** The queued review started as the runtime's dispatch starts it: its
   * first message is the brief with the run's knowledge envelope, built
   * as runtime.ts knowledgeEnvelope builds it. */
  function dispatchReview(spine: RoutingSpine, reviewId: string): { message: string; threadId: string } {
    let message = "";
    const threadId = `t-chain-${++threads}`;
    const internal = createDelegateInternal({
      spine: () => spine, bot: (botId: string) => ({ id: botId, name: botId }), owner: () => ({}), handoffRefusal: () => null, canSubmit: () => true,
      knowledgeEnvelope: ({ runId, botId, roleId, audience, request }: KnowledgeEnvelopeInput) => {
        const project = spine.runs.project(runId);
        return buildEnvelope(spine.hdb.db, { runId, botId, role: roleId ?? "worker", audience, ...(project ? { project } : {}), asOf: Date.now() + 1_000, brief: { goal: request.brief.goal }, knowledgeTools: true }).text;
      },
      openQueuedHandoff: (_from: unknown, _thread: string, _owner: unknown, _target: unknown, opts: { onThreadCreated: (task: { threadId: string }) => void; message: () => string }) => {
        opts.onThreadCreated({ threadId });
        message = opts.message();
        return { ok: true, handoffId: `h-${threadId}` };
      },
    } as never);
    expect(internal.dispatchQueued(spine.queue.get("run", reviewId)!, "rev-bot")).toMatchObject({ id: reviewId });
    return { message, threadId };
  }
  const submitted = (findings: unknown[]): DelegatedResult => {
    const parsed = parseSubmittedResult({ status: "done", summary: "looked at it", verdict: "approve", findings }, "review");
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const TESTED = { severity: "minor" as const, text: "the commit has no Tested-with line", evidence: "git log -1 shows no trailer", breaks: OWNER_RULE };

  /** The work run's own brief, as its dispatch built it: what its rules
   * receipt records. */
  const briefWork = (spine: RoutingSpine, run: Run) => buildEnvelope(spine.hdb.db, { runId: run.id, botId: "builder-bot", role: "builder", audience: ["owner"],
    asOf: Date.now() + 1_000, brief: { goal: "Make the parser accept trailing commas" }, knowledgeTools: true });

  it("gives the reviewer the rules verbatim, and a finding quoting one the work was given verifies and blocks", async () => {
    const spine = open();
    bindReviewer(spine);
    plantRule(spine, OWNER_RULE);
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(briefWork(spine, run).text).toContain(`- ${OWNER_RULE}`);
    const review = await queuedReview(spine, run.id);
    const { message, threadId } = dispatchReview(spine, review.id);
    expect(message).toContain(`${OWNER_RULES_HEADER}\n- ${OWNER_RULE}`);
    // The bundle tells the reviewer a rule the work was given may be quoted.
    expect(message).toContain("each of the owner's standing rules the work was given");
    expect(spine.chains.quoteRefusal(review.id, submitted([TESTED]))).toBeNull();
    starting(spine, threadId);
    expect(spine.delegations.submit(threadId, "rev-bot", submitted([TESTED]))).toMatchObject({ ok: true });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
    expect(spine.chains.findings(run.id).map((finding) => [finding.severity, finding.reviewerSeverity, finding.breaks, finding.breaksVerified])).toEqual([
      ["blocking", "minor", OWNER_RULE, true],
    ]);
  });

  it("only the owner accepts work that breaks a rule of theirs, whatever its risk; the lead decides about its own brief", () => {
    const spine = open();
    bindReviewer(spine);
    plantRule(spine, OWNER_RULE);
    const { run } = executor(spine, result({ workspace: STAMP }));
    briefWork(spine, run);
    spine.hdb.db.prepare("UPDATE review_chains SET rounds = 0 WHERE id = ?").run(run.id);
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
    spine.chains.recordReview({ chainId: run.id, round: 1, runId: review.id, reviewedRunId: run.id, diversity: { policy: "preferred", step: 1, met: true, note: "n" } });
    runQueued(spine, review.id, "rev-bot", submitted([TESTED]));
    const blocked = spine.runs.get(run.id)!;
    expect(blocked).toMatchObject({ reviewState: "blocked", risk: { level: "normal" } });
    expect(spine.chains.acceptReview(run.id, "it was tested by hand", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("only the owner can accept that") });
    expect(spine.chains.ownerAcceptState(blocked)).toMatchObject({ due: true, breaks: [OWNER_RULE] });
    expect(spine.chains.ownerAccept(run.id, "it was tested by hand")).toMatchObject({ ok: true });
  });

  it("checks a quote against the rules the work was given: one recorded after the work's brief does not verify, even when the reviewer was shown it", async () => {
    const spine = open();
    bindReviewer(spine);
    plantRule(spine, OWNER_RULE);
    const { run } = executor(spine, result(), { risk: highRisk });
    briefWork(spine, run);
    plantRule(spine, LATER_RULE);
    const review = await queuedReview(spine, run.id);
    const { message, threadId } = dispatchReview(spine, review.id);
    expect(message).toContain(`- ${LATER_RULE}`);
    const later = { ...TESTED, text: "the changelog entry has no ticket key", breaks: LATER_RULE };
    expect(spine.chains.quoteRefusal(review.id, submitted([later]))).toContain("did not verify");
    // Taken as it is (the refusals run out): the finding stays unverified, with the reviewer's own severity.
    starting(spine, threadId);
    expect(spine.delegations.submit(threadId, "rev-bot", submitted([later]))).toMatchObject({ ok: true });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
    expect(spine.chains.findings(run.id).map((finding) => [finding.severity, finding.breaksVerified])).toEqual([["minor", false]]);
  });

  it("does not verify a rule quote when the work was given no rules at all", async () => {
    const spine = open();
    bindReviewer(spine);
    plantRule(spine, OWNER_RULE);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    dispatchReview(spine, review.id);
    expect(spine.chains.quoteRefusal(review.id, submitted([TESTED]))).toContain("did not verify");
  });
});

describe("rounds: rework, the next review, and the chain's end", () => {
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

  describe("the model that did the work fixes it first; a second failed check moves it up a level", () => {
    const LEVELS_POOL = [entry("acct-a", "alpha-1", "vendor-a", "normal"), entry("acct-b", "beta-1", "vendor-b", "normal"), entry("acct-b", "beta-2", "vendor-b", "hard"), entry("acct-a", "alpha-3", "vendor-a", "extra_hard")];
    /** One rework of high-risk work, and a second one when the first is refused too. */
    async function reworks(at: () => RouterWorld, rounds = 1) {
      const spine = open();
      bindReviewer(spine);
      spine.chains.onRework((work) => routeRework(spine, at(), roles(spine), work));
      const { run } = executor(spine, result(), { risk: highRisk });
      for (let round = 1; round <= rounds; round += 1) {
        runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([{ ...BLOCKING, text: `problem ${round}` }]));
        if (round < rounds) runQueued(spine, spine.chains.steps(run.id).find((step) => step.step === "rework" && step.round === round)!.runId, "builder-bot", result({ summary: `try ${round}` }));
      }
      const made = spine.chains.steps(run.id).filter((step) => step.step === "rework").map((step) => spine.runs.get(step.runId)!);
      return { spine, run, made, decisions: made.map((rework) => (rework.routeDecisionId ? spine.routeDecisions.get(rework.routeDecisionId) : null)) };
    }

    const waitsFor = (spine: RoutingSpine, rework: Run) => {
      const found = spine.queue.get("run", rework.id);
      return { target: found?.target, ownChat: (found?.payload as { ownChat?: true } | undefined)?.ownChat };
    };

    it("first the same model, on the bot that did it, in its own chat: nothing is recorded as a change", async () => {
      const { spine, run, made } = await reworks(() => world(LEVELS_POOL));
      expect(made[0]).toMatchObject({ requested: run.requested, selectionSource: run.selectionSource, routeDecisionId: run.routeDecisionId, threadId: null });
      expect(waitsFor(spine, made[0]!)).toEqual({ target: { kind: "role", id: "builder" }, ownChat: true });
      expect(spine.modelChanges.list({ scope: "run", scopeId: run.rootRunId })).toEqual([]);
      expect(spine.runs.transitions(made[0]!.id)[0]!.reason).toContain("It stays on its model: the model that did the work fixes it first.");
    });

    it("then once per level, to whichever provider stands there, on any bot of the role in a new chat, with the decision and the change recorded", async () => {
      const { spine, run, made, decisions } = await reworks(() => world(LEVELS_POOL), 2);
      expect(made.map((rework) => [rework.requested.instanceId, rework.requested.model])).toEqual([["acct-a", "alpha-1"], ["acct-b", "beta-2"]]);
      expect(made[1]!.selectionSource).toBe("recovery");
      expect(waitsFor(spine, made[1]!)).toEqual({ target: { kind: "role", id: "builder" }, ownChat: undefined });
      expect(decisions[1]).toMatchObject({ level: "hard", concerns: ["moved-up"], requestedBy: { kind: "system", component: "review-chain" }, constraints: { evidence: { runId: made[0]!.id, failed: { instanceId: "acct-a", model: "alpha-1", variant: "" }, level: "normal" } } });
      expect(spine.modelChanges.list({ scope: "run", scopeId: run.rootRunId }).map((change) => [change.source, change.from?.model, change.to?.model, change.runId])).toEqual([["recovery", "alpha-1", "beta-2", made[1]!.id]]);
      expect(spine.runs.transitions(made[1]!.id)[0]!.reason).toContain(`Run ${made[0]!.id} failed a check at normal, so the work moves up to hard.`);
    });

    it("the model above has its own fix before the work moves again", async () => {
      const { spine, run, made } = await reworks(() => world(LEVELS_POOL), 2);
      runQueued(spine, made[1]!.id, "builder-bot", result({ summary: "try 2" }));
      runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([{ ...BLOCKING, text: "problem 3" }]));
      expect(workSoFar(spine, spine.runs.get(made[1]!.id)!)).toMatchObject({ fix: { runId: made[1]!.id, level: "hard" }, reached: "hard" });
    });

    it("another model of the level takes the first fix while the one that did it cannot run, and its failure is the second", async () => {
      const without = () => ({ ...world(LEVELS_POOL), pool: poolOf(LEVELS_POOL.map((found) => (found.model === "alpha-1" ? { ...found, usable: false, whyNot: "needs-yes" as const } : found))) });
      const { made, decisions } = await reworks(without, 2);
      expect(made.map((rework) => rework.requested.model)).toEqual(["beta-1", "beta-2"]);
      expect(decisions[0]).toMatchObject({ level: "normal", concerns: [] });
      expect(decisions[1]).toMatchObject({ level: "hard", concerns: ["moved-up"] });
    });

    it("stays where it is, saying why: Hattera's own levels, nothing above that can run, no known other model at the top", async () => {
      const reasonOf = async (at: () => RouterWorld) => {
        const { spine, run, made } = await reworks(at, 2);
        expect(made[1]).toMatchObject({ requested: run.requested, selectionSource: run.selectionSource, routeDecisionId: run.routeDecisionId });
        // Going on in that chat failed once: the second try starts a new one.
        expect(waitsFor(spine, made[1]!)).toEqual({ target: { kind: "role", id: "builder" }, ownChat: undefined });
        expect(spine.modelChanges.list({ scope: "run", scopeId: run.rootRunId })).toEqual([]);
        const { reason } = spine.runs.transitions(made[1]!.id)[0]!;
        stopRoutingSpine();
        return reason;
      };
      expect(await reasonOf(() => ({ ...world(LEVELS_POOL), pool: { ...poolOf(LEVELS_POOL), groupsBy: "hattera" } }))).toContain("It stays on its model: the owner has not accepted the levels yet.");
      const signedOut = () => ({ ...world(LEVELS_POOL), engines: [capability("acct-a"), { ...capability("acct-b"), state: "signed-out" as const }], pool: poolOf(LEVELS_POOL.filter((found) => found.model !== "alpha-3")) });
      expect(await reasonOf(signedOut)).toContain("It stays on its model: nothing in normal is known to be another model, and nothing above it can run now.");
      expect(await reasonOf(() => world(LEVELS_POOL.filter((found) => found.tier === "normal").map((found) => ({ ...found, identity: notKnown("maker-unknown") }))))).toContain("It stays on its model: nothing in normal is known to be another model, and nothing above it can run now.");
    });

    it("at the top, to another provider's model there that is known to be another one", async () => {
      const top = [["acct-a", "alpha-1", "vendor-a"], ["acct-b", "beta-1", "vendor-b"], ["acct-c", "gamma-1", "vendor-c"]].map(([account, model, vendor]) => ({ ...entry(account!, model!, vendor!, "normal"), identity: known(model!) }));
      const { made, decisions } = await reworks(() => world(top), 2);
      expect(made[1]!.requested).toMatchObject({ instanceId: "acct-b", model: "beta-1" });
      expect(decisions[1]).toMatchObject({ level: "normal", concerns: ["moved-up"], why: expect.stringContaining("Another model there takes it.") });
    });

    it("moves up to the only other model too: the next review has a model of that level, on another bot", async () => {
      const two = [["acct-a", "alpha-1", "vendor-a", "normal"], ["acct-b", "beta-2", "vendor-b", "hard"]].map(([account, model, vendor, level]) => ({ ...entry(account!, model!, vendor!, level!), identity: known(model!) }));
      const { spine, run, made } = await reworks(() => world(two), 2);
      expect(made[1]!.requested).toMatchObject({ instanceId: "acct-b", model: "beta-2" });
      runQueued(spine, made[1]!.id, "builder-bot", result({ summary: "fixed" }));
      const next = await ensureReview(spine, context(two), run.id);
      expect(next).toMatchObject({ kind: "queued" });
      expect(spine.runs.get((next as { runId: string }).runId)!.requested.model).toBe("beta-2");
    });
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
    // Every run of the chain's work reads blocked, a failed check of each, so
    // a redo starts one level up.
    expect([run.id, ...spine.chains.steps(run.id).filter((step) => step.step === "rework").map((step) => step.runId)].map((id) => spine.runs.get(id)!.reviewState))
      .toEqual(["blocked", "blocked", "blocked"]);
    const builder = roles(spine).find((role) => role.roleId === "builder")!;
    const redo = checkRedo(blocked.id, spine.runs, (ended) => workSoFar(spine, ended));
    expect(redo).toMatchObject({ ok: true, value: { soFar: { evidence: { runId: blocked.id, level: "normal" } } } });
    const routed = routeSelection({ role: "builder" }, world(FULL_POOL), [builder], { botId: "lead" }, () => ({ effortLevels: null, variants: [] }), redo.ok ? redo.value : undefined);
    expect(routed).toMatchObject({ ok: true, value: { decision: { chosen: { level: "hard" }, constraints: { evidence: { runId: blocked.id, level: "normal" } } } } });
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

  it("counts only reviews that ran and failed as attempts: a review that left the line for want of a reviewer is none", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const left = await queuedReview(spine, run.id);
    expect(spine.chains.reviewLeavesLine(left.id)).toBe(true);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const review = await queuedReview(spine, run.id);
      runQueued(spine, review.id, "rev-bot", null, { ok: false, failure: "invalid request" });
    }
    // Two failed, one left the line: the chain still goes.
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "review_failed" });
    const last = await queuedReview(spine, run.id);
    runQueued(spine, last.id, "rev-bot", null, { ok: false, failure: "invalid request" });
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
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: run.id });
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
    (run) => spine.chains.ownerAcceptState(run));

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
    const review = spine.delegations.openWaiting({ roleId: "verifier", requested: { instanceId: "acct-b", model: "beta-1" }, requester: { botId: "lead", threadId: "t-lead" }, parentRunId: normal.id });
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
    starting(spine, "t-review");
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

describe("easy work that the lead reads itself", () => {
  const shown = result({ workspace: { ...STAMP, patch: "-a\n+b" } });
  /** Hattera's own check of the commit: a worker's word for it never counts. */
  const openPassed = () => {
    const spine = open();
    vi.spyOn(spine.checkStates, "stateFor").mockReturnValue({ kind: "passed", sha: STAMP.headSha, onlyChecks: false, commands: [{ kind: "test", command: "pnpm test", outcome: "passed" }] });
    return spine;
  };

  it("starts no chain, wakes the lead at once, shows it the change and says that it is the reader", () => {
    const spine = openPassed();
    writeSampleRate(spine.hdb.db, 0);
    const { run, settled } = executor(spine, shown, { level: "easy" });
    expect(spine.chains.get(run.id)).toBeNull();
    expect(run).toMatchObject({ reviewState: "none", sample: { rate: 0, sampled: false } });
    expect(payloadOf(spine, `wake:${run.id}`)).not.toHaveProperty("chain");
    expect(settled?.reply).toContain("-a\n+b");
    expect(settled?.reply).toContain(`You are its reader. Compare the change with what you asked`);
    expect(settled!.reply.indexOf("You are its reader")).toBeLessThan(settled!.reply.indexOf("-a\n+b"));
    expect(run).toMatchObject({ leadRead: "due" });
    expect(spine.chains.integrateRefusal(run)).toBeNull();
  });

  it("sends a second bot for the same work at a normal level, and for a share of the easy work", () => {
    const spine = openPassed();
    writeSampleRate(spine.hdb.db, 0);
    expect(executor(spine, shown, { level: "normal" }).run).toMatchObject({ reviewState: "pending", sample: null });
    expect(executor(spine, shown).run.reviewState).toBe("pending");
    writeSampleRate(spine.hdb.db, 1);
    const { run, settled } = executor(spine, shown, { level: "easy" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", sampled: true, risk: "normal" });
    expect(settled?.reply).toContain("easy work that the lead could read itself: sampled for review");
  });

  it("shows the lead what it said matters, and tells a checker to look at that first", () => {
    const spine = openPassed();
    const request = { ...REQUEST, brief: { ...REQUEST.brief, matters: ["Old files still open"] } };
    writeSampleRate(spine.hdb.db, 0);
    expect(executor(spine, shown, { level: "easy", request }).settled?.reply).toContain("- Old files still open");
    const { run } = executor(spine, shown, { level: "normal", request });
    const bundle = (work: Run) => reviewBundle({ chain: spine.chains.get(run.id)!, work, diff: null, checkout: null, earlier: [], reviewRole: "verifier" } as never);
    expect(bundle(run)).toContain("- Old files still open");
    expect(bundle(run)).toContain("Look at what matters first");
    expect(bundle({ ...run, brief: REQUEST })).not.toContain("what matters first");
  });

  it("counts what the lead sends back as found wrong, for the record and for who does it next", () => {
    const spine = openPassed();
    writeSampleRate(spine.hdb.db, 0);
    const { run } = executor(spine, shown, { level: "easy" });
    const outcome = () => matchOutcome(spine.runs.get(run.id)!, readMatchFacts(spine.hdb.db))?.outcome;
    expect(outcome()).toBe("passed");
    expect(workSoFar(spine, spine.runs.get(run.id)!)).toHaveProperty("stands");
    // While the redo is only being routed, and after it is a run.
    expect(workSoFar(spine, spine.runs.get(run.id)!, true)).toMatchObject({ fix: { runId: run.id } });
    spine.runs.setLeadRead(run.id, "sent_back");
    expect(outcome()).toBe("reworked");
    expect(workSoFar(spine, spine.runs.get(run.id)!)).toMatchObject({ fix: { runId: run.id } });
  });

  it("gives drawn easy work back to the lead when no second bot can be had, and never holds it longer than ordinary work", () => {
    const spine = openPassed();
    writeSampleRate(spine.hdb.db, 1);
    const { run } = executor(spine, shown, { level: "easy" });
    spine.chains.nobodyToReview(run.id, "no_reviewer", "no other bot is bound", false);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer" });
    expect(spine.runs.get(run.id)).toMatchObject({ leadRead: "due" });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    expect((payloadOf(spine, `chain_end:${run.id}`) as unknown as ChainEndWake).report).toContain(`You are its reader.`);
  });

  describe("whose changed tests it has to judge", () => {
    const test = { kind: "test" as const, command: "pnpm test", outcome: "passed" as const };
    const ownChecks = { count: 1, files: [{ path: "total.test.ts", why: "edited" as const }] };
    const unsettled = { kind: "start_checks_failed" as const, sha: STAMP.headSha, commands: [test], ownChecks,
      startChecks: { outcome: "failed" as const, base: "b".repeat(40), tree: "d".repeat(40), commands: [{ ...test, outcome: "failed" as const }] } };
    const openUnsettled = (now?: () => number, state: unknown = unsettled) => {
      const spine = open(now);
      vi.spyOn(spine.checkStates, "stateFor").mockReturnValue(state as never);
      writeSampleRate(spine.hdb.db, 0);
      return spine;
    };
    const again = (spine: RoutingSpine, run: Run) => spine.runs.get(run.id)!;
    const asksOwner = (spine: RoutingSpine, run: Run) => spine.chains.ownerAcceptState(again(spine, run)).due;
    const LEAD = { botId: "lead", threadId: "t-lead" };
    /** Another run the lead asked for in that conversation, still going. */
    const goingFor = (spine: RoutingSpine) => {
      const { id } = spine.delegations.open({ botId: "other-bot", roleId: "builder", threadId: "t-other", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: LEAD, request: REQUEST });
      return spine.runs.transition(id, "running");
    };

    it("holds the work for the lead's word, and that word settles it", () => {
      const spine = openUnsettled();
      const { run, settled } = executor(spine, shown, { level: "easy" });
      expect(settled?.reply).toContain("It changed tests that judge it: total.test.ts");
      expect(spine.chains.integrateRefusal(run)).toMatch(/waits for your word.*total\.test\.ts.*request_review/s);
      expect(spine.chains.leadApproves(run)).toBe(true);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
      expect(asksOwner(spine, run)).toBe(false);
    });

    it("is not the lead's to judge when its own bot made some of it, or nobody knows who did", () => {
      const spine = openUnsettled();
      const earlier = spine.delegations.open({ botId: "lead", roleId: "builder", threadId: "t-earlier", requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"], requester: { botId: "other-lead", threadId: "t-o" }, request: REQUEST });
      for (const alsoBy of [earlier.id, "nobody-knows"]) {
        const { run } = executor(spine, shown, { level: "easy", alsoBy });
        expect(run).toMatchObject({ leadRead: null, reviewState: "pending" });
        expect(spine.chains.leadApproves(run)).toBe(false);
      }
    });

    it("starts the lead's time when it is woken, not when the work ends, and keeps it over other changes and a restart", async () => {
      let now = NOW;
      const dataDir = mkdtempSync(join(tmpdir(), "omb-lead-time-"));
      let spine = startRoutingSpine({ dataDir, appVersion: "9.9.9", now: () => now });
      vi.spyOn(spine.checkStates, "stateFor").mockReturnValue(unsettled as never);
      writeSampleRate(spine.hdb.db, 0);
      const { run } = executor(spine, shown, { level: "easy" });
      // Its wake is held for hours while another run goes on.
      goingFor(spine);
      for (let quarter = 0; quarter < 20; quarter++) {
        now += LEAD_READS_MS;
        await spine.timers.fireDue();
        expect(asksOwner(spine, run)).toBe(false);
      }
      spine.chains.leadTold(LEAD);
      now += LEAD_READS_MS - 1;
      spine.chains.leadTold(LEAD);
      stopRoutingSpine();
      spine = startRoutingSpine({ dataDir, appVersion: "9.9.9", now: () => now });
      expect(asksOwner(spine, run)).toBe(false);
      now += 1;
      await spine.timers.fireDue();
      expect(asksOwner(spine, run)).toBe(true);
      // The lead may still say it, and then nobody is asked.
      expect(spine.chains.leadApproves(again(spine, run))).toBe(true);
      expect(asksOwner(spine, run)).toBe(false);
    });

    it("asks the owner when the run that would have woken the lead now waits itself", async () => {
      let now = NOW;
      const spine = openUnsettled(() => now);
      const { run } = executor(spine, shown, { level: "easy" });
      const other = goingFor(spine);
      now += LEAD_READS_MS;
      await spine.timers.fireDue();
      expect(asksOwner(spine, run)).toBe(false);
      spine.runs.transition(other.id, "waiting", { waitKind: "quota" });
      now += LEAD_READS_MS;
      await spine.timers.fireDue();
      expect(asksOwner(spine, run)).toBe(true);
    });

    it("holds the lead's word to the tests it was about", () => {
      const spine = openUnsettled();
      const { run } = executor(spine, shown, { level: "easy" });
      const merged = (...files: { path: string; why: string }[]) =>
        spine.runs.checkRounds.record(run.id, "ws-merge", { ...unsettled, sha: "e".repeat(40), ownChecks: { count: files.length, files } } as never);
      expect(spine.chains.leadApproves(run)).toBe(true);
      // The merge shows the same test: the word holds.
      merged(...ownChecks.files);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
      // Another one it can read: it says so again, about both.
      merged({ path: "tax.test.ts", why: "edited" });
      expect(spine.chains.integrateRefusal(again(spine, run))).toMatch(/waits for your word.*tax\.test\.ts/s);
      expect(spine.chains.leadApproves(again(spine, run))).toBe(true);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
      // One that the change does not show is not its to judge.
      merged({ path: "vitest.config.ts", why: "settings" });
      expect(spine.chains.integrateRefusal(again(spine, run))).toContain("only the owner can accept it");
      expect(spine.chains.leadApproves(again(spine, run))).toBe(false);
    });

    it("takes the lead's word on what only the merge showed", () => {
      const { kind: _kind, ...rest } = unsettled;
      const spine = openUnsettled(undefined, { ...rest, kind: "passed", onlyChecks: false, startChecks: { ...unsettled.startChecks, outcome: "passed", commands: [test] } });
      const { run } = executor(spine, shown, { level: "easy" });
      expect(spine.chains.integrateRefusal(run)).toBeNull();
      expect(spine.chains.leadApproves(run)).toBe(false);
      spine.runs.checkRounds.record(run.id, "ws-merge", { ...unsettled, sha: "e".repeat(40) });
      expect(spine.chains.integrateRefusal(run)).toContain("waits for your word");
      expect(asksOwner(spine, run)).toBe(false);
      expect(spine.chains.leadApproves(run)).toBe(true);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
    });

    it("takes the lead's word when the second bot it was drawn for could not read it", () => {
      const spine = openUnsettled();
      writeSampleRate(spine.hdb.db, 1);
      const { run } = executor(spine, shown, { level: "easy" });
      spine.chains.nobodyToReview(run.id, "no_reviewer", "no other bot is bound", false);
      const { report } = payloadOf(spine, `chain_end:${run.id}`) as unknown as ChainEndWake;
      expect(report).toContain("You are its reader.");
      expect(report).not.toContain("only the owner");
      expect(spine.chains.integrateRefusal(again(spine, run))).toContain("waits for your word");
      expect(spine.chains.leadApproves(again(spine, run))).toBe(true);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
      spine.hdb.db.prepare("UPDATE review_chains SET unreviewed_for = NULL, end_reason = 'the review failed' WHERE id = ?").run(run.id);
      expect(spine.chains.integrateRefusal(again(spine, run))).toBeNull();
    });

    it("never lets the lead's word stand over the owner's", () => {
      const spine = openUnsettled();
      const { run } = executor(spine, shown, { level: "easy" });
      spine.runs.markWrong(run.id, "it drops the last line");
      expect(spine.chains.leadApproves(again(spine, run))).toBe(false);
      spine.runs.markWrong(run.id, null);
      expect(spine.chains.leadApproves(again(spine, run))).toBe(true);
      expect(spine.runs.reviewedByAnother(again(spine, run))).toBe(true);
      spine.runs.markWrong(run.id, "it drops the last line");
      expect(spine.chains.integrateRefusal(again(spine, run))).toContain("only the owner can accept it");
      // What the routing report counts by, too.
      expect(spine.runs.reviewedByAnother(again(spine, run))).toBe(false);
    });
  });

  it("never calls drawn work unread once a review found it wrong and nobody can read the rework", async () => {
    const spine = open();
    bindReviewer(spine);
    // Reviewed work with no work copy, made the drawn chain that easy work has.
    const { run } = executor(spine, result(), { risk: highRisk });
    spine.hdb.db.prepare("UPDATE review_chains SET sampled = 1, risk = 'normal' WHERE id = ?").run(run.id);
    runQueued(spine, (await queuedReview(spine, run.id)).id, "rev-bot", changes([BLOCKING]));
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!.runId;
    runQueued(spine, rework, "builder-bot", result());
    spine.chains.nobodyToReview(run.id, "no_reviewer", "no other bot is bound", false);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", workRunId: rework });
    for (const id of [run.id, rework]) expect(spine.runs.get(id)!.leadRead).toBeNull();
    expect((payloadOf(spine, `chain_end:${run.id}`) as unknown as ChainEndWake).report).not.toContain("You are its reader.");
  });

  it("sends a second bot when only the worker says that the tests passed", () => {
    const spine = open();
    writeSampleRate(spine.hdb.db, 0);
    const claimed = { ...shown, checkState: { kind: "passed" as const, sha: STAMP.headSha, onlyChecks: false, commands: [{ kind: "test" as const, command: "pnpm test", outcome: "passed" as const }] } };
    expect(executor(spine, claimed, { level: "easy" }).run.reviewState).toBe("pending");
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

describe("a review with no reviewer waits visibly, never fails (reviewer lookup plan)", () => {
  /** Needs you's item, derived from the chains as the runtime derives it;
   * `bots`: every bot there is; `refused`: bots the leads may not reach. */
  function waitingItem(spine: RoutingSpine, bots: string[], refused: Record<string, string> = {}): NeedsYouReviewItem | null {
    const [facts] = spineReviewWaitingFacts(spine, { roles: roles(spine), bots, refusal: () => (botId) => refused[botId] ?? null });
    return (facts ? reviewWaitingItem(facts) : null) as NeedsYouReviewItem | null;
  }
  const leadNotices = (spine: RoutingSpine) => outbox(spine).filter((row) => row.key.startsWith("review_waiting:"));
  /** A verifier run the lead gave `botId` by name, outside any chain (its manual QA). */
  function manualQa(spine: RoutingSpine, botId: string, lead = "lead") {
    return spine.delegations.open({ botId, roleId: "verifier", threadId: `t-qa-${++threads}`, requested: { instanceId: "acct-b", model: "beta-1" }, audience: ["owner"],
      requester: { botId: lead, threadId: "t-lead" }, request: REQUEST });
  }
  /** The capacity queue's drain over the runtime's own functions
   * (queuedRunCandidates, settleUnservable): `refused` bots the leads may
   * not reach, `gone` bots that no longer exist. What it found unservable. */
  function drain(spine: RoutingSpine, refused: Record<string, string>, gone: readonly string[] = []) {
    const access = { bot: (botId: string) => (gone.includes(botId) ? null : { id: botId }), refusal: () => (botId: string) => refused[botId] ?? null };
    const plan = spine.queue.plan({ candidates: (entry) => queuedRunCandidates(spine, entry, roles(spine), access), free: () => 0, runsToday: () => 0 });
    settleUnservable(spine, plan.unservable);
    return plan.unservable.map(({ entry, cause }) => [entry.ref, cause]);
  }

  it("S1: a default install waits, the owner gets one blocking item listing usable bots, binding one starts the review, the lead heard once", async () => {
    const spine = open();
    manualQa(spine, "qa-bot");
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting" });
    const item = waitingItem(spine, ["lead", "qa-bot", "builder-bot"])!;
    expect(item).toMatchObject({ id: "reviews:no_reviewer", kind: "review_waiting", blocking: true, durable: true, where: null,
      review: { reason: "no_reviewer", roleId: "verifier", held: 1, chains: 1 } });
    // No bot preselected; neither the lead nor the bot that did the held work
    // is offered. The manual QA counts; no chain step does.
    expect(item.review.bots.map((bot) => [bot.botId, bot.delegations, bot.didHeldWork])).toEqual([["qa-bot", 1, false]]);
    // What binding also changes, checked against today's roles: it serves
    // no role now, so its chats would route as verifier, it would stop
    // delegating (verifier may not), and bot_id-only work would run as verifier.
    expect(item.review.bots[0]!.binding).toEqual({ sessionRole: { from: "general" }, stopsDelegating: true, botIdOnly: "as_role" });
    expect(spine.roles.bindBot("verifier", "qa-bot", { botExists: () => true })).toEqual({ added: true });
    expect(await reconcileReviews(spine, context())).toEqual([expect.objectContaining({ kind: "queued" })]);
    expect(spine.chains.get(run.id)).toMatchObject({ waiting: null, waitingReason: null });
    expect(waitingItem(spine, ["lead", "qa-bot", "builder-bot"])).toBeNull();
    expect(leadNotices(spine)).toHaveLength(1);
  });

  it("S5: a bound designer is never picked; the chain waits for a verifier bot", async () => {
    const spine = open();
    bindReviewer(spine, "designer", ["d-bot"]);
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
    expect(spine.runs.list({ parentRunId: run.id })).toEqual([]);
    expect(spine.chains.get(run.id)!.waitingReason).toBe("no_reviewer");
  });

  it("S6: a bound verifier that is deleted, hidden or out of the lead's reach before the start is not used; the chain waits and the item does not offer it", async () => {
    let spine: RoutingSpine | null = null;
    for (const why of ["that bot belongs to a different section or is unavailable", "that bot is not on this bot's allowed peers"]) {
      stopRoutingSpine();
      spine = open();
      bindReviewer(spine);
      const { run } = executor(spine, result(), { risk: highRisk });
      expect(await ensureReview(spine, context(FULL_POOL, { "rev-bot": why }), run.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
      expect(waitingItem(spine, ["lead", "rev-bot", "other-bot"], { "rev-bot": why })!.review.bots.map((bot) => bot.botId)).toEqual(["other-bot"]);
    }
    // Deleted: its bindings go with it.
    expect(spine!.roles.forgetBots((botId) => botId === "rev-bot")).toEqual(["rev-bot"]);
    expect(roles(spine!).find((role) => role.roleId === "verifier")!.bots).toEqual([]);
    expect(spine!.roles.forgetBots((botId) => botId === "rev-bot")).toEqual([]);
  });

  it("S7: a queued review whose reviewer became unusable leaves the line and waits again, using no attempt; another role's queued run still fails", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    expect(drain(spine, { "rev-bot": "that bot belongs to a different section or is unavailable" })).toEqual([[review.id, "no_usable_bot"]]);
    expect(spine.runs.get(review.id)).toMatchObject({ status: "cancelled" });
    expect(spine.runs.transitions(review.id).at(-1)?.reason).toBe(REVIEWER_UNUSABLE);
    expect(spine.queue.get("run", review.id)).toBeNull();
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_reviewer" });
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    expect(chainEnds(spine)).toEqual([]);
    expect(leadNotices(spine)).toHaveLength(1);
    // The reviewer is usable again: the next start queues a new review.
    expect((await queuedReview(spine, run.id)).id).not.toBe(review.id);
    // A run queued on a role that is not a review: not a chain step, so it
    // keeps today's behaviour (the caller fails it).
    const other = spine.runs.atomic(() => {
      const waiting = spine.delegations.openWaiting({ roleId: "builder", requested: { instanceId: "acct-a", model: "alpha-1" }, selectionSource: "router_top", request: REQUEST,
        requester: { botId: "lead", threadId: "t-lead" }, audience: ["owner"] });
      spine.queue.enqueue({ kind: "run", ref: waiting.id, target: { kind: "role", id: "builder" } });
      return waiting;
    });
    expect(drain(spine, {})).toEqual([[other.id, "no_usable_bot"]]);
    expect(spine.runs.get(other.id)).toMatchObject({ status: "failed", failureClass: "not_started" });
  });

  it("only a missing usable bot sends a queued review back to waiting: a gone lead fails it, as any queued run, and never waits no_reviewer", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    expect(drain(spine, {}, ["lead"])).toEqual([[review.id, "lead_gone"]]);
    expect(spine.runs.get(review.id)).toMatchObject({ status: "failed" });
    expect(spine.chains.get(run.id)!.waitingReason).toBe("review_failed");
    expect(leadNotices(spine)).toEqual([]);
  });

  it("a review whose bot became unusable between the plan and its dispatch leaves the line too; another run fails there", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    const review = await queuedReview(spine, run.id);
    const internal = createDelegateInternal({ spine: () => spine, bot: (botId: string) => (botId === "lead" ? { id: "lead" } : null), owner: () => ({}),
      handoffRefusal: () => null } as never);
    expect(internal.dispatchQueued(spine.queue.get("run", review.id)!, "rev-bot")).toBeNull();
    expect(spine.runs.get(review.id)).toMatchObject({ status: "cancelled" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_reviewer" });
    const other = spine.runs.atomic(() => {
      const waiting = spine.delegations.openWaiting({ roleId: "builder", requested: { instanceId: "acct-a", model: "alpha-1" }, selectionSource: "router_top", request: REQUEST,
        requester: { botId: "lead", threadId: "t-lead" }, audience: ["owner"] });
      spine.queue.enqueue({ kind: "run", ref: waiting.id, target: { kind: "role", id: "builder" }, payload: { title: "T", request: REQUEST, depth: 0, origin: null } });
      return waiting;
    });
    internal.dispatchQueued(spine.queue.get("run", other.id)!, "builder-bot");
    expect(spine.runs.get(other.id)).toMatchObject({ status: "failed", failureClass: "not_started" });
  });

  it("a review that can never start does not wait: a gone lead, or a gone workspace, ends the chain unreviewed and wakes the lead; no once-per-install notice", async () => {
    const spine = open();
    bindReviewer(spine);
    const gone = executor(spine, result(), { risk: highRisk }).run;
    expect(await ensureReview(spine, context(FULL_POOL, {}, ["lead"]), gone.id)).toMatchObject({ kind: "ended", why: expect.stringContaining("is gone") });
    expect(spine.chains.get(gone.id)).toMatchObject({ state: "unreviewed", waitingReason: null, endReason: expect.stringContaining("the lead that asked for the work (lead) is gone") });
    const stamped = executor(spine, result({ workspace: STAMP }), { risk: highRisk }).run;
    expect(await ensureReview(spine, context(), stamped.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(stamped.id)).toMatchObject({ state: "unreviewed", endReason: expect.stringContaining("workspace of run") });
    expect(chainEnds(spine).map((row) => row.key)).toEqual([`chain_end:${gone.id}`, `chain_end:${stamped.id}`]);
    expect(outbox(spine).filter((row) => row.kind === "notify_owner")).toEqual([]);
    expect(leadNotices(spine)).toEqual([]);
  });

  it("0085 puts the verifier's stored writer class back to reader, as a new version, and leaves a reading verifier alone", () => {
    const spine = open();
    const db = spine.hdb.db;
    const latest = () => db.prepare("SELECT version, writer_class, created_by FROM role_definitions WHERE role_id = 'verifier' ORDER BY version DESC LIMIT 1").get() as { version: number; writer_class: string; created_by: string };
    const before = latest().version;
    migration0085ReviewWaitingReason.data!(db);
    expect(latest().version).toBe(before);
    // An install whose verifier an earlier edit made write.
    db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
      SELECT role_id, version + 1, 'writer', may_delegate, output_schema, assurance_json, created_at, 'owner' FROM role_definitions WHERE role_id = 'verifier' AND version = ?`).run(before);
    migration0085ReviewWaitingReason.data!(db);
    expect(latest()).toEqual({ version: before + 2, writer_class: "reader", created_by: "seed" });
    expect(reviewRoleOf(roles(spine))?.roleId).toBe("verifier");
  });

  it("S2: ahead of need, the owner's item is there while a live run's review would wait, says reviews will wait, and leaves once a bot is usable", () => {
    const spine = open();
    const live = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: `t-live-${++threads}`, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"],
      requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST, risk: highRisk });
    // A low-risk run never needs a review (doing roles are off at low).
    spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: `t-low-${++threads}`, requested: { instanceId: "acct-a", model: "alpha-1" }, audience: ["owner"],
      requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST, risk: lowRisk });
    const item = waitingItem(spine, ["lead", "qa-bot", "builder-bot"])!;
    expect(item).toMatchObject({ blocking: true, review: { held: 0, chains: 0, ahead: 1 } });
    expect(item.review.bots.map((bot) => [bot.botId, bot.didHeldWork])).toEqual([["qa-bot", false]]);
    // Bound but hidden for this lead: still there. Usable: gone.
    spine.roles.bindBot("verifier", "qa-bot", { botExists: () => true });
    expect(waitingItem(spine, ["lead", "qa-bot"], { "qa-bot": "hidden" })).toMatchObject({ review: { ahead: 1 } });
    expect(waitingItem(spine, ["lead", "qa-bot"])).toBeNull();
    // Unbound again, and the run ends with nothing to review: no live run
    // and no chain, so no item.
    spine.roles.forgetBots((botId) => botId === "qa-bot");
    expect(waitingItem(spine, ["lead"])).not.toBeNull();
    spine.runs.transition(live.id, "cancelled", { reason: "the owner cancelled it" });
    expect(waitingItem(spine, ["lead"])).toBeNull();
  });

  it("is built from the waiting chains even with no reviewing role, and says so", () => {
    const facts = { reason: "no_reviewer" as const, chains: [{ chainId: "c", createdAt: 5, requesterBotId: "lead", held: 1, heldWorkBots: [], work: { runId: "c", title: null } }], ahead: [], role: null, roles: [], tiers: TIERS,
      bots: ["lead", "qa-bot"], refusal: () => () => null, delegations: () => 0 };
    expect(reviewWaitingItem(facts)).toMatchObject({ blocking: true, review: { roleId: "verifier", remedy: "bind", roleMissing: true, held: 1, bots: [] } });
  });

  it("S8: a reviewer hidden at the start is picked up by the recheck once it is shown again", async () => {
    const spine = open();
    bindReviewer(spine);
    const { run } = executor(spine, result(), { risk: highRisk });
    expect(await ensureReview(spine, context(FULL_POOL, { "rev-bot": "that bot belongs to a different section or is unavailable" }), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.timers.pending({ kind: "review_recheck", ref: run.id })).toHaveLength(1);
    // The review_recheck timer's start, the bot shown again.
    expect(await ensureReview(spine, context(), run.id)).toMatchObject({ kind: "queued" });
  });

  it("S10: the Chief of Staff bound to verifier never reviews its own chains, and reviews another lead's", async () => {
    const spine = open();
    bindReviewer(spine, "verifier", ["cos"]);
    const own = executor(spine, result(), { risk: highRisk, lead: "cos", leadThread: "t-cos" }).run;
    const other = executor(spine, result(), { risk: highRisk }).run;
    expect(await ensureReview(spine, context(), own.id)).toMatchObject({ kind: "waiting", why: expect.stringContaining("no reviewer") });
    expect(await ensureReview(spine, context(), other.id)).toMatchObject({ kind: "queued" });
    expect(usableRoleBots({ bots: ["cos"] }, "cos", () => null).usable).toEqual([]);
    expect(usableRoleBots({ bots: ["cos"] }, "lead", () => null).usable).toEqual(["cos"]);
  });

  it("S12: after a restart the item is derived again, the lead's notice is not repeated, and the boot reconcile tries again", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-review-chain-"));
    let spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    const { run } = executor(spine, result(), { risk: highRisk });
    await ensureReview(spine, context(), run.id);
    stopRoutingSpine();
    spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
    expect(waitingItem(spine, ["lead", "qa-bot"])).toMatchObject({ review: { held: 1, chains: 1, bots: [{ botId: "qa-bot" }] } });
    expect(await reconcileReviews(spine, context())).toEqual([expect.objectContaining({ kind: "waiting" })]);
    expect(leadNotices(spine)).toHaveLength(1);
  });

  it("S13: Bind adds one binding and keeps the rest, so an open Settings edit loses nothing; it refuses the lead role, an unknown bot or role", () => {
    const spine = open();
    bindReviewer(spine, "verifier", ["a-bot"]);
    bindReviewer(spine, "builder", ["builder-bot"]);
    const context = { botExists: (botId: string) => botId !== "ghost" };
    expect(spine.roles.bindBot("verifier", "b-bot", context)).toEqual({ added: true });
    expect(spine.roles.bindBot("verifier", "b-bot", context)).toEqual({ added: false });
    expect(roles(spine).find((role) => role.roleId === "verifier")!.bots).toEqual(["a-bot", "b-bot"]);
    expect(roles(spine).find((role) => role.roleId === "builder")!.bots).toEqual(["builder-bot"]);
    for (const [roleId, botId, status] of [["lead", "b-bot", 409], ["verifier", "ghost", 404], ["nobody", "b-bot", 404]] as const) {
      expect(() => spine.roles.bindBot(roleId, botId, context)).toThrow(expect.objectContaining({ status }) as unknown as RoleEditError);
    }
  });

  it("S15: the verifier's writer class cannot be edited away from reader; its other fields can", () => {
    const spine = open();
    const edit = { botExists: () => true };
    expect(() => spine.roles.patchRoles([{ roleId: "verifier", writerClass: "writer" }], edit)).toThrow(/writer class stays reader/);
    expect(() => spine.roles.patchRoles([{ roleId: "verifier", writerClass: "none" }], edit)).toThrow(RoleEditError);
    spine.roles.patchRoles([{ roleId: "verifier", writerClass: "reader", mayDelegate: false }], edit);
    expect(roles(spine).find((role) => role.roleId === "verifier")).toMatchObject({ writerClass: "reader" });
  });

  it("warns the lead at delegate time when the work's frozen policy can require a review and no verifier bot is usable for it", () => {
    const always = { low: { review: "off", rounds: 0, diversity: "preferred" }, normal: { review: "lasting", rounds: 1, diversity: "preferred" }, high: { review: "always", rounds: 2, diversity: "required" } } as const;
    const root = (level: RunRisk["level"]) => ({ parentRunId: null, botId: "builder-bot", assurance: always, risk: { ...highRisk, level } });
    const unbound = [verifier({ bots: [] })];
    expect(noReviewerNote(root("high"), unbound, "lead", () => null)).toMatch(/^No bot can review this work for you now \(the verifier role/);
    // Where an independent review is only preferred, the work goes on.
    expect(noReviewerNote(root("high"), unbound, "lead", () => null)).toContain("the review waits until the owner binds one");
    expect(noReviewerNote(root("normal"), unbound, "lead", () => null)).toContain("at risk normal, the work goes on without a review and its result says so");
    // The only bound verifier is the bot that does the work.
    expect(noReviewerNote(root("high"), [verifier({ bots: ["builder-bot"] })], "lead", () => null)).not.toBeNull();
    // Off at its risk, a child run, a run with no policy: nothing to say.
    expect(noReviewerNote(root("low"), unbound, "lead", () => null)).toBeNull();
    expect(noReviewerNote({ ...root("high"), parentRunId: "p" }, unbound, "lead", () => null)).toBeNull();
    expect(noReviewerNote({ ...root("high"), assurance: null }, unbound, "lead", () => null)).toBeNull();
    // A verifier bot the lead may use: nothing; only the lead itself, or one it cannot reach: the note.
    expect(noReviewerNote(root("high"), [verifier()], "lead", () => null)).toBeNull();
    expect(noReviewerNote(root("high"), [verifier({ bots: ["lead"] })], "lead", () => null)).not.toBeNull();
    expect(noReviewerNote(root("high"), [verifier()], "lead", () => "hidden")).not.toBeNull();
  });

  it("says what binding also changes only where it is true", () => {
    const builder = verifier({ roleId: "builder", writerClass: "writer", bots: ["busy-bot"], mayDelegate: true });
    const all = [verifier({ bots: [] }), builder, verifier({ roleId: "general", writerClass: "none", bots: [] })];
    // Serves builder (may delegate): its chats go on as builder's, it keeps delegating, bot_id-only work then needs a role.
    expect(bindingEffects(all[0]!, all, "busy-bot")).toEqual({ botIdOnly: "needs_role" });
  });
});
