// The review chain (assurance-routing plan, slice 3a, section 5.4; owner
// decisions D3, D4 and D5). Risk buys checking, never a stronger executor:
// a delegated run's work is reviewed by another role, on another model where
// the pool has one, and reworked on the same tier until the review passes or
// its rounds run out. Then the lead is woken once.
//
// Records (0082): review_chains, one per reviewed piece of work, keyed by
// the run whose end started it; review_runs, each review and rework run with
// its round; review_findings, each finding with its fate; and every work
// run's review_state. Every step is written in the transaction of the event
// that causes it (P8), so a restart neither skips nor repeats one.
//
// The steps:
// 1. Start. When a delegated root run's executor succeeds (settle, in the
//    spine) and the policy frozen on its root asks for review at the run's
//    effective risk (assurance.ts reviewDue), the same transaction writes
//    the chain, sets the run's review_state `pending`, enqueues one
//    `start_review` outbox row (key `start_review:<reviewed run>:<round>`),
//    and writes the requester's wake with `chain: "pending"`: its result
//    card is posted, labelled as awaiting review, and the lead is not woken.
// 2. Review. The `start_review` delivery (ensureReview) routes and queues the
//    review run: role verifier, else any reader-class role with bots bound;
//    a child of the reviewed run; a read-only review checkout at the
//    reviewed head; the reviewing role's default tier at normal risk, its
//    high-risk tier at high (the router's rule for a reader). The model
//    follows the diversity order (reviewPick), keyed to the reviewed run's
//    actual model. The brief is a generated bundle (reviewBundle). The run
//    waits in the durable capacity queue and starts like any queued
//    delegation (delegate-internal.ts dispatchQueued): no second dispatcher.
// 3. Verdict. A review run's end (the run store's `ended` hook, runEnded)
//    stores its findings. Changes with blocking findings and rounds left
//    start a rework in the same transaction: a redo of the reviewed run
//    through retryWith (same root, workspace, role and selection, so the
//    same tier: P1), waiting in the capacity queue, briefed with the
//    original brief, the findings and (at dispatch) the workspace handover.
//    A rework's done starts the next round's review. Minor findings alone
//    approve with notes.
// 4. End. Approve: `passed`. Rounds out with blocking findings open, or a
//    rework that did not finish: `blocked` (outcome class review_blocked,
//    failures.ts). A review cancelled or interrupted, or one that gave no
//    verdict: `unreviewed`. A review run that failed is tried again later
//    (review_recheck timer) up to MAX_REVIEW_ATTEMPTS per round. The end
//    writes one `wake_requester` row (key `chain_end:<chain>`) for the lead:
//    the reviewed result, the verdict, the findings with their fates, the
//    review run ids, and one line to read first.
//
// Bounds (P6): nothing is skipped. No reviewer bound, or no model that can
// review now: the chain stays pending with the reason (`waiting`), the owner
// is told once per reason (a workspace notice), and the chain is tried again
// by a reconcile at boot, on every role change, and by a review_recheck
// timer. Quota and spend: the review run waits like any run. Review picks go
// through the router's worker headroom, so they never take the lead's
// reserved share (quota.ts).
//
// Fates: a finding is `fixed` when the next review does not repeat it as
// blocking; `disputed` when the rework disputed it with evidence and the
// next review did not repeat it; `accepted-open` only through an
// acceptance (D5): the lead's override at integrate, at normal risk only,
// or the owner's (ownerAccept: the owner-only route and Needs you's Accept,
// at any risk). Either is recorded on the chain, and integrate then lets
// the run through. A high-risk chain that ended blocked or unreviewed is a
// Needs you item until the owner accepts it or the work is redone.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import type { AssuranceDiversity, PoolKey, RolePolicy } from "../../shared/routing.ts";
import { deliveredWork, reviewDue } from "./assurance.ts";
import { PARENT_CANCELLED } from "./cancel.ts";
import { RESULT_SUMMARY_LIMIT, type ChainStep, type DelegatedResult, type DelegateRequest, type FindingSeverity } from "./delegate.ts";
import type { QueuedRunPayload } from "./delegate-internal.ts";
import type { Outbox } from "./outbox.ts";
import type { QueueTarget, RunQueue } from "./queue.ts";
import { wakeKey } from "./reconcile.ts";
import { riskLine, type Risk } from "./risk.ts";
import { candidates, decide, type Candidate, type RelatedRun, type RouteConstraints, type RouteDecisionDraft, type RouteProfile, type RouterWorld } from "./router.ts";
import { createRoomThreadRuns } from "./room-thread-runs.ts";
import type { ReviewState, Run, RunBrief, RunStore } from "./runs.ts";
import type { TimerService } from "./timers.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
import { stampLine, type WorkspaceStamp } from "../workspaces/delegated.ts";

/** The role a review goes to first; any reader-class role with bots bound
 * serves when it has none. */
export const PREFERRED_REVIEW_ROLE = "verifier";
/** Review runs of one round that may fail (not a verdict, not a cancel)
 * before the chain ends unreviewed. */
export const MAX_REVIEW_ATTEMPTS = 3;
/** How long a waiting chain waits before it tries to start its review
 * again on its own (a role change or a restart tries at once). */
export const REVIEW_RECHECK_MS = 10 * 60_000;
/** The diff in a review bundle is cut at this many bytes. */
export const BUNDLE_DIFF_BYTES = 40_000;
/** The outbox target of a `start_review` row: Hattera itself. */
export const REVIEW_TARGET = "hattera";
/** Who an owner's acceptance is recorded as. */
export const OWNER_ACCEPTS = "owner";

export type ChainState = Exclude<ReviewState, "none">;
export type FindingFate = "open" | "fixed" | "disputed" | "accepted-open";

