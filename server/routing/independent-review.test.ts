// Nobody reviews their own work: a review is never done by a bot, or by a
// model, that took part in making it. Spine tests over a real hattera.db, as
// review-chain.test.ts: no engine, server or keychain. Neutral names only
// (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability, type PoolEntry } from "../../shared/routing.ts";
import { queuedRunCandidates } from "./delegate-internal.ts";
import type { DelegatedResult, DelegateRequest } from "./delegate.ts";
import { runItems } from "../needs-you/runs.ts";
import { reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { deliveredNotices } from "../workspaces/notices.ts";
import { compareModels } from "./independence.ts";
import { MODEL_WAIT_MS } from "./review-chain.ts";
import { ensureReview, type ReviewStartContext } from "./review-start.ts";
import type { RunRisk } from "./risk.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import { settleDelegatedRun, startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const TIERS = ["economy", "standard", "premium"];
const NOW = 1_800_000_000_000;

function entry(instanceId: string, model: string, vendor: string | null, tier = "standard"): PoolEntry {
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

/** The maker's model, and another vendor's. */
const MAKER = entry("acct-a", "a-mid", "vendor-a");
const OTHER = entry("acct-b", "b-mid", "vendor-b");

const open = (now?: () => number): RoutingSpine =>
  startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-independent-review-")), appVersion: "9.9.9", ...(now ? { now } : {}) });
const roles = (spine: RoutingSpine) => spine.roles.list({ chiefBotIds: [] });
const bind = (spine: RoutingSpine, bots: string[]) => void spine.roles.patchRoles([{ roleId: "verifier", bots }], { tiers: spine.pool.tiers(), botExists: () => true });
const context = (entries: PoolEntry[]): ReviewStartContext => ({ world: () => world(entries), roles, refusal: () => () => null, botExists: () => true });

const result = (overrides: Partial<DelegatedResult> = {}): DelegatedResult =>
  ({ status: "done", summary: "fixed the parser", artifacts: ["src/parser.ts"], openQuestions: [], proposedSplit: [], ...overrides });
const highRisk: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };
const REQUEST: DelegateRequest = { title: "Fix the parser", brief: { goal: "Make the parser accept trailing commas", doneCheck: "the parser tests pass" } };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };

let threads = 0;
interface WorkOptions { risk?: RunRisk; model?: string; reports?: string; botId?: string; previousRunId?: string; preferred?: boolean }
/** Delegated work done on `model`, whose engine reports `reports`. High risk
 * by default: reviewed with no workspace to check out. */
