// Nobody reviews their own work: a review is never done by a bot that took part
// in making it, and by a model that did only when no other of the work's level
// can, which is then told as exactly that. Spine tests over a real hattera.db, as
// review-chain.test.ts: no engine, server or keychain. Neutral names only
// (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import { manualQaNote, noReviewerNote, queuedRunCandidates } from "./delegate-internal.ts";
import type { DelegatedResult, DelegateRequest } from "./delegate.ts";
import { runItems } from "../needs-you/runs.ts";
import { reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { deliveredNotices } from "../workspaces/notices.ts";
import { ranByMaker, readTurns, reviewerKind } from "./independence.ts";
import { matchRecord, readMatchFacts } from "./match-record.ts";
import { notKnown } from "./model-identity.ts";
import { chainLines, MODEL_WAIT_MS, SAMPLE_OWNER_WAIT_MS } from "./review-chain.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { listRunsText } from "./run-tools.ts";
import { ensureReview, type ReviewStartContext } from "./review-start.ts";
import type { RunRisk } from "./risk.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import { noteTurnError, settleDelegatedRun, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const NOW = 1_800_000_000_000;

function entry(instanceId: string, model: string, vendor: string | null, tier = "standard"): FixtureEntry {
  return {
    instanceId, model, variant: "", vendor, vendorSource: "engine", tier, status: "in_pool", place: "host",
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

/** The one identity of a model, known: each id is a model of its own. */
const known = (id: string, maker = "maker-a"): ModelIdentity => ({ known: true, maker, id, name: id, base: id, released: null, source: "engine-listing" });
/** What an engine's report is identified as; an id ending in "?" is one
 * nobody can place. */
const identified = (id: string): ModelIdentity => (id.endsWith("?") ? notKnown("maker-unknown") : known(id));

/** Another bot's review, on this model. */
const by = (id: string) => ({ botId: "rev-bot", turns: [{ instanceId: "acct-a", model: id, identity: known(id) }] });

/** `aliases`: the model a listed name stands for, null when not known; every
 * other name is its own model. */
function world(entries: FixtureEntry[], aliases: Record<string, string | null> = {}): RouterWorld {
  return {
    pool: poolOf(entries.map((found) => {
      const to = found.model in aliases ? aliases[found.model] : found.model;
      return { ...found, ...(to ? { identity: identified(to), resolvesTo: to } : { identity: notKnown("maker-unknown") }) };
    })),
    engines: [...new Set(entries.map((found) => found.instanceId))].map(capability),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
    quota: UNKNOWN_HEADROOM,
    now: NOW,
  };
}

/** The maker's model, and another of its engine. */
const MAKER = entry("acct-a", "alpha-1", "vendor-a");
const OTHER = entry("acct-a", "beta-1", "vendor-a");

/** Normal-risk work is always reviewed here: the seeds review it only when it
 * left a change, which needs a workspace to check out. */
function open(now?: () => number): RoutingSpine {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-independent-review-")), appVersion: "9.9.9", ...(now ? { now } : {}) });
  spine.hdb.db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
    SELECT role_id, version + 1, writer_class, may_delegate, output_schema, ?, created_at, created_by FROM role_definitions WHERE role_id = 'builder' ORDER BY version DESC LIMIT 1`)
    .run(JSON.stringify({ ...DOING_ASSURANCE, normal: { ...DOING_ASSURANCE.normal, review: "always" } }));
  return spine;
}
const roles = (spine: RoutingSpine) => spine.roles.list({ chiefBotIds: [] });
const bind = (spine: RoutingSpine, bots: string[]) => void spine.roles.patchRoles([{ roleId: "verifier", bots }], { botExists: () => true });
const context = (entries: FixtureEntry[], aliases: Record<string, string | null> = {}): ReviewStartContext => ({ world: () => world(entries, aliases), roles, refusal: () => () => null, botExists: () => true });

const result = (overrides: Partial<DelegatedResult> = {}): DelegatedResult =>
  ({ status: "done", summary: "fixed the parser", artifacts: ["src/parser.ts"], openQuestions: [], proposedSplit: [], ...overrides });
const normalRisk: RunRisk = { level: "normal", source: "default", reason: null, raisedAt: null, area: null };
const highRisk: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };
const REQUEST: DelegateRequest = { title: "Fix the parser", brief: { goal: "Make the parser accept trailing commas", doneCheck: "the parser tests pass" } };
const WATCH = { payload: { watch: { toBotId: "builder-bot" } } };

let threads = 0;
interface WorkOptions { risk?: RunRisk; model?: string; reports?: string | null; botId?: string; previousRunId?: string; preferred?: boolean }
/** Delegated work done on `model`, whose engine reports `reports`. High risk
 * by default, reviewed where another model is required; `preferred`: normal
 * risk, where one is only preferred. `reports` null: the engine says nothing. */
function work(spine: RoutingSpine, options: WorkOptions = {}): Run {
  const threadId = `t-work-${++threads}`;
  const botId = options.botId ?? "builder-bot";
  const run = spine.delegations.open({ botId, roleId: "builder", threadId, requested: { instanceId: "acct-a", model: options.model ?? "alpha-1" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" }, request: REQUEST, risk: options.risk ?? (options.preferred ? normalRisk : highRisk),
    ...(options.previousRunId ? { previousRunId: options.previousRunId } : {}) });
  spine.delegations.starting(threadId);
  const reports = options.reports === undefined ? options.model ?? "alpha-1" : options.reports;
  if (reports) spine.runs.recordActual(run.id, { actualModel: reports, actualSource: "engine_reported" }, identified(reports));
  expect(spine.delegations.submit(threadId, botId, result()).ok).toBe(true);
  settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
  return spine.runs.get(run.id)!;
}

/** A queued chain run taken off the line, run by `botId` on a model its
 * engine reports as `reports`, and settled with `submitted`. */
function take(spine: RoutingSpine, runId: string, botId: string, submitted: DelegatedResult, reports?: string, used?: { input: number; output: number }): void {
  const threadId = `t-step-${++threads}`;
  spine.runs.atomic(() => {
    spine.delegations.assign(runId, botId, threadId);
    spine.queue.remove("run", runId);
  });
  spine.delegations.starting(threadId);
  if (reports) spine.runs.recordActual(runId, { actualModel: reports, actualSource: "engine_reported" }, identified(reports));
  if (used) spine.delegations.noteTokens(threadId, botId, used.input, used.output);
  expect(spine.delegations.submit(threadId, botId, submitted)).toMatchObject({ ok: true });
  settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" }, WATCH);
}
const approve = result({ summary: "looks right", review: { verdict: "approve", findings: [] } });
const changes = result({ summary: "a problem", review: { verdict: "changes", findings: [{ severity: "blocking", text: "a comma is refused", evidence: "src/parser.ts:41" }] } });
async function start(spine: RoutingSpine, chainId: string, entries: FixtureEntry[], aliases: Record<string, string | null> = {}): Promise<Run> {
  const started = await ensureReview(spine, context(entries, aliases), chainId);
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

describe("the model that did the work reviews it only when no other of its level can", () => {
  it("on another bot, when the pool holds only that model: the verdict counts, and everyone reads who gave it", async () => {
    const spine = open();
    spine.outbox.handle("notify_owner", () => undefined);
    bind(spine, ["builder-bot", "rev-bot"]);
    // High risk or not, and whether another bot's review is preferred or required.
    for (const preferred of [true, false]) {
      const run = work(spine, { preferred });
      const review = await start(spine, run.id, [MAKER]);
      expect(review.requested.model).toBe("alpha-1");
      expect(queuedRunCandidates(spine, spine.queue.get("run", review.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
      expect(reviews(spine, run.id)[0]!.diversity).toMatchObject({ step: 4, met: false, note: "on another bot, by the model that did the work; no other of its level can" });
      take(spine, review.id, "rev-bot", approve, "alpha-1");
      expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: "approve", outcome: "passed", otherBot: true, independence: "same", reviewerBotId: "rev-bot", reviewerModel: "alpha-1" });
      const now = spine.runs.get(run.id)!;
      expect(now.reviewState).toBe("passed");
      expect(spine.runs.reviewedByAnother(now)).toBe(true);
      expect(spine.chains.integrateRefusal(now)).toBeNull();
      expect(spine.chains.ownerAcceptState(now)).toMatchObject({ due: false });
      const report = JSON.parse(rows(spine, `chain_end:${run.id}`)[0]!.payload_json).report;
      expect(report).toContain("by another bot on the model that did the work");
      expect(report).not.toMatch(/independent|on another model/);
      // The record of what each model is good at counts another model's word only.
      expect(matchRecord([now], readMatchFacts(spine.hdb.db))).toMatchObject([{ outcome: "self_reviewed" }]);
    }
    expect(rows(spine, "workspaces:reviews_missing:%")).toEqual([]);
  });

  it("takes a listed name and the exact model its engine reports as one model", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { model: "short", reports: "alpha-1" });
    await ensureReview(spine, context([entry("acct-a", "short", "vendor-a")], { short: "alpha-1" }), run.id);
    expect(reviews(spine, run.id)[0]!.diversity).toMatchObject({ met: false });
  });

  it("takes the other model before the maker's short name", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { model: "short", reports: "alpha-1" });
    await ensureReview(spine, context([entry("acct-a", "short", "vendor-a"), entry("acct-a", "alpha-1", "vendor-a"), entry("acct-a", "omega-1", "vendor-a")], { short: "alpha-1" }), run.id);
    const [review] = reviews(spine, run.id);
    expect(spine.runs.get(review!.runId)!.requested.model).toBe("omega-1");
  });

  it("counts the review of a name that turned out to run the maker's model, says so, and asks another model for later work at once", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    // A name that reads as another model, and runs the maker's.
    const pool = [entry("acct-a", "alpha-1", "vendor-a"), entry("acct-a", "beta-9", "vendor-a"), entry("acct-a", "omega-1", "vendor-a")];
    const run = work(spine, { model: "alpha-1", reports: "alpha-1" });
    const first = await start(spine, run.id, pool);
    expect(first.requested.model).toBe("beta-9");
    take(spine, first.id, "rev-bot", approve, "alpha-1");
    expect(reviews(spine, run.id)).toMatchObject([{ verdict: "approve", outcome: "passed", otherBot: true, independence: "same", reviewerBotId: "rev-bot", reviewerModel: "alpha-1" }]);
    expect(spine.runs.get(run.id)!.reviewState).toBe("passed");
    const later = work(spine, { model: "alpha-1", reports: "alpha-1" });
    const second = await start(spine, later.id, pool);
    expect(second.requested.model).toBe("omega-1");
    take(spine, second.id, "rev-bot", approve, "omega-1");
    expect(reviews(spine, later.id)).toMatchObject([{ verdict: "approve", otherBot: true, independence: "independent" }]);
  });

  it("does not take a verdict from a bot that turned out to have worked on it, and says why nobody can", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const review = await start(spine, run.id, [MAKER, OTHER]);
    // Known only once the review was under way: the bot had made some of it.
    const part = work(spine, { botId: "rev-bot", preferred: true });
    spine.hdb.db.prepare("UPDATE runs SET previous_run_id = ? WHERE id = ?").run(part.id, run.id);
    take(spine, review.id, "rev-bot", approve, "beta-1");
    expect(reviews(spine, run.id)).toMatchObject([{ verdict: null, outcome: null, otherBot: false }]);
    expect(await ensureReview(spine, context([MAKER, OTHER]), run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer" });
    expect(JSON.parse(rows(spine, `chain_end:${run.id}`)[0]!.payload_json).report).toContain("not taken: a bot that did the work did it");
  });

  it("asks a model it cannot tell apart before the maker's own, and after any known to be another", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const cases: [FixtureEntry, Record<string, string | null>, string | null][] = [
      [entry("acct-z", "zeta-1", "vendor-z"), { "zeta-1": null }, "alpha-1"],
      [OTHER, { "beta-1": null }, "alpha-1"],
      [OTHER, {}, null],
      [OTHER, {}, "alpha-1?"],
    ];
    for (const [listed, aliases, reports] of cases) {
      const run = work(spine, { reports, preferred: true });
      expect((await start(spine, run.id, [MAKER, listed], aliases)).requested.model).toBe(listed.model);
      expect(reviews(spine, run.id)[0]!.diversity).toMatchObject({ step: 4, met: false, note: expect.stringContaining("not known to be another than the one that did the work") });
    }
    const run = work(spine, { preferred: true });
    expect((await start(spine, run.id, [MAKER, cases[0]![0], OTHER], { "zeta-1": null })).requested.model).toBe("beta-1");
  });

  it("starts a review by a known model of another account and vendor, and never by the same model served there", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const elsewhere = entry("acct-z", "house/alpha", "vendor-z");
    const run = work(spine);
    const review = await start(spine, run.id, [MAKER, elsewhere, entry("acct-z", "zeta-1", "vendor-z")], { "house/alpha": "alpha-1" });
    expect(review.requested).toMatchObject({ instanceId: "acct-z", model: "zeta-1" });
    take(spine, review.id, "rev-bot", approve, "zeta-1");
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: "approve", independence: "independent" });
  });

  it("counts a review by a model nobody can place, and says it could not tell, not that it was the same", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const review = await start(spine, run.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", approve, "odd-1?");
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: "approve", otherBot: true, independence: "unconfirmed", reviewerModel: "odd-1?" });
    expect(JSON.parse(rows(spine, `chain_end:${run.id}`)[0]!.payload_json).report).toContain("by another bot, on a model not known to be another than the one that did the work");
  });

  it("takes a name whose last run and whose listing disagree as another model only when both are", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    work(spine, { model: "short", reports: "beta-1" });
    const run = work(spine, { preferred: true });
    // The name moved to the maker's model since it last ran.
    const review = await start(spine, run.id, [entry("acct-a", "short", "vendor-a"), entry("acct-a", "omega-1", "vendor-a")], { short: "alpha-1" });
    expect(review.requested.model).toBe("omega-1");
  });

  it("counts the model of every turn of the work, not only the last", () => {
    const spine = open();
    const run = work(spine);
    spine.hdb.db.prepare(`INSERT INTO run_segments (id, run_id, seq, reason, instance_id, account_ref, model_requested, model_actual, actual_source, model_identity_json, status, started_at, ended_at, stop_reason, boot_id)
      SELECT id || 'x', run_id, seq + 1, 'continuation', instance_id, account_ref, model_requested, 'sigma-1', 'engine_reported', ?, 'ended', started_at, started_at, 'ended', boot_id FROM run_segments WHERE run_id = ?`)
      .run(JSON.stringify(known("sigma-1")), run.id);
    const [maker] = spine.chains.makers(run.id);
    expect(maker!.turns.map((turn) => turn.identity.known)).toEqual([true, true]);
    expect(reviewerKind([maker!], by("beta-1"))).toBe("independent");
    expect(reviewerKind([maker!], by("sigma-1"))).toBe("same");
  });

  it("asks a name whose engine did not say what it ran on only when none known to be another can", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const review = await start(spine, run.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", approve);
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: "approve", otherBot: true, independence: "unconfirmed", reviewerModel: null });
    const later = work(spine, { preferred: true });
    expect((await start(spine, later.id, [MAKER, OTHER, entry("acct-a", "omega-1", "vendor-a")])).requested.model).toBe("omega-1");
  });

  it("cannot tell for a run with a turn whose model nobody reported, of the work or of its review", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const silentTurn = (runId: string) => spine.hdb.db.prepare(`INSERT INTO run_segments (id, run_id, seq, reason, instance_id, account_ref, model_requested, status, started_at, ended_at, stop_reason, boot_id)
      SELECT id || 'x', run_id, seq + 1, 'continuation', instance_id, account_ref, model_requested, 'ended', started_at, started_at, 'ended', boot_id FROM run_segments WHERE run_id = ?`).run(runId);
    const run = work(spine, { preferred: true });
    expect(reviewerKind(spine.chains.makers(run.id), by("beta-1"))).toBe("independent");
    const review = await start(spine, run.id, [MAKER, OTHER]);
    silentTurn(run.id);
    expect(reviewerKind(spine.chains.makers(run.id), by("beta-1"))).toBe("unconfirmed");
    take(spine, review.id, "rev-bot", approve, "beta-1");
    expect(reviews(spine, run.id)[0]).toMatchObject({ verdict: "approve", otherBot: true, independence: "unconfirmed" });
    silentTurn(review.id);
    expect(readTurns(spine.hdb.db, review.id).get(review.id)!.map((turn) => turn.identity.known)).toEqual([true, false]);
  });

  it("a review whose engine failed is not retried outside its chain: the chain asks another reviewer, records it, and never the maker", async () => {
    const spine = open();
    bind(spine, ["builder-bot", "rev-bot"]);
    const pool = [MAKER, OTHER, entry("acct-a", "sigma-1", "vendor-a")];
    const run = work(spine);
    const first = await start(spine, run.id, pool);
    spine.runs.atomic(() => {
      spine.delegations.assign(first.id, "rev-bot", "t-broken");
      spine.queue.remove("run", first.id);
    });
    spine.delegations.starting("t-broken");
    noteTurnError({ instanceId: first.requested.instanceId, threadId: "t-broken", message: "spawn failed", setup: true });
    const settled = settleDelegatedRun("t-broken", { ok: false, reply: "", failure: "Delegated turn did not finish" }, WATCH);
    expect(settled?.recovery).toBeUndefined();
    expect(spine.runs.get(first.id)!.status).toBe("failed");
    expect(spine.runs.list({ rootRunId: run.id })).toHaveLength(2);
    const second = await start(spine, run.id, pool);
    expect([MAKER.model, first.requested.model]).not.toContain(second.requested.model);
    expect(reviews(spine, run.id).map((step) => step.runId)).toEqual([first.id, second.id]);
    expect(queuedRunCandidates(spine, spine.queue.get("run", second.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
  });
});

describe("everyone who took part in making the work", () => {
  it("keeps the bot of the work a redo follows out of the redo's review, and its model behind any other", async () => {
    const spine = open();
    bind(spine, ["first-bot", "rev-bot"]);
    const first = work(spine, { botId: "first-bot", model: "omega-1" });
    const redo = work(spine, { previousRunId: first.id });
    expect(spine.chains.makers(redo.id).map((maker) => maker.botId).sort()).toEqual(["builder-bot", "first-bot"]);
    const review = await start(spine, redo.id, [MAKER, entry("acct-a", "omega-1", "vendor-a"), OTHER]);
    expect(review.requested.model).toBe("beta-1");
    expect(queuedRunCandidates(spine, spine.queue.get("run", review.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
  });

  it("does not count an attempt that ended before it did anything", () => {
    const spine = open();
    const failed = spine.runs.create({ kind: "delegation", requested: { instanceId: "acct-b", model: "beta-1" }, selectionSource: "lead", roleId: "builder", botId: "other-bot", threadId: "t-f", sessionKey: "t-f",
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
    take(spine, review.id, "rev-bot", changes, "beta-1");
    const rework = spine.chains.steps(run.id).find((step) => step.step === "rework")!;
    // An engine may have run the rework on another model than asked.
    take(spine, rework.runId, "builder-bot", result({ findingResponses: [] }), "sigma-1");
    expect(spine.chains.makers(run.id).map((maker) => maker.runId).sort()).toEqual([run.id, rework.runId].sort());
    const next = await start(spine, run.id, [MAKER, OTHER, entry("acct-a", "sigma-1", "vendor-a")]);
    expect(next.requested.model).toBe("beta-1");
    expect(queuedRunCandidates(spine, spine.queue.get("run", next.id)!, roles(spine), { bot: (id) => ({ id }), refusal: () => () => null }).bots).toEqual(["rev-bot"]);
  });

  it("counts them all, however long the line of redos", () => {
    const spine = open();
    const run = work(spine);
    const { db } = spine.hdb;
    let previous = work(spine, { botId: "first-bot" }).id;
    spine.runs.atomic(() => {
      const columns = (db.prepare("SELECT name FROM pragma_table_info('runs')").all() as { name: string }[]).map((row) => row.name).filter((name) => name !== "id" && name !== "previous_run_id").join(", ");
      const copy = db.prepare(`INSERT INTO runs (id, previous_run_id, ${columns}) SELECT ?, ?, ${columns} FROM runs WHERE id = ?`);
      for (let i = 0; i < 600; i += 1) {
        const id = `redo-${i}`;
        copy.run(id, previous, run.id);
        previous = id;
      }
    });
    db.prepare("UPDATE runs SET previous_run_id = ? WHERE id = ?").run(previous, run.id);
    const makers = spine.chains.makers(run.id);
    expect(makers).toHaveLength(602);
    expect(makers.map((maker) => maker.botId)).toContain("first-bot");
  });

  it("counts every slice of a review group", () => {
    const spine = open();
    const one = work(spine);
    const two = work(spine, { botId: "second-bot", model: "omega-1" });
    const { chain } = spine.chains.startGroup({ group: spine.chains.ensureGroup({ botId: "lead", threadId: "t-lead" }, "g"), workspaceId: "ws-int", headSha: "a".repeat(40), covered: [one.id, two.id], anchor: two,
      risk: "normal", rounds: 1, diversity: "preferred" });
    expect(spine.chains.makers(chain.id).map((maker) => maker.botId).sort()).toEqual(["builder-bot", "second-bot"]);
  });
});

describe("one answer, for the gate, the views and the record", () => {
  it("a name keeps a model out where nobody knows which it is, and never against what is known", () => {
    const spine = open();
    const unplaced = spine.chains.makers(work(spine, { model: "house", reports: "house?" }).id);
    expect(ranByMaker({ ...entry("acct-a", "house", null), identity: notKnown("maker-unknown") }, unplaced)).toBe(true);
    expect(ranByMaker({ ...entry("acct-b", "house", null), identity: notKnown("maker-unknown") }, unplaced)).toBe(false);
    const placed = spine.chains.makers(work(spine, { model: "short", reports: "alpha-1" }).id);
    expect(ranByMaker({ ...entry("acct-a", "short", null), identity: known("alpha-1") }, placed)).toBe(true);
    // The name has moved to another model since.
    expect(ranByMaker({ ...entry("acct-a", "short", null), identity: known("alpha-2") }, placed)).toBe(false);
  });

  it("the answer stored with the review is the one the record reads, whatever its turns say now", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine);
    const review = await start(spine, run.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", approve, "beta-1");
    const outcome = () => matchRecord([spine.runs.get(run.id)!], readMatchFacts(spine.hdb.db))[0]!.outcome;
    expect([outcome(), spine.runs.reviewedByAnother(spine.runs.get(run.id)!)]).toEqual(["passed", true]);
    for (const [stored, reads] of [["same", "self_reviewed"], ["unconfirmed", "reviewer_unknown"]] as const) {
      spine.hdb.db.prepare("UPDATE review_runs SET independence = ?").run(stored);
      expect([outcome(), spine.runs.reviewedByAnother(spine.runs.get(run.id)!)]).toEqual([reads, true]);
    }
    // The gate goes by the bot, the record by the model.
    spine.hdb.db.prepare("UPDATE review_runs SET independence = 'independent', other_bot = 0").run();
    expect(spine.runs.reviewedByAnother(spine.runs.get(run.id)!)).toBe(false);
  });

  it("an older review by somebody who worked in what was reviewed is no independent one for the record either", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const first = work(spine, { botId: "first-bot", model: "omega-1" });
    const redo = work(spine, { previousRunId: first.id });
    const review = await start(spine, redo.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", approve, "beta-1");
    spine.hdb.db.prepare("UPDATE review_runs SET independence = NULL").run();
    spine.hdb.db.prepare("UPDATE runs SET bot_id = 'rev-bot' WHERE id = ?").run(first.id);
    expect(matchRecord([spine.runs.get(redo.id)!], readMatchFacts(spine.hdb.db))).toMatchObject([{ outcome: "self_reviewed" }]);
    expect(spine.runs.reviewedByAnother(spine.runs.get(redo.id)!)).toBe(false);
  });
});

describe("a review passed before anybody stored who did it", () => {
  it("reads as passed and not known to be by another bot, to the lead and to the owner", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine);
    const review = await start(spine, run.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", approve, "beta-1");
    const seen = () => {
      const now = spine.runs.get(run.id)!;
      const [item] = runItems({ botExists: () => true, place: () => undefined, mode: () => "both" } as never, [{ run: now, redoneBy: null }], () => null, (found) => spine.chains.ownerAcceptState(found));
      return { list: listRunsText([now], { page: 1, detailed: false } as never, { reviewedByAnother: (found) => spine.runs.reviewedByAnother(found) }), chain: chainLines(spine.chains, now).join("\n"),
        note: manualQaNote(spine, roles(spine), "verifier", "lead", now, null), unknown: item!.run!.reviewerUnknown ?? false };
    };
    expect(seen()).toMatchObject({ list: expect.not.stringContaining("not known"), chain: expect.stringContaining("by another bot on another model"), note: expect.not.stringContaining("not known"), unknown: false });
    // From before 0099, with each turn's model stored: the same rule says so.
    spine.hdb.db.prepare("UPDATE review_runs SET independence = NULL, other_bot = NULL, reviewer_bot_id = NULL").run();
    expect(seen()).toMatchObject({ list: expect.not.stringContaining("not known"), unknown: false });
    expect(matchRecord([spine.runs.get(run.id)!], readMatchFacts(spine.hdb.db))).toMatchObject([{ outcome: "passed", checkedBy: ["review"] }]);
    // From before 0101 too: the bots are known, and nothing says which model.
    spine.hdb.db.prepare("UPDATE run_segments SET model_identity_json = NULL").run();
    expect(matchRecord([spine.runs.get(run.id)!], readMatchFacts(spine.hdb.db))).toMatchObject([{ outcome: "reviewer_unknown" }]);
    expect(seen()).toMatchObject({ list: expect.not.stringContaining("not known"), chain: expect.stringContaining("by another bot, on a model not known to be another"), unknown: false });
    // Nor which bot gave it.
    spine.hdb.db.prepare("UPDATE runs SET bot_id = NULL WHERE id = ?").run(review.id);
    const unknown = expect.stringContaining("not known to be by another bot");
    expect(seen()).toEqual({ list: unknown, chain: unknown, note: unknown, unknown: true });
    // Ordinary work goes on.
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
  });
});

describe("when no other bot can review the work", () => {
  it("where one is only preferred the work goes on: a named state, no approval, the lead told, the owner told once", async () => {
    const spine = open();
    spine.outbox.handle("notify_owner", () => undefined);
    bind(spine, ["builder-bot"]);
    const runs = [work(spine, { preferred: true }), work(spine, { preferred: true })];
    for (const run of runs) {
      expect(await ensureReview(spine, context([MAKER, OTHER]), run.id)).toMatchObject({ kind: "ended" });
      expect(reviews(spine, run.id)).toEqual([]);
      expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer", accepted: null });
      const now = spine.runs.get(run.id)!;
      expect(now.reviewState).toBe("unreviewed");
      expect(spine.chains.integrateRefusal(now)).toBeNull();
      const [end] = rows(spine, `chain_end:${run.id}`);
      expect(JSON.parse(end!.payload_json)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer", report: expect.stringContaining("This is no approval") });
      // The owner's result item says why, in a field.
      const [item] = runItems({ botExists: () => true, place: () => undefined, mode: () => "both" } as never, [{ run: now, redoneBy: null }], () => null, (found) => spine.chains.ownerAcceptState(found));
      expect(item).toMatchObject({ kind: "result", blocking: false, run: { review: "unreviewed", unreviewedFor: "no_reviewer" } });
    }
    const told = rows(spine, "workspaces:reviews_missing:%");
    expect(told.map((row) => [row.key, row.kind])).toEqual([["workspaces:reviews_missing:no_reviewer", "notify_owner"]]);
    expect(JSON.parse(told[0]!.payload_json)).toMatchObject({ topic: "reviews_missing", message: expect.stringContaining("give the verifier role another bot") });
    expect(deliveredNotices(spine.hdb.db, 0).filter((notice) => notice.notice.topic === "reviews_missing")).toHaveLength(1);
  });

  it("high-risk work waits for a reviewer where another is only preferred, as the lead is told, and is reviewed once a bot is bound", async () => {
    const spine = open();
    const run = work(spine);
    spine.hdb.db.prepare("UPDATE review_chains SET diversity = 'preferred' WHERE id = ?").run(run.id);
    const policy = { ...DOING_ASSURANCE, high: { ...DOING_ASSURANCE.high, diversity: "preferred" as const } };
    expect(noReviewerNote({ ...run, assurance: policy }, roles(spine), "lead", () => null)).toContain("at risk high, the review waits until the owner binds one, and Hattera asks the owner in Needs you then.");
    expect(await ensureReview(spine, context([MAKER, OTHER]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_reviewer" });
    bind(spine, ["rev-bot"]);
    expect((await start(spine, run.id, [MAKER, OTHER])).requested.model).toBe("beta-1");
  });

  it("still holds high-risk work, and work a review found wrong, at integrate", async () => {
    const spine = open();
    const high = work(spine);
    spine.hdb.db.prepare("UPDATE review_chains SET diversity = 'preferred' WHERE id = ?").run(high.id);
    // It waits, and is reviewed once there is another bot.
    expect(await ensureReview(spine, context([MAKER, OTHER]), high.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.integrateRefusal(spine.runs.get(high.id)!)).toContain("required review is pending");
    expect(rows(spine, "workspaces:reviews_missing:%")).toEqual([]);
    bind(spine, ["rev-bot"]);
    expect((await start(spine, high.id, [MAKER, OTHER])).requested.model).toBe("beta-1");
    const wrong = work(spine, { preferred: true });
    const review = await start(spine, wrong.id, [MAKER, OTHER]);
    take(spine, review.id, "rev-bot", changes, "beta-1");
    const rework = spine.chains.steps(wrong.id).find((step) => step.step === "rework")!;
    take(spine, rework.runId, "builder-bot", result({ findingResponses: [] }), "alpha-1");
    // The other bot is gone before the second round.
    bind(spine, ["builder-bot"]);
    await ensureReview(spine, context([MAKER, OTHER]), wrong.id);
    expect(spine.chains.get(wrong.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer" });
    expect(spine.chains.integrateRefusal(spine.runs.get(rework.runId)!)).not.toBeNull();
  });

  it("where one is required the work stops and asks once; the owner's acceptance answers it and the lead is woken", async () => {
    const spine = open();
    bind(spine, ["builder-bot"]);
    const run = work(spine);
    for (let i = 0; i < 2; i += 1) expect(await ensureReview(spine, context([MAKER, OTHER]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "pending", waitingReason: "no_reviewer", unreviewedFor: null });
    expect(rows(spine, "review_waiting:%").map((row) => row.key)).toEqual([`review_waiting:no_reviewer:${run.id}`]);
    const items = () => spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["lead", "builder-bot", "rev-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter((item) => item !== null);
    expect(items()).toMatchObject([{ id: "reviews:no_reviewer", blocking: true, review: { remedy: "bind", held: 1, work: [{ runId: run.id, title: "Fix the parser" }] } }]);
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toContain("review is pending");
    expect(spine.chains.ownerAccept(run.id, "read by hand")).toMatchObject({ ok: true });
    expect(items()).toEqual([]);
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer", accepted: { by: "owner", reason: "read by hand" } });
    expect(spine.chains.integrateRefusal(spine.runs.get(run.id)!)).toBeNull();
    expect(JSON.parse(rows(spine, `chain_end:${run.id}`)[0]!.payload_json).report).toContain("accepted without a review by the owner");
    // Nothing is told in general about work the owner was asked about.
    expect(rows(spine, "workspaces:reviews_missing:%")).toEqual([]);
  });

  it("a required rule on the reviewing role asks the owner too", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    spine.roles.patchRoles([{ roleId: "verifier", diversity: [{ differentFrom: "builder", level: "vendor", required: true }] }], { botExists: () => true });
    const run = work(spine, { preferred: true });
    expect(await ensureReview(spine, context([MAKER, entry("acct-a", "omega-1", "vendor-a")]), run.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)!.waitingReason).toBe("no_independent_model");
    // One that keeps the rule starts the review that waited.
    expect((await start(spine, run.id, [MAKER, entry("acct-z", "zeta-1", "vendor-z")])).requested.model).toBe("zeta-1");
  });

  /** Every model of this pool at its limit but those in `free`. */
  const limited = (pool: FixtureEntry[], free: string[], clock: () => number): ReviewStartContext => ({ ...context(pool), world: () => ({ ...world(pool), now: clock(),
    quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), ...(free.includes(key.model) ? {} : { refusal: { reason: "limited" as never, until: null } }) }), snapshotAt: () => null } }) });

  it("waits for a model good enough for the work that comes back on its own, and never takes a weaker one instead; ordinary work then goes on, high-risk work waits on", async () => {
    let clock = NOW;
    const spine = open(() => clock);
    bind(spine, ["rev-bot"]);
    const weaker = entry("acct-z", "zeta-0", "vendor-z", "economy");
    const at = limited([MAKER, OTHER, weaker], ["zeta-0"], () => clock);
    const run = work(spine, { preferred: true });
    const high = work(spine);
    for (const one of [run, high]) expect(await ensureReview(spine, at, one.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(run.id)).toMatchObject({ waitingReason: "model_unavailable", unavailableSince: NOW });
    clock = NOW + MODEL_WAIT_MS - 1;
    expect(await ensureReview(spine, at, run.id)).toMatchObject({ kind: "waiting" });
    clock = NOW + MODEL_WAIT_MS;
    expect(await ensureReview(spine, at, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_model" });
    expect(await ensureReview(spine, at, high.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(high.id)).toMatchObject({ state: "pending", waitingReason: "model_unavailable" });
    expect(rows(spine, "review_waiting:%")).toEqual([]);
  });

  it("does not wait for another model while the one that did the work can review it", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const started = await ensureReview(spine, limited([MAKER, OTHER], ["alpha-1"], () => NOW), run.id);
    expect(spine.runs.get((started as { runId: string }).runId)!.requested.model).toBe("alpha-1");
  });

  it("does not wait for a model only the owner can sign in", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = work(spine, { preferred: true });
    const signedOut: ReviewStartContext = { ...context([OTHER]), world: () => {
      const found = world([OTHER]);
      return { ...found, models: (key) => ({ ...found.models(key)!, ...(key.model === "beta-1" ? { auth: { value: "missing", source: "observed" } as never } : {}) }) };
    } };
    expect(await ensureReview(spine, signedOut, run.id)).toMatchObject({ kind: "ended" });
  });
});

describe("a low-risk sample whose reviewer exists but is not to be had now waits a day (R5)", () => {
  const sample = (spine: RoutingSpine, risk: "low" | "normal" = "low"): Run => {
    const run = work(spine, { preferred: true });
    spine.hdb.db.prepare("UPDATE review_chains SET sampled = 1, risk = ? WHERE id = ?").run(risk, run.id);
    return run;
  };

  it("waits for a model on a quota for the sample's day, not the shorter wait, and is then a skipped sample", async () => {
    let clock = NOW;
    const spine = open(() => clock);
    bind(spine, ["rev-bot"]);
    const run = sample(spine);
    const limited: ReviewStartContext = { ...context([MAKER, OTHER]), world: () => ({ ...world([MAKER, OTHER]), now: clock,
      quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), refusal: { reason: "limited" as never, until: null } }), snapshotAt: () => null } }) };
    await ensureReview(spine, limited, run.id);
    clock = NOW + MODEL_WAIT_MS;
    expect(await ensureReview(spine, limited, run.id)).toMatchObject({ kind: "waiting" });
    clock = NOW + SAMPLE_OWNER_WAIT_MS;
    expect(await ensureReview(spine, limited, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", skippedFor: "no_model" });
  });

  it("holds sampled easy work no longer than other work at its risk, and hands it to the lead to read", async () => {
    let clock = NOW;
    const spine = open(() => clock);
    bind(spine, ["rev-bot"]);
    const run = sample(spine, "normal");
    const at: ReviewStartContext = { ...context([MAKER, OTHER]), world: () => ({ ...world([MAKER, OTHER]), now: clock,
      quota: { headroom: (key) => ({ ...UNKNOWN_HEADROOM.headroom(key), refusal: { reason: "limited" as never, until: null } }), snapshotAt: () => null } }) };
    expect(await ensureReview(spine, at, run.id)).toMatchObject({ kind: "waiting" });
    clock = NOW + MODEL_WAIT_MS;
    expect(await ensureReview(spine, at, run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_model", skippedFor: null });
    expect(spine.runs.get(run.id)).toMatchObject({ leadRead: "due" });
  });

  it("does not wait where the pool has no model at all", async () => {
    const spine = open();
    bind(spine, ["rev-bot"]);
    const run = sample(spine);
    expect(await ensureReview(spine, context([]), run.id)).toMatchObject({ kind: "ended" });
    expect(spine.chains.get(run.id)).toMatchObject({ unreviewedFor: "no_model", skippedFor: null });
  });
});