export interface ReviewChain {
  id: string;
  rootRunId: string;
  risk: Risk;
  /** Rework rounds the policy allows. */
  rounds: number;
  diversity: AssuranceDiversity;
  lasting: boolean;
  state: ChainState;
  /** The review round now, from 1. */
  round: number;
  /** The run whose work is under review now: the executor, or its latest
   * rework. */
  workRunId: string;
  wakeEach: boolean;
  /** Why the chain waits with nothing moving, or null. */
  waiting: string | null;
  endReason: string | null;
  accepted: { reason: string; by: string; at: number } | null;
  createdAt: number;
  endedAt: number | null;
}

export interface ChainStepRow {
  runId: string;
  chainId: string;
  step: ChainStep;
  round: number;
  reviewedRunId: string;
  verdict: "approve" | "changes" | null;
  diversity: DiversityOutcome | null;
}

export interface Finding {
  id: string;
  chainId: string;
  reviewRunId: string;
  reviewedRunId: string;
  round: number;
  severity: FindingSeverity;
  text: string;
  evidence: string;
  repeats: string | null;
  fate: FindingFate;
  fateReason: string | null;
  response: "fixed" | "disputed" | null;
  responseEvidence: string | null;
  responseRunId: string | null;
}

/** How far the review's model differs from the reviewed run's (D4). */
export interface DiversityOutcome {
  policy: AssuranceDiversity;
  /** 1: another vendor in the review tier; 2: another model there; 3:
   * another vendor one tier down; 4: the same model. */
  step: 1 | 2 | 3 | 4;
  met: boolean;
  note: string;
}

/** A `start_review` row's payload. */
export interface StartReviewPayload {
  chainId: string;
  reviewedRunId: string;
  round: number;
}

/** The `wake_requester` row a chain step's own end writes (key
 * wakeKey(run)): its card is posted, nobody is woken; the chain's end
 * reports it. Written first, so no other writer's wake for the run (settle,
 * the reconciler, the capacity queue) wakes the lead. */
export interface ChainStepWake {
  kind: "chain_step";
  runId: string;
  chainId: string;
  step: ChainStep;
}

/** The one `wake_requester` row of a chain's end. `quiet`: the chain ended
 * because the request above it was stopped; its card is posted and the
 * stop's own notice reports it, so the lead is not woken. */
export interface ChainEndWake {
  kind: "chain_ended";
  chainId: string;
  /** The run whose work was reviewed last. */
  runId: string;
  /** The run whose end started the chain, and its thread. */
  executorRunId: string;
  threadId: string | null;
  state: ChainState;
  report: string;
  wakeEach?: true;
  quiet?: true;
}

interface ChainRow {
  id: string;
  root_run_id: string;
  risk: Risk;
  rounds: number;
  diversity: AssuranceDiversity;
  lasting: number;
  state: ChainState;
  round: number;
  work_run_id: string;
  wake_each: number;
  waiting: string | null;
  end_reason: string | null;
  accepted_reason: string | null;
  accepted_by: string | null;
  accepted_at: number | null;
  created_at: number;
  ended_at: number | null;
}

interface StepRow {
  run_id: string;
  chain_id: string;
  step: ChainStep;
  round: number;
  reviewed_run_id: string;
  verdict: "approve" | "changes" | null;
  diversity_json: string | null;
}

interface FindingRow {
  id: string;
  chain_id: string;
  review_run_id: string;
  reviewed_run_id: string;
  round: number;
  severity: FindingSeverity;
  text: string;
  evidence: string;
  repeats: string | null;
  fate: FindingFate;
  fate_reason: string | null;
  response: "fixed" | "disputed" | null;
  response_evidence: string | null;
  response_run_id: string | null;
}

const toChain = (row: ChainRow): ReviewChain => ({
  id: row.id,
  rootRunId: row.root_run_id,
  risk: row.risk,
  rounds: Number(row.rounds),
  diversity: row.diversity,
  lasting: Number(row.lasting) === 1,
  state: row.state,
  round: Number(row.round),
  workRunId: row.work_run_id,
  wakeEach: Number(row.wake_each) === 1,
  waiting: row.waiting,
  endReason: row.end_reason,
  accepted: row.accepted_at === null ? null : { reason: row.accepted_reason ?? "", by: row.accepted_by ?? "", at: Number(row.accepted_at) },
  createdAt: Number(row.created_at),
  endedAt: row.ended_at === null ? null : Number(row.ended_at),
});

const toStep = (row: StepRow): ChainStepRow => ({
  runId: row.run_id,
  chainId: row.chain_id,
  step: row.step,
  round: Number(row.round),
  reviewedRunId: row.reviewed_run_id,
  verdict: row.verdict,
  diversity: row.diversity_json === null ? null : JSON.parse(row.diversity_json) as DiversityOutcome,
});

const toFinding = (row: FindingRow): Finding => ({
  id: row.id,
  chainId: row.chain_id,
  reviewRunId: row.review_run_id,
  reviewedRunId: row.reviewed_run_id,
  round: Number(row.round),
  severity: row.severity,
  text: row.text,
  evidence: row.evidence,
  repeats: row.repeats,
  fate: row.fate,
  fateReason: row.fate_reason,
  response: row.response,
  responseEvidence: row.response_evidence,
  responseRunId: row.response_run_id,
});

const UNFINISHED: readonly Run["status"][] = ["queued", "running", "waiting", "suspended", "paused_by_human"];
const live = (run: Pick<Run, "status"> | null) => run !== null && UNFINISHED.includes(run.status);
const resultOf = (run: Pick<Run, "result">) => (run.result ?? null) as DelegatedResult | null;
const short = (sha: string) => sha.slice(0, 12);

export interface ReviewChainDeps {
  db: DatabaseSync;
  runs: RunStore;
  outbox: Pick<Outbox, "enqueue" | "deliver">;
  timers: Pick<TimerService, "schedule" | "cancel">;
  queue: Pick<RunQueue, "enqueue">;
  now?: () => number;
}

/** What the start of a chain says. */
export interface ChainStart {
  chain: ReviewChain;
  /** The line the executor's card carries. */
  line: string;
}