function work(spine: RoutingSpine, options: WorkOptions = {}): Run {
  const threadId = `t-work-${++threads}`;
  const botId = options.botId ?? "builder-bot";
  const run = spine.delegations.open({ botId, roleId: "builder", threadId, requested: { instanceId: "acct-a", model: options.model ?? "a-mid" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST, risk: options.risk ?? highRisk,
    ...(options.previousRunId ? { previousRunId: options.previousRunId } : {}) });
  spine.delegations.starting(threadId);
  if (options.reports) spine.runs.recordActual(run.id, { actualModel: options.reports, actualSource: "engine_reported" });
  expect(spine.delegations.submit(threadId, botId, result()).ok).toBe(true);
  settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
  // Normal risk's policy only prefers another reviewer; its review needs a
  // workspace, so the chain takes that level's policy here.
  if (options.preferred) spine.hdb.db.prepare("UPDATE review_chains SET risk = 'normal', diversity = 'preferred' WHERE id = ?").run(run.id);
  return spine.runs.get(run.id)!;
}

/** A queued chain run taken off the line, run by `botId` on a model its
 * engine reports as `reports`, and settled with `submitted`. */
function take(spine: RoutingSpine, runId: string, botId: string, submitted: DelegatedResult, reports?: string): void {
  const threadId = `t-step-${++threads}`;
  spine.runs.atomic(() => {
    spine.delegations.assign(runId, botId, threadId);
    spine.queue.remove("run", runId);
  });
  spine.delegations.starting(threadId);
  if (reports) spine.runs.recordActual(runId, { actualModel: reports, actualSource: "engine_reported" });
  expect(spine.delegations.submit(threadId, botId, submitted)).toMatchObject({ ok: true });
  settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
}
const approve = result({ summary: "looks right", review: { verdict: "approve", findings: [] } });
const changes = result({ summary: "a problem", review: { verdict: "changes", findings: [{ severity: "blocking", text: "a comma is refused", evidence: "src/parser.ts:41" }] } });
async function start(spine: RoutingSpine, chainId: string, entries: PoolEntry[]): Promise<Run> {
  const started = await ensureReview(spine, context(entries), chainId);
  expect(started).toMatchObject({ kind: "queued" });
  return spine.runs.get((started as { runId: string }).runId)!;
}
const rows = (spine: RoutingSpine, like: string) => spine.hdb.db.prepare("SELECT key, kind, payload_json FROM outbox WHERE key LIKE ? ORDER BY rowid").all(like) as { key: string; kind: string; payload_json: string }[];

const reviews = (spine: RoutingSpine, chainId: string) => spine.chains.steps(chainId).filter((step) => step.step === "review");

describe("a review is never done by the bot that did the work", () => {
  it("queues no review when the only bot of the reviewing role made the work", async () => {
    const spine = open();
    bind(spine, ["builder-bot"]);
    const run = work(spine);
    await ensureReview(spine, context([MAKER, OTHER]), run.id);
    expect(reviews(spine, run.id)).toEqual([]);
  });

  it("offers a queued review to the role's other bots only", async () => {
    const spine = open();
    bind(spine, ["builder-bot", "rev-bot"]);
    const run = work(spine);
    await ensureReview(spine, context([MAKER, OTHER]), run.id);
    const queued = spine.queue.get("run", reviews(spine, run.id)[0]!.runId)!;
    expect(queuedRunCandidates(spine, queued, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null })).toEqual({ bots: ["rev-bot"] });
  });
});