export interface ReviewChains {
  /** An executor run succeeded (settle): start its chain when its policy
   * asks for review. Null when nothing is reviewed. Call inside settle's
   * transaction. */
  startFor(run: Run, options?: { wakeEach?: boolean }): ChainStart | null;
  /** The run store's `ended` hook: a review or rework run ended. */
  runEnded(run: Run): void;
  get(chainId: string): ReviewChain | null;
  /** The chain the run's work is reviewed in: as its executor or one of its
   * reworks. */
  chainOfWork(runId: string): ReviewChain | null;
  /** The chain step the run is, if any. */
  stepOf(runId: string): ChainStepRow | null;
  /** Whether a chain handed this run's work to a rework. */
  reworked(runId: string): boolean;
  steps(chainId: string): ChainStepRow[];
  findings(chainId: string): Finding[];
  /** Chains still pending, oldest first. */
  pending(): ReviewChain[];
  /** The chain waits with nothing moving: why, and the owner is told once
   * per `noticeKey`. A recheck is set when `recheck`. */
  setWaiting(chainId: string, why: string, recheck: boolean): void;
  /** A review run was queued for the chain's round (ensureReview). */
  recordReview(input: { chainId: string; round: number; runId: string; reviewedRunId: string; diversity: DiversityOutcome }): void;
  /** Why integrate must not merge this run now, or null (C13). */
  integrateRefusal(run: Run): string | null;
  /** The lead's override at integrate (D5): at normal risk only. */
  acceptReview(runId: string, reason: string, by: string): { ok: true } | { ok: false; error: string };
  /** The owner's acceptance (D5), at any risk: the run's pending, blocked
   * or unreviewed review. Open findings become accepted-open with "accepted
   * by the owner: <reason>"; the acceptance is recorded on the chain. */
  ownerAccept(runId: string, reason: string): { ok: true; chainId: string } | { ok: false; status: number; error: string };
  /** Whether the run's review waits on the owner: high risk, ended blocked
   * or unreviewed, not accepted (Needs you's Accept item). */
  ownerAcceptDue(run: Run): boolean;
  /** The status a run that asked-from list holds counts as, for the held
   * wake: an ended run whose chain still goes counts as going. */
  goingStatus(run: Run): Run["status"];
  /** Set the drain the runtime runs when a chain queued a run. */
  onQueued(listener: (() => void) | null): void;
}

export function createReviewChains(deps: ReviewChainDeps): ReviewChains {
  const { db, runs, outbox } = deps;
  const now = deps.now ?? Date.now;
  const roomThreadRuns = createRoomThreadRuns(db, now);
  let queued: (() => void) | null = null;

  const get = (chainId: string): ReviewChain | null => {
    const row = db.prepare("SELECT * FROM review_chains WHERE id = ?").get(chainId) as ChainRow | undefined;
    return row ? toChain(row) : null;
  };
  const stepOf = (runId: string): ChainStepRow | null => {
    const row = db.prepare("SELECT * FROM review_runs WHERE run_id = ?").get(runId) as StepRow | undefined;
    return row ? toStep(row) : null;
  };
  const steps = (chainId: string): ChainStepRow[] =>
    (db.prepare("SELECT * FROM review_runs WHERE chain_id = ? ORDER BY round, rowid").all(chainId) as unknown as StepRow[]).map(toStep);
  const findings = (chainId: string): Finding[] =>
    (db.prepare("SELECT * FROM review_findings WHERE chain_id = ? ORDER BY round, rowid").all(chainId) as unknown as FindingRow[]).map(toFinding);
  const chainOfWork = (runId: string): ReviewChain | null => {
    const own = get(runId);
    if (own) return own;
    const step = stepOf(runId);
    return step?.step === "rework" ? get(step.chainId) : null;
  };
  /** Every run whose work the chain reviewed: the executor and its reworks. */
  const workRuns = (chain: ReviewChain): string[] => [chain.id, ...steps(chain.id).filter((step) => step.step === "rework").map((step) => step.runId)];
  const touch = (chainId: string, fields: Record<string, string | number | null>) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE review_chains SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map((key) => fields[key]!), now(), chainId);
  };
  const deliverAfterCommit = (id: string) => afterCommit(db, () => void outbox.deliver(id));

  function enqueueStart(chain: Pick<ReviewChain, "id">, reviewedRunId: string, round: number): void {
    const payload: StartReviewPayload = { chainId: chain.id, reviewedRunId, round };
    const row = outbox.enqueue({ key: `start_review:${reviewedRunId}:${round}`, kind: "start_review", target: REVIEW_TARGET, payload });
    deliverAfterCommit(row.id);
  }

  /** The chain ends: its state on every run of its work, its recheck gone,
   * and the lead's one wake. */
  function end(chain: ReviewChain, state: ChainState, reason: string, options: { quiet?: boolean } = {}): void {
    const at = now();
    touch(chain.id, { state, end_reason: reason.slice(0, 500), waiting: null, ended_at: at });
    runs.setReviewState(workRuns(chain), state);
    deps.timers.cancel("review_recheck", chain.id);
    const ended = get(chain.id)!;
    const executor = runs.get(chain.id);
    if (!executor?.requester) return;
    const wake: ChainEndWake = {
      kind: "chain_ended", chainId: chain.id, runId: ended.workRunId, executorRunId: chain.id, threadId: executor.threadId, state,
      report: chainReport(ended, runs, steps(chain.id), findings(chain.id)),
      ...(ended.wakeEach ? { wakeEach: true as const } : {}), ...(options.quiet ? { quiet: true as const } : {}),
    };
    const row = outbox.enqueue({ key: `chain_end:${chain.id}`, kind: "wake_requester", target: executor.requester.botId, payload: wake });
    deliverAfterCommit(row.id);
  }

  /** Records an acceptance on the chain, and every open finding of it as
   * accepted-open with who accepted it and why. */
  function accept(chain: ReviewChain, reason: string, by: string, who: string): void {
    const at = now();
    touch(chain.id, { accepted_reason: reason.slice(0, 500), accepted_by: by, accepted_at: at });
    db.prepare("UPDATE review_findings SET fate = 'accepted-open', fate_reason = ?, updated_at = ? WHERE chain_id = ? AND fate = 'open'").run(`accepted by ${who}: ${reason.slice(0, 400)}`, at, chain.id);
  }

  function startRework(chain: ReviewChain, review: Run, blocking: readonly Finding[]): void {
    const work = runs.get(chain.workRunId)!;
    const { frozen: _frozen, ...requested } = work.requested;
    const rework = runs.retryWith(work.id, {
      requested, selectionSource: work.selectionSource, unassigned: true,
      ...(work.routeDecisionId ? { routeDecisionId: work.routeDecisionId } : {}),
      reason: `rework, round ${chain.round}: review run ${review.id} found ${blocking.length} blocking finding(s)`,
    });
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at) VALUES (?, ?, 'rework', ?, ?, ?)")
      .run(rework.id, chain.id, chain.round, work.id, now());
    touch(chain.id, { waiting: null });
    const brief: RunBrief = work.brief ?? { title: `Run ${work.id}`, brief: { goal: `Carry on with the work of run ${work.id}; its thread holds the brief.`, doneCheck: "as that brief says" } };
    const request: DelegateRequest = {
      title: `Rework: ${brief.title}`.slice(0, 80), brief: brief.brief,
      ...(work.workspaceId ? { workspace: { workspaceId: work.workspaceId } } : {}),
      chain: { step: "rework", text: reworkText(chain, work, review, findings(chain.id).filter((finding) => finding.round === chain.round)) },
    };
    const roomThreadId = roomThreadRuns.threadOf(work);
    const payload: QueuedRunPayload = { title: request.title, request, depth: 0, origin: null, ...(roomThreadId ? { roomThreadId } : {}) };
    const target: QueueTarget = work.roleId ? { kind: "role", id: work.roleId } : { kind: "bot", id: work.botId ?? "" };
    deps.queue.enqueue({ kind: "run", ref: rework.id, target, payload });
    afterCommit(db, () => queued?.());
  }

  /** A review run ended with its verdict. */
  function verdictOf(chain: ReviewChain, step: ChainStepRow, review: Run, verdict: NonNullable<DelegatedResult["review"]>): void {
    const at = now();
    db.prepare("UPDATE review_runs SET verdict = ? WHERE run_id = ?").run(verdict.verdict, review.id);
    const insert = db.prepare(`INSERT INTO review_findings (id, chain_id, review_run_id, reviewed_run_id, round, severity, text, evidence, repeats, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const earlier = findings(chain.id);
    for (const finding of verdict.findings) {
      const repeats = finding.repeats && earlier.some((found) => found.id === finding.repeats) ? finding.repeats : null;
      insert.run(ulid(at), chain.id, review.id, step.reviewedRunId, chain.round, finding.severity, finding.text, finding.evidence, repeats, at, at);
    }
    // The fates of the last round's findings: a blocking one this review
    // repeats still holds; one it does not is fixed, or disputed when the
    // rework disputed it with evidence.
    const now_ = findings(chain.id);
    const repeated = new Map(now_.filter((found) => found.round === chain.round && found.repeats && found.severity === "blocking").map((found) => [found.repeats!, found.id]));
    const fate = db.prepare("UPDATE review_findings SET fate = ?, fate_reason = ?, updated_at = ? WHERE id = ?");
    for (const found of now_.filter((item) => item.round === chain.round - 1 && item.severity === "blocking" && item.fate === "open")) {
      const again = repeated.get(found.id);
      if (again) fate.run("open", `still holds: review round ${chain.round} repeats it as ${again}`, at, found.id);
      else if (found.response === "disputed") fate.run("disputed", `review round ${chain.round} accepted the rework's dispute`, at, found.id);
      else fate.run("fixed", `review round ${chain.round} did not repeat it`, at, found.id);
    }
    const blocking = findings(chain.id).filter((found) => found.round === chain.round && found.severity === "blocking");
    if (verdict.verdict === "approve" || blocking.length === 0) {
      end(chain, "passed", blocking.length === 0 && verdict.verdict === "changes" ? `review run ${review.id} asked for changes with minor findings only: approved with notes` : `review run ${review.id} approved`);
      return;
    }
    // Rounds left: each round past the first was bought by one rework.
    if (chain.round - 1 < chain.rounds) {
      startRework(chain, review, blocking);
      return;
    }
    end(chain, "blocked", `${blocking.length} blocking finding(s) open after ${chain.rounds} rework round(s) (review run ${review.id})`);
  }

  function reviewEnded(chain: ReviewChain, step: ChainStepRow, review: Run): void {
    if (step.round !== chain.round) return;
    const result = resultOf(review);
    if (review.status === "succeeded" && result?.review) return verdictOf(chain, step, review, result.review);
    if (review.status === "succeeded" || review.status === "completed_with_held") {
      return end(chain, "unreviewed", `review run ${review.id} gave no verdict (${result?.status ?? "no result"})`);
    }
    if (review.status === "cancelled" || review.status === "interrupted") {
      const why = review.status === "interrupted" ? `review run ${review.id} was interrupted (${review.interruptReason ?? "restart"})` : `review run ${review.id} was cancelled`;
      const reason = runs.transitions(review.id).at(-1)?.reason ?? null;
      return end(chain, "unreviewed", why, { quiet: reason === PARENT_CANCELLED });
    }
    // Failed: the review did not happen. It is tried again, a bounded
    // number of times; the minimum is never skipped silently (P6).
    const attempts = steps(chain.id).filter((found) => found.step === "review" && found.round === chain.round).length;
    if (attempts >= MAX_REVIEW_ATTEMPTS) {
      return end(chain, "unreviewed", `${attempts} review run(s) of round ${chain.round} failed, the last ${review.id} (${review.failureClass ?? "failed"})`);
    }
    touch(chain.id, { waiting: `review run ${review.id} failed (${review.failureClass ?? "failed"}); Hattera tries again` });
    deps.timers.schedule("review_recheck", chain.id, now() + REVIEW_RECHECK_MS);
  }

  function reworkEnded(chain: ReviewChain, step: ChainStepRow, rework: Run): void {
    if (step.round !== chain.round) return;
    const result = resultOf(rework);
    const at = now();
    const answer = db.prepare("UPDATE review_findings SET response = ?, response_evidence = ?, response_run_id = ?, updated_at = ? WHERE id = ? AND chain_id = ? AND round = ?");
    for (const response of result?.findingResponses ?? []) answer.run(response.response, response.evidence || null, rework.id, at, response.findingId, chain.id, chain.round);
    const due = rework.status === "succeeded" && deliveredWork(result);
    if (!due) {
      const how = rework.status === "succeeded" ? `its result is ${result?.status ?? "missing"}` : `it ended ${rework.status}${rework.failureClass ? ` (${rework.failureClass})` : ""}`;
      const quiet = rework.status === "cancelled" && runs.transitions(rework.id).at(-1)?.reason === PARENT_CANCELLED;
      return end(chain, "blocked", `the rework of round ${chain.round} (run ${rework.id}) did not finish: ${how}; the blocking findings stay open`, { quiet });
    }
    const round = chain.round + 1;
    touch(chain.id, { round, work_run_id: rework.id, waiting: null });
    runs.setReviewState([rework.id], "pending");
    enqueueStart(chain, rework.id, round);
  }

  return {
    startFor(run, options = {}) {
      return inTransaction(db, () => {
        if (run.kind !== "delegation" || run.parentRunId !== null || run.status !== "succeeded" || stepOf(run.id)) return null;
        const existing = get(run.id);
        if (existing) return { chain: existing, line: pendingLine(existing) };
        const root = run.rootRunId === run.id ? run : runs.get(run.rootRunId);
        const due = reviewDue({ policy: root?.assurance ?? null, risk: run.risk.level, result: resultOf(run) });
        if (!due) return null;
        const at = now();
        db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, wake_each, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?)`).run(run.id, run.rootRunId, run.risk.level, due.step.rounds, due.step.diversity, due.lasting ? 1 : 0,
          run.id, options.wakeEach ? 1 : 0, at, at);
        runs.setReviewState([run.id], "pending");
        const chain = get(run.id)!;
        enqueueStart(chain, run.id, 1);
        return { chain, line: pendingLine(chain, due.why) };
      });
    },
    runEnded(run) {
      const step = stepOf(run.id);
      if (!step) return;
      const chain = get(step.chainId);
      if (!chain || chain.state !== "pending") return;
      // This run's own wake, first: nobody is woken by it (ChainStepWake).
      if (run.requester) {
        const wake: ChainStepWake = { kind: "chain_step", runId: run.id, chainId: chain.id, step: step.step };
        deliverAfterCommit(outbox.enqueue({ key: wakeKey(run.id), kind: "wake_requester", target: run.requester.botId, payload: wake }).id);
      }
      if (step.step === "review") reviewEnded(chain, step, run);
      else reworkEnded(chain, step, run);
    },
    get,
    chainOfWork,
    stepOf,
    reworked: (runId) => db.prepare("SELECT 1 FROM review_runs WHERE step = 'rework' AND reviewed_run_id = ? LIMIT 1").get(runId) !== undefined,
    steps,
    findings,
    pending() {
      return (db.prepare("SELECT * FROM review_chains WHERE state = 'pending' ORDER BY created_at, id").all() as unknown as ChainRow[]).map(toChain);
    },
    setWaiting(chainId, why, recheck) {
      inTransaction(db, () => {
        const chain = get(chainId);
        if (!chain || chain.state !== "pending") return;
        touch(chainId, { waiting: why.slice(0, 500) });
        if (recheck) deps.timers.schedule("review_recheck", chainId, now() + REVIEW_RECHECK_MS);
      });
    },
    recordReview({ chainId, round, runId, reviewedRunId, diversity }) {
      inTransaction(db, () => {
        db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, diversity_json, created_at) VALUES (?, ?, 'review', ?, ?, ?, ?)")
          .run(runId, chainId, round, reviewedRunId, JSON.stringify(diversity), now());
        touch(chainId, { waiting: null });
        deps.timers.cancel("review_recheck", chainId);
        afterCommit(db, () => queued?.());
      });
    },
    integrateRefusal(run) {
      if (run.reviewState === "none" || run.reviewState === "passed") return null;
      const chain = chainOfWork(run.id);
      if (!chain) return null;
      if (chain.accepted) return null;
      const reviews = steps(chain.id).filter((step) => step.step === "review");
      const last = reviews.at(-1);
      const reviewRun = last ? `review run ${last.runId}` : "no review run yet";
      if (run.reviewState === "pending") {
        return `run ${run.id}'s required review is pending (round ${chain.round}, ${reviewRun}${chain.waiting ? `; waiting: ${chain.waiting}` : ""}); integrate it once the review passes${chain.risk === "normal" ? ", or accept it with accept_review and a reason" : "; at high risk only the owner can accept it, in Needs you"}`;
      }
      const open = openBlocking(findings(chain.id)).length;
      const state = run.reviewState === "blocked" ? `blocked with ${open} blocking finding(s) open` : `unreviewed (${chain.endReason ?? "the review did not finish"})`;
      const how = chain.risk === "normal" ? "redo it with previous_run, or accept it with accept_review and a reason" : "redo it with previous_run; at high risk only the owner can accept it, in Needs you";
      return `run ${run.id}'s required review is ${state} (${reviewRun}); ${how}`;
    },
    acceptReview(runId, reason, by) {
      return inTransaction(db, () => {
        const run = runs.get(runId);
        const chain = run ? chainOfWork(run.id) : null;
        if (!run || !chain) return { ok: false as const, error: `run ${runId} has no review to accept` };
        if (chain.risk === "high") {
          return { ok: false as const, error: `run ${runId} is high risk: only the owner can accept its review, not the lead; the owner can accept it in Needs you` };
        }
        if (chain.risk !== "normal") return { ok: false as const, error: `run ${runId}'s review is accepted only at normal risk` };
        const text = reason.trim();
        if (!text) return { ok: false as const, error: "accept_review needs a reason" };
        accept(chain, text, by, by);
        return { ok: true as const };
      });
    },
    ownerAccept(runId, reason) {
      return inTransaction(db, () => {
        const run = runs.get(runId);
        if (!run) return { ok: false as const, status: 404, error: `There is no run ${runId}.` };
        const chain = chainOfWork(run.id);
        if (!chain || run.reviewState === "none") return { ok: false as const, status: 409, error: `Run ${runId} has no review to accept.` };
        if (run.reviewState === "passed") return { ok: false as const, status: 409, error: `Run ${runId}'s review passed; there is nothing to accept.` };
        const text = reason.trim();
        if (!text) return { ok: false as const, status: 400, error: "Say why you accept it: a reason is required." };
        accept(chain, text, OWNER_ACCEPTS, "the owner");
        return { ok: true as const, chainId: chain.id };
      });
    },
    ownerAcceptDue(run) {
      if (run.reviewState !== "blocked" && run.reviewState !== "unreviewed") return false;
      const chain = chainOfWork(run.id);
      return chain !== null && chain.risk === "high" && chain.accepted === null;
    },
    goingStatus(run) {
      if (live(run)) return run.status;
      const others = runs.list({ rootRunId: run.rootRunId }).filter((other) => other.id !== run.id && live(other));
      if (others.some((other) => other.status === "running")) return "running";
      if (others.some((other) => other.status === "queued")) return "queued";
      if (others.length) return others[0]!.status;
      if (run.reviewState !== "pending") return run.status;
      // Pending with no run yet: about to be queued, unless it waits on
      // something that may take hours (no reviewer, no model).
      const chain = chainOfWork(run.id);
      return chain && chain.state === "pending" && chain.waiting === null ? "queued" : "waiting";
    },
    onQueued(listener) {
      queued = listener;
    },
  };
}