describe("a review is never done by the model that did the work", () => {
  it("queues no review when the pool holds only the maker's model", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine);
    await ensureReview(spine, context([MAKER]), run.id);
    expect(reviews(spine, run.id)).toEqual([]);
  });

  it("takes a listed name and the exact model its engine reports as one model", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { model: "short", reports: "exact-1" });
    await ensureReview(spine, context([entry("acct-a", "short", "vendor-a")]), run.id);
    expect(reviews(spine, run.id)).toEqual([]);
  });

  it("takes the other model before the maker's short name", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { model: "short", reports: "exact-1" });
    await ensureReview(spine, context([entry("acct-a", "short", "vendor-a"), entry("acct-a", "z-other", "vendor-a")]), run.id);
    const [review] = reviews(spine, run.id);
    expect(spine.runs.get(review!.runId)!.requested.model).toBe("z-other");
  });

  it("does not take a verdict from a reviewer whose engine reports the maker's model: nothing reads as an approval, and the other model is asked", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { model: "exact-1", reports: "exact-1" });
    const pool = [entry("acct-a", "exact-1", "vendor-a"), entry("acct-a", "a-short", "vendor-a"), entry("acct-a", "z-other", "vendor-a")];
    // Nobody knows yet what the short name stands for.
    const first = await start(spine, run.id, pool);
    expect(first.requested.model).toBe("a-short");
    expect(reviews(spine, run.id)[0]!.diversity).toMatchObject({ met: null });
    take(spine, first.id, "rev-bot", approve, "exact-1");
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: null, outcome: null, independence: "same", reviewerBotId: "rev-bot", reviewerModel: "exact-1" });
    expect(spine.runs.get(run.id)!.reviewState).toBe("pending");
    expect(rows(spine, "start_review:after:%")).toHaveLength(1);
    // The round goes on with somebody else.
    const second = await start(spine, run.id, pool);
    expect(second.requested.model).toBe("z-other");
    take(spine, second.id, "rev-bot", approve, "exact-2");
    expect(reviews(spine, run.id)[1]).toMatchObject({ verdict: "approve", outcome: "passed", independence: "independent", reviewerBotId: "rev-bot", reviewerModel: "exact-2" });
    expect(spine.runs.get(run.id)!.reviewState).toBe("passed");
  });

  it("does not take a verdict when the reviewer's engine does not say what it ran on: not known is never independent", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { reports: "a-mid", preferred: true });
    const pool = [MAKER, entry("acct-a", "a-other", "vendor-a")];
    const review = await start(spine, run.id, pool);
    take(spine, review.id, "rev-bot", approve);
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: null, outcome: null, independence: "unconfirmed", reviewerModel: null });
    expect(await ensureReview(spine, context(pool), run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model" });
    // Later work does not pay for that engine's review again.
    const later = work(spine, { reports: "a-mid", preferred: true });
    expect(await ensureReview(spine, context(pool), later.id)).toMatchObject({ kind: "ended" });
    expect(reviews(spine, later.id)).toEqual([]);
  });

  it("does not start a review nothing could settle: another name of the same vendor, or of an unknown one, on another engine", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    for (const vendor of ["vendor-a", null]) {
      const run = work(spine, { reports: "a-mid", preferred: true });
      expect(await ensureReview(spine, context([MAKER, entry("acct-z", "prefix/a-mid", vendor)]), run.id)).toMatchObject({ kind: "ended" });
      expect(reviews(spine, run.id)).toEqual([]);
    }
  });

  it("counts two models as different only by their vendors, or by one engine's two reported ids", () => {
    const side = (instanceId: string, model: string, exact: string[] = [], vendor: string | null = "vendor-a", driver: string | null = `${instanceId}-driver`) => ({ asked: [{ instanceId, model }], exact, vendor, driver });
    expect(compareModels(side("a", "short", ["exact-1"]), side("a", "exact-1"))).toBe("same");
    expect(compareModels(side("a", "exact-1"), side("a", "short", ["exact-1"]))).toBe("same");
    expect(compareModels(side("a", "short", ["exact-1"]), side("b", "other", ["exact-1"], "vendor-b"))).toBe("same");
    expect(compareModels(side("a", "m-1"), side("b", "m-1"))).toBe("same");
    // One engine, two reported ids; also when an alias moved between the runs.
    expect(compareModels(side("a", "m-1", ["m-1"]), side("a2", "m-2", ["m-2"], "vendor-a", "a-driver"))).toBe("independent");
    expect(compareModels(side("a", "short", ["exact-1"]), side("a", "short", ["exact-2"]))).toBe("independent");
    // Two engines may write one model in two ways.
    expect(compareModels(side("a", "short", ["exact-1"]), side("b", "x/exact-1", ["x/exact-1"]))).toBe("unconfirmed");
    expect(compareModels(side("a", "m-1", ["m-1"]), side("b", "n-1", ["n-1"], null))).toBe("unconfirmed");
    expect(compareModels(side("a", "m-1"), side("a", "m-2"))).toBe("unconfirmed");
    expect(compareModels(side("a", "auto"), side("b", "auto", [], "vendor-b"))).toBe("unconfirmed");
    expect(compareModels(side("a", "m-1"), side("b", "n-1", [], "vendor-b"))).toBe("independent");
  });
});