function pendingLine(chain: ReviewChain, why?: string): string {
  return `review: pending. Hattera reviews this result${why ? ` (${why})` : ""} with up to ${chain.rounds} rework round(s), and wakes you once when the review ends; integrate waits for it.`;
}

// ── The reviewer's pick (D4) ────────────────────────────────────────────

/** The reviewed run's model, as the run itself says: the engine's own
 * answer when it gave one. */
export interface ReviewedModel {
  instanceId: string;
  model: string;
  vendor: string | null;
}

export function reviewedModelOf(run: Pick<Run, "requested" | "actualModel">, world: Pick<RouterWorld, "pool">): ReviewedModel {
  const model = run.actualModel ?? run.requested.model;
  const entry = world.pool.entries.find((found) => found.instanceId === run.requested.instanceId && found.model === model)
    ?? world.pool.entries.find((found) => found.instanceId === run.requested.instanceId && found.model === run.requested.model);
  return { instanceId: run.requested.instanceId, model, vendor: entry?.vendor ?? null };
}

/** The tier a review runs on: the reviewing role's default at normal risk;
 * at high risk its highest high-risk tier the pool has, else its highest
 * allowed (plan section 4.2). */
export function reviewTierOf(role: RolePolicy, risk: Risk, poolTiers: readonly string[]): string {
  if (risk !== "high") return role.defaultTier;
  const pick = (tiers: readonly string[]) => [...tiers].filter((tier) => poolTiers.includes(tier)).sort((a, b) => poolTiers.indexOf(b) - poolTiers.indexOf(a))[0];
  return pick(role.highRiskTiers) ?? pick(role.allowedTiers) ?? role.defaultTier;
}