describe("everyone who took part in making the work", () => {
  it("keeps the bot and the model of the work a redo follows out of the redo's review", async () => {
    const spine = open();
    bind(spine, ["first-bot", "rev-bot"]);
    const first = work(spine, { botId: "first-bot", model: "a-old" });
    const redo = work(spine, { previousRunId: first.id });
    expect(spine.chains.makers(redo.id).map((maker) => maker.botId).sort()).toEqual(["builder-bot", "first-bot"]);
    const review = await start(spine, redo.id, [MAKER, entry("acct-a", "a-old", "vendor-a"), OTHER]);
    expect(review.requested.model).toBe("b-mid");
    expect(queuedRunCandidates(spine, spine.queue.get("run", review.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
  });

  it("does not count an attempt that ended before it did anything", () => {
    const spine = open();
    const failed = spine.runs.create({ kind: "delegation", requested: { instanceId: "acct-b", model: "b-mid" }, selectionSource: "lead", roleId: "builder", botId: "other-bot", threadId: "t-f", sessionKey: "t-f",
      requester: { botId: "lead", threadId: "t-lead" } });
    spine.runs.transition(failed.id, "running");
    spine.runs.transition(failed.id, "failed", { failureClass: "auth" });
    const run = work(spine, { previousRunId: failed.id });
    expect(spine.chains.makers(run.id).map((maker) => maker.botId)).toEqual(["builder-bot"]);
  });

  it("counts a rework's run for the next round's review", async () => {
    const spine = open();
    bind(spine, ["builder-bot", "rev-bot"]);
    const run = work(spine);
    const review = await start(spine, run.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", changes, "b-mid");
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    // An engine may have run the rework on another model than asked.
    take(spine, rework.runId, "builder-bot", result({ findingResponses: [] }), "c-mid");
    expect(spine.chains.makers(run.id).map((maker) => maker.runId).sort()).toEqual([run.id, rework.runId].sort());
    const next = await start(spine, run.id, [MAKER, OTHER, entry("acct-c", "c-mid", "vendor-c")]);
    expect(next.requested.model).toBe("b-mid");
    expect(queuedRunCandidates(spine, spine.queue.get("run", next.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
  });

  it("counts every slice of a review group", () => {
    const spine = open();
    const one = work(spine);
    const two = work(spine, { botId: "second-bot", model: "a-two" });
    const { chain } = spine.chains.startGroup({ group: spine.chains.ensureGroup({ botId: "lead", threadId: "t-lead" }, "g"), workspaceId: "ws-int", headSha: "a".repeat(40), covered: [one.id, two.id], anchor: two,
      risk: "normal", rounds: 1, diversity: "preferred" });
    expect(spine.chains.makers(chain.id).map((maker) => maker.botId).sort()).toEqual(["builder-bot", "second-bot"]);
  });
});

describe("when nothing independent can review the work", () => {
  it("where another reviewer is only preferred the work goes on: a named state, no approval, the lead told, the owner told once", async () => {
    const spine = open();
    spine.outbox.handle("notify_owner", () => undefined);
    bind(spine, ["rev-bot"]);
    const runs = [work(spine, { preferred: true }), work(spine, { preferred: true })];
    for (const run of runs) {
      expect(await ensureReview(spine, context([MAKER]), run.id)).toMatchObject({ kind: "ended" });
      expect(reviews(spine, run.id)).toEqual([]);
      expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model", accepted: null });
      const now = spine.runs.get(run.id)!;
      expect(now.reviewState).toBe("unreviewed");
      expect(spine.chains.integrateRefusal(now)).toBeNull();
      const [end] = rows(spine, `chain_end:${run.id}`);
      expect(JSON.parse(end!.payload_json)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model", report: expect.stringContaining("This is no approval") });
      // The owner's result item says why, in a field.
      const [item] = runItems({ botExists: () => true, place: () => undefined, mode: () => "both" } as never, [{ run: now, redoneBy: null }], () => null, (found) => spine.chains.ownerAcceptState(found));
      expect(item).toMatchObject({ kind: "result", blocking: false, run: { review: "unreviewed", unreviewedFor: "no_independent_model" } });
    }
    const told = rows(spine, "workspaces:reviews_missing:%");
    expect(told.map((row) => [row.key, row.kind])).toEqual([["workspaces:reviews_missing:no_independent_model", "notify_owner"]]);
    expect(JSON.parse(told[0]!.payload_json)).toMatchObject({ topic: "reviews_missing", message: expect.stringContaining("add a second model") });
    expect(deliveredNotices(spine.hdb.db, 0).filter((notice) => notice.notice.topic === "reviews_missing")).toHaveLength(1);
  });

  it("names the missing bot when the only reviewer did the work", async () => {
    const spine = open();
    bind(spine, ["builder-bot"]);
    const run = work(spine, { preferred: true });
    expect(await ensureReview(spine, context([MAKER, OTHER]), run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ unreviewedFor: "no_reviewer" });
  });

  it("still holds high-risk work, and work a review found wrong, at integrate", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const high = work(spine);
    spine.hdb.db.prepare("UPDATE review_chains SET diversity = 'preferred' WHERE id = ?").run(high.id);
    await ensureReview(spine, context([MAKER]), high.id);
    expect(spine.chains.integrateRefusal(spine.runs.get(high.id)!)).toContain("only the owner can accept it");
    expect(spine.chains.ownerAcceptDue(spine.runs.get(high.id)!)).toBe(true);
    const wrong = work(spine, { preferred: true });
    const review = await start(spine, wrong.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", changes, "b-mid");
    const rework = spine.chains.steps(wrong.id).find((step) => step.step === "rework")!;
    take(spine, rework.runId, "builder-bot", result({ findingResponses: [] }), "a-mid");
    // The other model is gone before the second round.
    await ensureReview(spine, context([MAKER]), wrong.id);
    expect(spine.chains.get(wrong.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model" });
    expect(spine.chains.integrateRefusal(spine.runs.get(rework.runId)!)).not.toBeNull();
  });

  it("where one is required the work stops and asks once; the owner's acceptance answers it and the lead is woken", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine);
    for (let i = 0; i < 2; i += 1) expect(await ensureReview(spine, context([MAKER]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_independent_model", unreviewedFor: null });
    expect(rows(spine, "review_waiting:%").map((row) => row.key)).toEqual([`review_waiting:no_independent_model:${run.id}`]);
    const items = () => spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["lead", "rev-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter((item) => item !== null);
    expect(items()).toMatchObject([{ id: "reviews:no_independent_model", blocking: true, review: { remedy: "pool", held: 1, work: [{ runId: run.id, title: "Fix the parser" }], bots: [] } }]);
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toContain("review is pending");
    expect(spine.chains.ownerAccept(run.id, "read by hand")).toMatchObject({ ok: true });
    expect(items()).toEqual([]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model", accepted: { by: "owner", reason: "read by hand" } });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    expect(JSON.parse(rows(spine, `chain_end:${run.id}`)[0]!.payload_json).report).toContain("accepted without a review by the owner");
    // Nothing is told in general about work the owner was asked about.
    expect(rows(spine, "workspaces:reviews_missing:%")).toEqual([]);
  });

  it("a second model starts a review that waited for one", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine);
    await ensureReview(spine, context([MAKER]), run.id);
    expect((await start(spine, run.id, [MAKER, OTHER])).requested.model).toBe("b-mid");
  });

  it("a required rule on the reviewing role asks the owner too", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    spine.roles.patchRoles([{ roleId: "verifier", diversity: [{ differentFrom: "builder", level: "vendor", required: true }] }], { tiers: spine.pool.tiers(), botExists: () => true });
    const run = work(spine, { preferred: true });
    expect(await ensureReview(spine, context([MAKER, entry("acct-a", "a-other", "vendor-a")]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.waitingReason).toBe("no_independent_model");
  });

  it("waits a bounded time for a model that comes back on its own, then goes on", async () => {
    let clock = NOW;
    const spine = open(() => clock);
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const limited: ReviewStartContext = { ...context([MAKER, OTHER]), world: () => ({ ...world([MAKER, OTHER]), now: clock,
      quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...(key.instanceId === "acct-b" ? { refusal: { reason: "limited" as never, until: null } } : {}) }), snapshotAt: () => null } }) };
    expect(await ensureReview(spine, limited, run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ waitingReason: "model_unavailable", unavailableSince: NOW });
    clock = NOW + MODEL_WAIT_MS - 1;
    expect(await ensureReview(spine, limited, run.id)).toMatchObject({ kind: "waiting" });
    clock = NOW + MODEL_WAIT_MS;
    expect(await ensureReview(spine, limited, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_independent_model" });
  });

  it("does not wait for a model only the owner can sign in", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const signedOut: ReviewStartContext = { ...context([MAKER, OTHER]), world: () => {
      const found = world([MAKER, OTHER]);
      return { ...found, engines: found.engines.map((engine) => (engine.instanceId === "acct-b" ? { ...engine, state: "signed-out" as const } : engine)) };
    } };
    expect(await ensureReview(spine, signedOut, run.id)).toMatchObject({ kind: "ended" });
  });
});