export type ReviewPick =
  | { ok: true; decision: RouteDecisionDraft; diversity: DiversityOutcome }
  | { ok: false; error: string };

/** The reviewer's model, by the diversity order keyed to the reviewed run's
 * actual model (D4): another vendor in the review tier; else another model
 * there; else another vendor one tier down; else the same model, recorded
 * as diversity not met. `required` changes nothing in the order: step 4 is
 * reached only when the pool offers no alternative in those places. The
 * router lists the candidates (its exclusions, quota with the lead's
 * reserve, and the role's own diversity rules hold); the pick is recorded
 * as a system decision with its reason. */
export function reviewPick(world: RouterWorld, role: RolePolicy, input: { risk: Risk; diversity: AssuranceDiversity; reviewed: ReviewedModel; related?: RelatedRun; approvalMode?: RouteConstraints["approvalMode"] }): ReviewPick {
  const profile: RouteProfile = input.risk === "high" ? { highRisk: true } : {};
  const constraints: RouteConstraints = { ...(input.related ? { related: [input.related] } : {}), ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}) };
  const list = candidates(world, role, profile, constraints).candidates;
  if (!list.length) {
    const decided = decide(world, { role, profile, constraints, requestedBy: { kind: "system", component: "review-chain" } });
    return { ok: false, error: decided.ok ? `no model can serve the ${role.roleId} role now` : decided.error };
  }
  const tiers = world.pool.tiers;
  const wanted = reviewTierOf(role, input.risk, tiers);
  // The review tier is the one wanted, or, when nothing there can serve,
  // the tier the router ranks first.
  const reviewTier = list.some((found) => found.tier === wanted) ? wanted : list[0]!.tier;
  const below = tiers[tiers.indexOf(reviewTier) - 1];
  const { reviewed } = input;
  const otherVendor = (found: Candidate) => found.vendor !== null && reviewed.vendor !== null && found.vendor !== reviewed.vendor;
  const otherModel = (found: Candidate) => found.key.model !== reviewed.model;
  const inTier = (tier: string | undefined) => (found: Candidate) => found.tier === tier;
  const order: { step: 1 | 2 | 3; test: (found: Candidate) => boolean; note: string }[] = [
    { step: 1, test: (found) => inTier(reviewTier)(found) && otherVendor(found), note: `another vendor in the review tier (${reviewTier})` },
    { step: 2, test: (found) => inTier(reviewTier)(found) && otherModel(found), note: `another model in the review tier (${reviewTier}); no other vendor there` },
    { step: 3, test: (found) => inTier(below)(found) && otherVendor(found), note: `another vendor one tier down (${below ?? "none"}); no other model in the review tier` },
  ];
  let chosen: Candidate | null = null;
  let diversity: DiversityOutcome | null = null;
  for (const rule of order) {
    const found = list.find(rule.test);
    if (found) {
      chosen = found;
      diversity = { policy: input.diversity, step: rule.step, met: true, note: rule.note };
      break;
    }
  }
  if (!chosen) {
    chosen = list.find(inTier(reviewTier)) ?? list[0]!;
    diversity = { policy: input.diversity, step: 4, met: false,
      note: `diversity not met: the pool offers no other vendor or model to review ${reviewed.model} (${input.diversity})` };
  }
  const decided = decide(world, { role, profile, constraints, requestedBy: { kind: "system", component: "review-chain" }, pick: chosen.key,
    reason: `review diversity: ${diversity!.note}` });
  if (!decided.ok) return { ok: false, error: decided.error };
  return { ok: true, decision: decided.decision, diversity: diversity! };
}

/** The role a review goes to: verifier when it has bots bound, else the
 * first reader-class role with bots bound; null when none has. */
export function reviewRoleOf(roles: readonly RolePolicy[]): RolePolicy | null {
  const readers = roles.filter((role) => role.writerClass === "reader" && role.bots.length > 0);
  return readers.find((role) => role.roleId === PREFERRED_REVIEW_ROLE) ?? readers[0] ?? null;
}

// ── Texts ───────────────────────────────────────────────────────────────

function briefLines(brief: RunBrief | null): string[] {
  if (!brief) return ["(the brief was not kept with the run; its thread holds it)"];
  const { brief: b } = brief;
  return [
    `Title: ${brief.title}`,
    `Goal: ${b.goal}`,
    ...(b.scopeIn ? [`In scope: ${b.scopeIn}`] : []),
    ...(b.scopeOut ? [`Out of scope: ${b.scopeOut}`] : []),
    ...(b.files?.length ? [`Files: ${b.files.join(", ")}`] : []),
    `Done when: ${b.doneCheck}`,
  ];
}

function resultLines(run: Run): string[] {
  const result = resultOf(run);
  if (!result) return [`Result of run ${run.id}: none was submitted.`];
  return [
    `Result of run ${run.id}: ${result.status}`,
    `Summary: ${result.summary}${result.truncated ? " [cut]" : ""}`,
    ...(result.artifacts.length ? [`Artifacts: ${result.artifacts.join(", ")}`] : []),
    ...(result.openQuestions.length ? [`Open questions: ${result.openQuestions.join(" | ")}`] : []),
    stampLine(result.workspace, run.workspaceId),
    result.checks?.length
      ? `Checks run by Hattera: ${result.checks.map((check) => `${check.kind} ${check.passed ? "passed" : "failed"} (evidence ${check.evidenceId}${check.sha ? `, at ${short(check.sha)}` : ""})`).join("; ")}`
      : "Checks run by Hattera: none (the project has no test commands, or the run worked in no workspace).",
  ];
}

/** Blocking findings still open on the work as it stands: one a later
 * round repeated is carried by that later finding. */
export const openBlocking = (found: readonly Finding[]): Finding[] =>
  found.filter((finding) => finding.severity === "blocking" && finding.fate === "open" && !found.some((later) => later.repeats === finding.id));

const findingLine = (finding: Finding) => `- [${finding.id}] ${finding.severity}: ${finding.text} (evidence: ${finding.evidence})${finding.repeats ? ` [repeats ${finding.repeats}]` : ""}`;

/** What the diff part of a bundle holds. */
export interface BundleDiff {
  mergeBase: string;
  totals: { files: number; added: number; removed: number };
  text: string;
  truncated: boolean;
}

/** The review bundle (plan section 5.4): generated from records, never
 * written by a model. The original brief and done check, the executor's
 * result and artifacts, the diff (cut at BUNDLE_DIFF_BYTES, and it says
 * so) and the checks Hattera ran, the risk and its reason, the earlier
 * rounds' findings with the rework's answers, and how to report. For work
 * with no workspace, the result text and artifacts are the bundle. */
export function reviewBundle(input: { chain: ReviewChain; work: Run; diff: BundleDiff | null; checkout: { workspaceId: string; sha: string } | null; earlier: readonly Finding[]; reviewRole: string }): string {
  const { chain, work, diff, checkout } = input;
  const lines = [
    `You review the work of run ${work.id}, round ${chain.round} of at most ${chain.rounds + 1}. You judge it; you do not change it.`,
    riskLine(work.risk),
    "",
    "The brief the work was given:",
    ...briefLines(work.brief),
    "",
    ...resultLines(work),
  ];
  if (checkout) {
    lines.push("", `Your working folder is a read-only checkout of ${short(checkout.sha)}, the head the result was stamped with (workspace ${checkout.workspaceId}).`);
  } else {
    lines.push("", "This work left no workspace change to check out: the result text and its artifacts above are what you review.");
  }
  if (diff) {
    lines.push(`The change against ${short(diff.mergeBase)}: ${diff.totals.files} file(s) +${diff.totals.added} -${diff.totals.removed}.`);
    if (diff.truncated) lines.push(`The diff below is cut at ${BUNDLE_DIFF_BYTES} bytes; read the rest with git diff ${short(diff.mergeBase)} in your checkout.`);
    lines.push("```diff", diff.text, "```");
  }
  if (input.earlier.length) {
    lines.push("", "Earlier rounds' findings, with the rework's answers (a finding that still holds: give it again with repeats set to its id):");
    for (const finding of input.earlier) {
      lines.push(`${findingLine(finding)}${finding.response ? ` -> rework: ${finding.response}${finding.responseEvidence ? ` (evidence: ${finding.responseEvidence})` : ""}` : " -> no answer from the rework"}`);
    }
  }
  lines.push("",
    "Report with submit_result, status done: verdict approve or changes, and your findings. A finding is blocking when the work must not go on as it is (a defect, a missed part of the done check, a broken test), minor otherwise. Each needs its evidence: a path and line, a failing test, a trace or a quote. Check the claims in the result against the work itself; do not trust the summary. Do not re-run checks Hattera already ran unless you doubt them.");
  return lines.join("\n");
}

/** What a rework is told: the findings to answer, and how. */
export function reworkText(chain: Pick<ReviewChain, "round" | "rounds">, work: Run, review: Pick<Run, "id">, found: readonly Finding[]): string {
  const result = resultOf(work);
  return [
    `Rework, round ${chain.round} of ${chain.rounds}: review run ${review.id} found blocking problems in the work of run ${work.id}${work.workspaceId ? ", in this same workspace" : ""}.`,
    ...(result ? [`That run's result: ${result.status}. ${result.summary.slice(0, 600)}`] : []),
    "Findings:",
    ...found.map(findingLine),
    "Fix each blocking finding, or dispute it with evidence (a test, a trace or a quote) if it is wrong. Minor findings are notes. The next review judges your answers.",
  ].join("\n");
}

/** What the lead reads at the chain's end: one line first, then the
 * reviewed result, the verdict, the findings with their fates and the
 * review run ids. */
export function chainReport(chain: ReviewChain, runs: Pick<RunStore, "get">, steps: readonly ChainStepRow[], found: readonly Finding[]): string {
  const work = runs.get(chain.workRunId);
  const reviews = steps.filter((step) => step.step === "review");
  const reworks = steps.filter((step) => step.step === "rework");
  const blockingOpen = openBlocking(found);
  const lead = chain.state === "passed"
    ? `Review passed: run ${chain.workRunId}'s work may be integrated${chain.workRunId !== chain.id ? ` (it reworks run ${chain.id}; integrate run ${chain.workRunId})` : ""}.`
    : chain.state === "blocked"
      ? `Review blocked: ${blockingOpen.length} blocking finding(s) open on run ${chain.workRunId}. You decide: redo with previous_run ${chain.workRunId}${chain.risk === "normal" ? ", or accept it at integrate with accept_review and a reason" : " (at high risk only the owner can accept it, in Needs you)"}.`
      : `Unreviewed: run ${chain.workRunId}'s review did not finish (${chain.endReason ?? "no verdict"}). Integrate refuses it${chain.risk === "normal" ? " unless you accept it with accept_review and a reason" : " unless the owner accepts it in Needs you"}; you may delegate the work again with previous_run ${chain.workRunId}.`;
  const lines = [
    lead,
    `[review chain ${chain.id}] state ${chain.state} · risk ${chain.risk} · round ${chain.round}, ${reworks.length} rework(s) of at most ${chain.rounds} · ${chain.endReason ?? ""}`.trim(),
    `review runs: ${reviews.map((step) => `${step.runId} (round ${step.round}${step.verdict ? `, ${step.verdict}` : ""}${step.diversity ? `, ${step.diversity.met ? "diversity met" : "diversity not met"}` : ""})`).join(", ") || "none ran"}`,
    ...(reworks.length ? [`rework runs: ${reworks.map((step) => `${step.runId} (round ${step.round})`).join(", ")}`] : []),
    ...(work ? resultLines(work) : []),
  ];
  if (found.length) {
    lines.push("findings:");
    for (const finding of found) {
      lines.push(`- [${finding.id}] round ${finding.round} ${finding.severity}, ${finding.fate}: ${finding.text.slice(0, 300)}${finding.response ? ` (rework: ${finding.response})` : ""}`);
    }
  } else {
    lines.push("findings: none");
  }
  const text = lines.join("\n");
  return text.length > RESULT_SUMMARY_LIMIT * 4 ? `${text.slice(0, RESULT_SUMMARY_LIMIT * 4 - 1)}…` : text;
}

/** What get_run adds about a run's review chain: the chain its work is in,
 * or the chain step it is. */
export function chainLines(chains: Pick<ReviewChains, "chainOfWork" | "stepOf" | "get" | "steps" | "findings">, run: Pick<Run, "id">): string[] {
  const step = chains.stepOf(run.id);
  const chain = chains.chainOfWork(run.id) ?? (step ? chains.get(step.chainId) : null);
  if (!chain) return [];
  const lines = [`review chain ${chain.id}: ${chain.state} · risk ${chain.risk} · round ${chain.round} · up to ${chain.rounds} rework round(s)${chain.waiting ? ` · waiting: ${chain.waiting}` : ""}${chain.endReason ? ` · ${chain.endReason}` : ""}`];
  if (step) lines.push(`this run is the chain's ${step.step} of round ${step.round} (of run ${step.reviewedRunId})${step.verdict ? `, verdict ${step.verdict}` : ""}${step.diversity ? `; ${step.diversity.note}` : ""}`);
  const all = chains.steps(chain.id);
  if (all.length) lines.push(`chain runs: ${all.map((item) => `${item.step} ${item.runId} (round ${item.round}${item.verdict ? `, ${item.verdict}` : ""})`).join(", ")}`);
  const found = chains.findings(chain.id);
  if (found.length) lines.push(`findings: ${found.map((finding) => `${finding.id} ${finding.severity} ${finding.fate}`).join(", ")}`);
  return lines;
}

/** The selection a review decision runs on. */
export const selectionOf = (decision: RouteDecisionDraft): { instanceId: string; model: string; variant?: string } =>
  ({ instanceId: decision.chosen.instanceId, model: decision.chosen.model, ...(decision.chosen.variant ? { variant: decision.chosen.variant } : {}) });

/** A pool key from a chosen entry, for tests and the bundle. */
export const keyOfDecision = (decision: RouteDecisionDraft): PoolKey => ({ instanceId: decision.chosen.instanceId, model: decision.chosen.model, variant: decision.chosen.variant });

/** The stamp a work run's result carries, if any. */
export const stampOfWork = (run: Pick<Run, "result">): WorkspaceStamp | null => resultOf(run)?.workspace ?? null;
