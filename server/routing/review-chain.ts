// The review chain (assurance-routing plan, slice 3a, section 5.4; owner
// decisions D3, D4 and D5). Risk buys checking, never a stronger executor:
// a delegated run's work is reviewed by another bot, in a chat of its own, on
// a model good enough for that work, and reworked, a level higher, until the review passes or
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
//    review run: role verifier, the one role that reviews, on a bot of it
//    the requester may use (role-target.ts usableRoleBots); a child of the
//    reviewed run; a throwaway review checkout at the
//    reviewed head (A4: tools may write there, a verdict from a moved HEAD
//    is refused, and it is discarded when the review run ends). It is always
//    another bot than each that did the work. Its model stands at the work's
//    level or above, never below normal; among those it is another maker's
//    where one can be, else another model, else the one that did the work
//    (reviewPick). The brief is a generated bundle (reviewBundle). The run
//    waits in the durable capacity queue and starts like any queued
//    delegation (delegate-internal.ts dispatchQueued): no second dispatcher.
// 3. Verdict. A review run's end (the run store's `ended` hook, runEnded)
//    stores its findings. Each finding quotes the brief line it breaks, or
//    says none (A1); a quote Hattera finds in the brief (brief-quote.ts)
//    stores the finding blocking whatever the reviewer called it, with the
//    reviewer's own label kept apart. Blocking findings open with rounds
//    left, whatever the verdict word, start a rework in the same
//    transaction: a redo of the reviewed run through retryWith (same
//    root, workspace and role, a level higher: rework-route.ts), waiting in
//    the capacity queue, briefed with the original brief, the findings and
//    (at dispatch) the workspace handover.
//    A rework's done starts the next round's review. Minor findings alone
//    approve with notes.
// 4. End. No blocking finding of the round open: `passed`. Rounds out
//    with blocking findings open, or a rework that did not finish:
//    `blocked` (outcome class review_blocked, failures.ts). A review cancelled or interrupted, or one that gave no
//    verdict, or a review that can never start (its lead, the reviewed run
//    or its workspace gone): `unreviewed`. A review run that failed is tried again later
//    (review_recheck timer) up to MAX_REVIEW_ATTEMPTS per round; only
//    reviews that failed count. A queued review no bot can take any more
//    is no attempt: it leaves the line (reviewLeavesLine, cancelled with
//    REVIEWER_UNUSABLE) and the chain waits for a reviewer again. The end
//    writes one `wake_requester` row (key `chain_end:<chain>`) for the lead:
//    the reviewed result, the verdict, the findings with their fates, the
//    review run ids, and one line to read first.
//
// Review groups (0083; plan section 5.4 "Split work", C3). The lead may put
// slices in a review group at delegate time (`review_group`, a label of its
// own). Such a slice's own chain does not start at its end: startFor
// records that it was deferred to the group (the run reads review state
// `grouped`), unless its risk is high, which is reviewed at its own end
// anyway, before integrate. integrate merges grouped slices without
// waiting. request_review (review-groups.ts) starts one chain of the
// integration workspace's current head, per component: the chain covers
// every slice of the group in that component, its review reads a bundle of
// the group's briefs and the integration's diff, its rework runs in the
// integration workspace on the role and selection of the group's slice
// that ended last (the anchor, whose root holds the chain's runs), and its
// end writes its outcome on every slice it covers and wakes the lead once.
// When a group's last slice ends and some slice still awaits its review,
// the lead's wake says so (groupAwaits), and Needs you shows that work
// unreviewed until a review covers it.
//
// Easy work is read by the lead (assurance.ts leadReads): no chain starts,
// and its report says so. It is sampled like low-risk work, so that whether
// that is enough is found out and not believed.
//
// Sampling (0084, D6; sampling.ts). A low-risk run whose policy reviews
// nothing at low risk is sampled when its result left a lasting change: the
// decision is taken once in startFor (settle's transaction), kept on the run
// with the rate used, and a sampled run gets an ordinary chain on the
// normal-risk policy's rounds and diversity, marked `sampled`. It holds the
// lead's wake and integrate like any chain; the lead may accept it as at
// normal risk. A sample is a control, not a checking minimum (R5): a
// sampled chain that has waited SAMPLE_OWNER_WAIT_MS for the owner (an
// OWNER_WAITS reason) ends unreviewed as a skipped sample (`skipped_for`,
// 0086), its end waking the lead. The wait's start (`owner_wait_since`) and
// its review_wait_deadline timer are stored, so a restart neither restarts
// nor loses the deadline; a review that starts before it cancels it.
//
// Bounds (P6): nothing is skipped. No usable reviewer, or no model that can
// review now: the chain stays pending with the words (`waiting`) and their
// reason (`waiting_reason`, 0085), and is tried again by a reconcile at
// boot, on every role change, and by a review_recheck timer. A reason only
// the owner can end (OWNER_WAITS: no usable reviewer, no model in the
// pool) is a blocking Needs you item derived from the waiting chains
// (needs-you/review-waiting.ts), and the lead hears it once per chain: an
// outbox row keyed by the chain, written with the wait (P8). The other
// waits end on their own: a review that could not be set up, or a review
// run that failed, is a failed attempt of the round, bounded by
// MAX_REVIEW_ATTEMPTS. Quota and spend: the review
// run waits like any run. Review picks go through the router's worker
// headroom, so they never take the lead's reserved share (quota.ts).
//
// Fates: a finding is `fixed` when the next review does not repeat it as
// blocking; `disputed` when the rework disputed it with evidence and the
// next review did not repeat it; `accepted-open` only through an
// acceptance (D5): the lead's override at integrate, below high risk (a
// sampled low-risk review included),
// or the owner's (ownerAccept: the owner-only route and Needs you's Accept,
// at any risk). Either is recorded on the chain, and integrate then lets
// the run through. A high-risk chain that ended blocked or unreviewed is a
// Needs you item until the owner accepts it or the work is redone. So is a
// chain at any risk with an open finding whose quote was verified against one
// of the owner's own rules. A line of the brief is the lead's, who wrote it:
// below high risk the lead decides about work that breaks one, and accepts it
// with a reason, settles what the line means, or has it redone (ownersToAccept;
// of 2026-12-29, in place of decision L6).
//
// Breaks by lineage (A1). A run's lineage is the runs its content was
// built from, never later ones: the run, the run it redoes or reworks
// (previous_run), transitively, and for a group's rework the slices it was
// built on; with the group chains whose review was of an integration
// holding that content (lineage()). Every answer to a finding is its own
// review_answers row about one run (repeat, fixed with evidence, the
// rework's dispute accepted, or an acceptance); a break holds for a run
// until an answer about a run of its lineage, or a group review of an
// integration holding its content, closes it. So a sibling redo's answer,
// a fix on a later rework of an ancestor, or the owner's accept of another
// run, changes nothing for it. integrate, the lead's accept and the owner's
// item read those open breaks (lineBreaks), whether or not the run has a
// chain; an open break makes a review due for a run that has none
// (startFor); a lineage too long to walk fails closed to the owner.
//
// Known limit: work delegated with workspace_id set to an integration
// workspace commits there directly. It does not pass integrate, so neither
// this gate nor any other integrate gate (C13) sees it; only the group's
// next review of that head does.
import type { ReworkAnswer } from "./rework-route.ts";
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { NEEDS_YOU_REVIEW_WAITS, type NeedsYouReviewWait } from "../../shared/api/needs-you.ts";
import type { AssuranceDiversity, AssuranceStep, Level, PoolKey, RolePolicy } from "../../shared/routing.ts";
import { isLevel } from "../../shared/routing.ts";
import { changedTestsLine, deliveredWork, isLasting, judgedTests, leadReads, leadReadsLine, reviewDue } from "./assurance.ts";
import { PARENT_CANCELLED } from "./cancel.ts";
import { checkQuote, QUOTE_MISS_TEXT, QUOTE_RULE, quoteInBriefs, ruleQuoteBrief, type QuoteBrief, type QuoteMiss } from "./brief-quote.ts";
import { matterLines } from "./matters.ts";
import { carriedOver, decisionLines, type Decision, type ForLead } from "./decisions.ts";
import { leadModelLine, RESULT_SUMMARY_LIMIT, splitLine, statusNote, type ChainStep, type DelegatedResult, type DelegateRequest, type FindingSeverity, type SubmittedFinding } from "./delegate.ts";
import type { QueuedRunPayload } from "./delegate-internal.ts";
import { lastRanAs, madeBy, makerNamesOf, NOT_KNOWN_ANOTHER, NOTHING_SEEN, reportsModel, standingOf, type Independence, type Maker, type ModelName, type NameFacts, type NamesSeen } from "./independence.ts";
import { judgeReview, madeByOthers, makersOf, makersOfChain, reviewerOf, type Reviewer } from "./makers.ts";
import type { Outbox } from "./outbox.ts";
import type { QueueTarget, RunQueue } from "./queue.ts";
import { wakeKey } from "./reconcile.ts";
import { riskLine, type ChangedChecks, type Risk } from "./risk.ts";
import { leadLabel } from "./lead-routing.ts";
import { comesBack, decide, type Exclusion, type RelatedRun, type RouteConstraints, type RouteDecisionDraft, type RouterWorld } from "./router.ts";
import { createRoomThreadRuns } from "./room-thread-runs.ts";
import { REVIEW_ROLE } from "./roles.ts";
import { rateText, readSampleRate, sampledAt } from "./sampling.ts";
import { NOT_DONE, type Run, type RunBrief, type RunStore, type StoredReviewState } from "./runs.ts";
import type { Timer, TimerService } from "./timers.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
import { withReview } from "../workspaces/check-gate.ts";
import { checkStateLine } from "../workspaces/check-state.ts";
import { outboxNotices } from "../workspaces/notices.ts";
import { patchLines, stampLine, type WorkspaceStamp } from "../workspaces/delegated.ts";

/** The role a review goes to; no other role reviews (roles.ts). */
export { REVIEW_ROLE };
/** Why a chain waits (0085). `no_reviewer`: no bot of the reviewing role
 * the requester may use, but for bots that made the work; `no_model`: nothing
 * in the pool can serve the reviewing role until the owner edits the pool
 * (poolNeedsOwner); `no_independent_model`: a rule of the role asks for
 * another vendor, account or model than the work's, and none can (0099 kept
 * it too where no model was known to be another one); `makers_unknown`:
 * nobody recorded made some of the commits, so no reviewer can be known to be
 * another bot;
 * `model_unavailable`: no model can review now for a cause that ends on its
 * own (quota, sign-in, an engine not ready);
 * `checkout`: the review checkout could not be made; `review_failed`: a
 * review run failed and is tried again. Every wait has an end: the
 * recheck timer, a role change or the owner's Bind. A review that can
 * never start (its lead, reviewed run or workspace gone) does not wait:
 * the chain ends unreviewed (endUnreviewed). */
export type WaitingReason = NobodyToReview | "model_unavailable" | "checkout" | "review_failed";
/** Why nobody can review a piece of work: what only the owner can change.
 * Where another bot's review is only preferred, the chain ends
 * unreviewed for it (`unreviewed_for`, 0099) and the work goes on; where one
 * is required, the chain waits for it and Needs you asks the owner. */
export const NOBODY_TO_REVIEW = NEEDS_YOU_REVIEW_WAITS;
export type NobodyToReview = NeedsYouReviewWait;
/** Waits that only the owner can end: nothing Hattera retries on its own
 * changes them. Needs you shows one blocking item per such reason, and the
 * lead hears once per chain when its chain enters one. */
export const OWNER_WAITS: ReadonlySet<WaitingReason> = new Set(NOBODY_TO_REVIEW);
const ownerWait = (reason: WaitingReason | null): reason is NobodyToReview => reason !== null && OWNER_WAITS.has(reason);
/** The cancel reason of a queued review run no bot can take any more: it
 * leaves the line and its chain waits for a reviewer again, without using
 * an attempt (reviewLeavesLine). */
export const REVIEWER_UNUSABLE = "no bot of the reviewing role can take this review any more";
/** Review runs of one round that may fail (not a verdict, not a cancel)
 * before the chain ends unreviewed. */
export const MAX_REVIEW_ATTEMPTS = 3;
/** How long a waiting chain waits before it tries to start its review
 * again on its own (a role change or a restart tries at once). */
export const REVIEW_RECHECK_MS = 10 * 60_000;
/** How long a review waits for a model that comes back on its own (a quota,
 * an engine starting) before it counts as not there. The number is a choice,
 * not a measurement: longer gives more reviews (a quota window can last
 * hours) and holds work, its integrate and its lead's wake that long; shorter
 * lets more work go on unreviewed. No setting changes it. A low-risk sample
 * waits SAMPLE_OWNER_WAIT_MS instead (R5). */
export const MODEL_WAIT_MS = 30 * 60_000;
/** How long a sampled chain waits for the owner (an OWNER_WAITS reason)
 * before it ends unreviewed as a skipped sample (R5). A sample is a
 * control, not a checking minimum: normal and high chains keep waiting. */
export const SAMPLE_OWNER_WAIT_MS = 24 * 60 * 60_000;
/** How long a lead has to say that work it was given to read is right. */
export const LEAD_READS_MS = 15 * 60_000;
/** How the ref of that timer starts; the run follows. */
const LEAD_TIMER = "lead_read:";
/** The diff in a review bundle is cut at this many bytes. */
export const BUNDLE_DIFF_BYTES = 40_000;
/** The outbox target of a `start_review` row: Hattera itself. */
export const REVIEW_TARGET = "hattera";
/** Who an owner's acceptance is recorded as. */
export const OWNER_ACCEPTS = "owner";

export type ChainState = Exclude<StoredReviewState, "none">;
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
  /** The kind of that wait (0085), or null; null too on a chain that
   * waited before 0085 until its next start attempt. */
  waitingReason: WaitingReason | null;
  /** Times this round's review could not be set up (0085): failed
   * attempts with the round's failed review runs. */
  startFailures: number;
  /** When this round's next attempt is due after a failed one (0085), or
   * null when none failed: a failure before it is not counted. */
  retryDueAt: number | null;
  /** When the chain's current wait that only the owner can end began
   * (0086), or null when it is not in one. */
  ownerWaitSince: number | null;
  /** The owner-only wait a sampled chain ended unreviewed for at its
   * deadline (0086): a skipped sample. Null on every other chain. */
  skippedFor: WaitingReason | null;
  /** The chain ended unreviewed because nobody could review the work
   * (0099), and why. Null when it ended any other way. */
  unreviewedFor: NobodyToReview | null;
  /** When the chain's wait for a model that comes back on its own began
   * (0099), or null when it is not in one. */
  unavailableSince: number | null;
  endReason: string | null;
  /** `runId`: the run it was given for (0099), null on an earlier one. */
  accepted: { reason: string; by: string; at: number; runId: string | null } | null;
  createdAt: number;
  endedAt: number | null;
  /** A review group's chain (0083): the group, the integration workspace
   * and the head it reviews, and the run whose root holds its runs. Null
   * on a run's own chain, which is keyed by that run. */
  groupId: string | null;
  workspaceId: string | null;
  headSha: string | null;
  anchorRunId: string | null;
  /** Started by the low-risk sample (D6, 0084): a low-risk run's review on
   * the normal-risk policy. */
  sampled: boolean;
}

/** A review group: the lead's label for slices reviewed together (0083). */
export interface ReviewGroup {
  id: string;
  label: string;
  requester: { botId: string; threadId: string };
  createdAt: number;
}

export interface ChainStepRow {
  runId: string;
  chainId: string;
  step: ChainStep;
  round: number;
  reviewedRunId: string;
  /** The reviewer's verdict word, as given. */
  verdict: "approve" | "changes" | null;
  /** What the review decided (0088), from the stored findings: passed,
   * rework or blocked. Null on a rework, a review with no verdict, and
   * rows from before 0088. */
  outcome: ReviewOutcome | null;
  diversity: DiversityOutcome | null;
  /** A review run that ended (0099): the bot that did it, the model its
   * engine reported, whether it was another bot than the work's makers and
   * whether it ran another model. Null before its end and on rows from before
   * 0099. */
  reviewerBotId: string | null;
  reviewerModel: string | null;
  independence: Independence | null;
  otherBot: boolean | null;
  /** The review was told it is a recheck, and what changed since (0112). */
  recheck: boolean;
}

/** What a review that gave a verdict decided (A1). */
export type ReviewOutcome = "passed" | "rework" | "blocked";

export interface Finding {
  id: string;
  chainId: string;
  reviewRunId: string;
  reviewedRunId: string;
  round: number;
  /** The severity Hattera stored: blocking when the reviewer said so, or
   * when the finding's `breaks` quote was found in the brief (A1). */
  severity: FindingSeverity;
  /** The severity the reviewer gave (0088); an older row's is its stored
   * severity. */
  reviewerSeverity: FindingSeverity;
  text: string;
  evidence: string;
  repeats: string | null;
  /** The brief line the reviewer says the finding breaks, quoted, or null
   * (the reviewer said none, or the row predates 0088). */
  breaks: string | null;
  /** Hattera found the quote in the brief (brief-quote.ts). */
  breaksVerified: boolean;
  /** The lead decides on it, no rework does (0111, decisions.ts FOR_LEAD). */
  forLead: ForLead | null;
  fate: FindingFate;
  fateReason: string | null;
  response: "fixed" | "disputed" | null;
  responseEvidence: string | null;
  responseRunId: string | null;
  /** The run a note was given to, to settle on its way (notes.ts). */
  givenRunId: string | null;
  createdAt: number;
}

/** One answer to a finding (A1, 0088 review_answers). */
export type AnswerKind = "repeat" | "fixed" | "disputed" | "accepted";
export interface ReviewAnswer {
  id: string;
  /** Null only for the owner's accept of a whole run whose lineage was too
   * long to check. */
  findingId: string | null;
  kind: AnswerKind;
  /** The run the answer is about: the reviewed run, or the run accepted. */
  runId: string;
  reviewRunId: string | null;
  repeatFindingId: string | null;
  evidence: string | null;
  by: string;
  createdAt: number;
}

interface AnswerRow {
  id: string;
  finding_id: string | null;
  kind: AnswerKind;
  run_id: string;
  review_run_id: string | null;
  repeat_finding_id: string | null;
  evidence: string | null;
  by: string;
  created_at: number;
}

const toAnswer = (row: AnswerRow): ReviewAnswer => ({
  id: row.id, findingId: row.finding_id, kind: row.kind, runId: row.run_id, reviewRunId: row.review_run_id, repeatFindingId: row.repeat_finding_id,
  evidence: row.evidence, by: row.by, createdAt: Number(row.created_at),
});

/** A run's lineage: the runs its content was built from, the group chains
 * that reviewed an integration holding it, and whether its walk reached
 * LINEAGE_MAX. */
interface Lineage {
  runs: Set<string>;
  groups: Set<string>;
  truncated: boolean;
}

/** Whether the owner's Accept is due for a run, and what it shows. */
export interface OwnerAcceptState {
  due: boolean;
  /** The brief lines it would accept as broken, at most NEEDS_YOU_QUOTES. */
  breaks: string[];
  /** What the run's own chain under way still waits for. */
  awaits: "new_head" | "review" | null;
  /** The lineage was too long to check, so the owner decides. */
  tooLong: boolean;
  /** Nobody could review the work, and why (0099). */
  unreviewedFor: NobodyToReview | null;
  /** Held because the work changed the checks it started with
   * (heldForChecks). */
  changedChecks: ChangedChecks | null;
  /** Its review passed, and is not known to be independent: only one from
   * before 0099. */
  reviewerUnknown?: true;
}

/** How far the review's model differs from the reviewed run's (D4). */
export interface DiversityOutcome {
  policy: AssuranceDiversity;
  /** 1: a model of another maker (on older rows, another vendor); 2: another
   * model; 4: the model that did the work, or one not known to be another, as
   * no other of the work's level could. Older rows have 3 (another vendor
   * one tier down) and 5 (another model elsewhere). */
  step: 1 | 2 | 3 | 4 | 5;
  /** False when no other model was there. */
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

/** The lead hears once per chain that its review waits on something only
 * the owner can end (OWNER_WAITS): a `wake_requester` row keyed
 * `review_waiting:<reason>:<chain>`, written with the wait. It is posted in
 * the lead's conversation and wakes nobody: the chain's end is the lead's
 * one wake. */
export interface ReviewWaitingNotice {
  kind: "review_waiting";
  chainId: string;
  /** The run whose work waits for review, and the run whose end started
   * the chain (its thread is the worker's; its requester's is the lead's). */
  runId: string;
  executorRunId: string;
  reason: WaitingReason;
  text: string;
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
  /** `unreviewed` because nobody could review it, and why. */
  unreviewedFor?: NobodyToReview;
  report: string;
  wakeEach?: true;
  quiet?: true;
  /** A review group's chain: the group's label. */
  group?: string;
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
  waiting_reason?: string | null;
  start_failures?: number | null;
  start_failures_round?: number | null;
  retry_due_at?: number | null;
  owner_wait_since?: number | null;
  skipped_for?: string | null;
  unreviewed_for?: string | null;
  unavailable_since?: number | null;
  end_reason: string | null;
  accepted_reason: string | null;
  accepted_by: string | null;
  accepted_at: number | null;
  accepted_run_id?: string | null;
  created_at: number;
  ended_at: number | null;
  group_id?: string | null;
  workspace_id?: string | null;
  head_sha?: string | null;
  anchor_run_id?: string | null;
  sampled?: number;
}

interface StepRow {
  run_id: string;
  chain_id: string;
  step: ChainStep;
  round: number;
  reviewed_run_id: string;
  verdict: "approve" | "changes" | null;
  outcome?: ReviewOutcome | null;
  diversity_json: string | null;
  reviewer_bot_id?: string | null;
  reviewer_model?: string | null;
  independence?: Independence | null;
  other_bot?: number | null;
  recheck?: number;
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
  breaks?: string | null;
  breaks_verified?: number;
  for_lead?: ForLead | null;
  reviewer_severity?: FindingSeverity | null;
  fate: FindingFate;
  fate_reason: string | null;
  response: "fixed" | "disputed" | null;
  response_evidence: string | null;
  response_run_id: string | null;
  given_run_id?: string | null;
  created_at: number;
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
  waitingReason: (row.waiting_reason ?? null) as WaitingReason | null,
  startFailures: row.start_failures_round != null && Number(row.start_failures_round) === Number(row.round) ? Number(row.start_failures ?? 0) : 0,
  retryDueAt: row.start_failures_round != null && Number(row.start_failures_round) === Number(row.round) && row.retry_due_at != null ? Number(row.retry_due_at) : null,
  ownerWaitSince: row.owner_wait_since == null ? null : Number(row.owner_wait_since),
  skippedFor: (row.skipped_for ?? null) as WaitingReason | null,
  unreviewedFor: (row.unreviewed_for ?? null) as NobodyToReview | null,
  unavailableSince: row.unavailable_since == null ? null : Number(row.unavailable_since),
  endReason: row.end_reason,
  accepted: row.accepted_at === null ? null : { reason: row.accepted_reason ?? "", by: row.accepted_by ?? "", at: Number(row.accepted_at), runId: row.accepted_run_id ?? null },
  createdAt: Number(row.created_at),
  endedAt: row.ended_at === null ? null : Number(row.ended_at),
  groupId: row.group_id ?? null,
  workspaceId: row.workspace_id ?? null,
  headSha: row.head_sha ?? null,
  anchorRunId: row.anchor_run_id ?? null,
  sampled: Number(row.sampled ?? 0) === 1,
});

const toStep = (row: StepRow): ChainStepRow => ({
  runId: row.run_id,
  chainId: row.chain_id,
  step: row.step,
  round: Number(row.round),
  reviewedRunId: row.reviewed_run_id,
  verdict: row.verdict,
  outcome: row.outcome ?? null,
  diversity: row.diversity_json === null ? null : JSON.parse(row.diversity_json) as DiversityOutcome,
  reviewerBotId: row.reviewer_bot_id ?? null,
  reviewerModel: row.reviewer_model ?? null,
  independence: row.independence ?? null,
  otherBot: row.other_bot == null ? null : Number(row.other_bot) === 1,
  recheck: Number(row.recheck ?? 0) === 1,
});

const toFinding = (row: FindingRow): Finding => ({
  id: row.id,
  chainId: row.chain_id,
  reviewRunId: row.review_run_id,
  reviewedRunId: row.reviewed_run_id,
  round: Number(row.round),
  severity: row.severity,
  reviewerSeverity: row.reviewer_severity ?? row.severity,
  text: row.text,
  evidence: row.evidence,
  repeats: row.repeats,
  breaks: row.breaks ?? null,
  breaksVerified: Number(row.breaks_verified ?? 0) === 1,
  forLead: row.for_lead ?? null,
  fate: row.fate,
  fateReason: row.fate_reason,
  response: row.response,
  responseEvidence: row.response_evidence,
  responseRunId: row.response_run_id,
  givenRunId: row.given_run_id ?? null,
  createdAt: Number(row.created_at),
});

const UNFINISHED: readonly Run["status"][] = ["queued", "running", "waiting", "suspended", "paused_by_human"];
const live = (run: Pick<Run, "status"> | null) => run !== null && UNFINISHED.includes(run.status);
const NOT_DONE_SQL = NOT_DONE.map((status) => `'${status}'`).join(", ");
/** The ended chains whose notes are looked at for one job. */
const NOTED_CHAINS = 20;
const resultOf = (run: Pick<Run, "result">) => (run.result ?? null) as DelegatedResult | null;
const short = (sha: string) => sha.slice(0, 12);

export interface ReviewChainDeps {
  db: DatabaseSync;
  runs: RunStore;
  outbox: Pick<Outbox, "enqueue" | "deliver">;
  timers: Pick<TimerService, "schedule" | "cancel" | "history">;
  queue: Pick<RunQueue, "enqueue">;
  now?: () => number;
  /** Told after a write to a chain commits (its waiting, its end, an
   * acceptance): Needs you derives the owner's item from the chains. */
  changed?: () => void;
  /** A run's project as its lead reads it (run-project.ts
   * requesterProjectLine): the chain report names the reviewed work's. */
  projectLine?: (run: Run) => string;
  /** The owner's standing rules a run's brief was given (benchmark fix
   * F2c, knowledge/retrieve.ts standingRulesShown), verbatim: a reviewer's
   * breaks quote of one the reviewed work was given verifies like a line
   * of its brief. */
  rulesShown?: (runId: string) => readonly string[];
}

/** A sample of low-risk work is a control, not a check the work needs: it
 * waits longest and holds nothing up for good. A sample of easy work at
 * normal risk takes the place of a review the policy asks for, so it waits and
 * ends as that review would. */
export const isControl = (chain: Pick<ReviewChain, "sampled" | "risk">): boolean => chain.sampled && chain.risk === "low";

/** Easy work drawn for a second bot that could not be had: the lead is its
 * reader after all, as it would have been undrawn. Not once a review said what
 * is wrong with it, nor for the rework that followed. */
const leadReadsInstead = (chain: Pick<ReviewChain, "id" | "workRunId" | "sampled" | "risk">, state: ChainState, steps: readonly Pick<ChainStepRow, "verdict">[]): boolean =>
  state === "unreviewed" && chain.sampled && !isControl(chain) && chain.workRunId === chain.id && steps.every((step) => step.verdict === null);

/** What a run's end did about its review: its chain started, or it was
 * deferred to its review group (0083). `line`: what its card carries. */
export type ChainStart =
  | { kind: "started"; chain: ReviewChain; line: string }
  | { kind: "deferred"; group: ReviewGroup; line: string }
  /** No second bot: the lead reads it (assurance.ts leadReads). */
  | { kind: "lead_reads"; line: string };

/** What request_review asks a group chain to cover (review-groups.ts). */
export interface GroupChainInput {
  group: ReviewGroup;
  workspaceId: string;
  headSha: string;
  /** Every run whose review state the chain's end writes. */
  covered: readonly string[];
  /** The run whose root holds the chain's runs: the covered slice that
   * ended last. Its role and selection do the rework. */
  anchor: Run;
  risk: Risk;
  rounds: number;
  diversity: AssuranceDiversity;
}

export interface ReviewChains {
  /** An executor run succeeded (settle): start its chain when its policy
   * asks for review, or defer it to its review group. Null when nothing is
   * reviewed. Call inside settle's transaction. */
  startFor(run: Run, options?: { wakeEach?: boolean }): ChainStart | null;
  /** The run whose root holds the chain's runs and whose thread its end is
   * posted in: the executor, or a group chain's anchor. */
  anchorOf(chain: Pick<ReviewChain, "id" | "anchorRunId">): string;
  /** The lead's review group by its label, made on first use (0083). */
  ensureGroup(requester: { botId: string; threadId: string }, label: string): ReviewGroup;
  group(groupId: string): ReviewGroup | null;
  groupByLabel(requester: { botId: string; threadId: string }, label: string): ReviewGroup | null;
  /** The group's slices: per root, its latest run that is no chain step. */
  groupMembers(groupId: string): Run[];
  /** The runs a group chain covers. */
  covered(chainId: string): string[];
  /** The group chain of this workspace and head, else the pending one of
   * this workspace (a replayed request_review), else null. */
  groupChainAt(groupId: string, workspaceId: string, headSha: string): ReviewChain | null;
  /** request_review: one chain of the integration head, its covered runs
   * pending, its start_review row, in one transaction. A replay finds the
   * chain it started (`created` false). */
  startGroup(input: GroupChainInput): { chain: ReviewChain; created: boolean };
  /** The guard (C3): the line the lead reads when the run's group has no
   * slice left going and some of its slices still await their review; else
   * null. */
  groupAwaits(run: Run): string | null;
  /** The run store's `ended` hook: a review or rework run ended. */
  runEnded(run: Run): void;
  get(chainId: string): ReviewChain | null;
  /** The chain the run's work is reviewed in: as its executor, one of its
   * reworks, or a run a group chain covers; the newest when there are
   * several (a high-risk slice's own chain, then its group's). */
  chainOfWork(runId: string): ReviewChain | null;
  /** The chain step the run is, if any. */
  stepOf(runId: string): ChainStepRow | null;
  steps(chainId: string): ChainStepRow[];
  findings(chainId: string): Finding[];
  /** Chains still pending, oldest first. */
  pending(): ReviewChain[];
  /** Pending chains that wait for this reason, oldest first. */
  waitingFor(reason: WaitingReason): ReviewChain[];
  /** The chain waits with nothing moving: why, and the kind of wait. A
   * recheck is set when `recheck`. A reason only the owner can end
   * (OWNER_WAITS) also writes the lead's notice for this chain, once. */
  setWaiting(chainId: string, why: string, recheck: boolean, reason: WaitingReason): void;
  /** The round's review could not be set up (its checkout could not be
   * made): one failed attempt, stored. Below MAX_REVIEW_ATTEMPTS the chain
   * waits and the recheck tries again; at it, the chain ends unreviewed
   * with the last error, so D5 decides. False when not pending. */
  startFailed(chainId: string, why: string): boolean;
  /** The chain's review can never start (its lead, reviewed run or
   * workspace is gone): it ends unreviewed with why, its end waking the
   * lead. False when the chain is not pending. */
  endUnreviewed(chainId: string, why: string): boolean;
  /** Nobody can review the chain's work now. `wait` (a review is required, or
   * this is a low-risk sample whose reviewer exists: review-start.ts): the
   * chain waits and the owner is asked. Otherwise it ends unreviewed for
   * that reason and the work goes on; the owner is told once per install
   * what would make reviews possible. */
  nobodyToReview(chainId: string, reason: NobodyToReview, why: string, wait: boolean): void;
  /** Every run that took part in making the chain's work now (makers.ts),
   * with its bot and models: none of them reviews it (independence.ts). */
  makers(chainId: string, facts?: NameFacts): Maker[];
  /** The makers of one run's work, in a chain or not. */
  makersOfRun(runId: string, facts?: NameFacts): Maker[];
  /** What earlier runs showed of the pool's names. */
  names: NamesSeen;
  /** The names whose review of this round failed: others are tried first. */
  failedModels(chainId: string): ModelName[];
  /** The names whose review of this chain turned out not to be known as
   * another model's than the makers': not asked again. */
  triedModels(chainId: string): ModelName[];
  /** The review_wait_deadline timer fired: a sampled chain that has waited
   * SAMPLE_OWNER_WAIT_MS for the owner ends unreviewed as a skipped sample,
   * its end waking the lead. False (nothing done) when the chain is not
   * pending, not sampled, not in an owner-only wait, or not yet due. */
  ownerWaitExpired(chainId: string): boolean;
  /** A queued review run that no bot can take any more (the capacity
   * queue found it unservable) leaves the line: cancelled with
   * REVIEWER_UNUSABLE, and its chain waits for a reviewer again, in the
   * same transaction, using no attempt. False when the run is not a queued
   * review of a pending chain (the caller then fails it as any queued run). */
  reviewLeavesLine(runId: string): boolean;
  /** Every run whose work the chain holds for review: the executor, or the
   * runs a group chain covers, and the reworks. */
  heldRuns(chain: ReviewChain): string[];
  /** A review run was queued for the chain's round (ensureReview). */
  recordReview(input: { chainId: string; round: number; runId: string; reviewedRunId: string; diversity: DiversityOutcome; recheck?: boolean }): void;
  /** The blocking findings that say the run's brief can be read two ways,
   * while its work waits for the lead to settle that. */
  unsettled(runId: string): Finding[];
  /** How often in a row a check found the run's job not ready, over all its
   * runs, and whether that is as often as Hattera asks for a rework of its own
   * accord (JOB_CHECKS). */
  failedChecks(runId: string): { count: number; spent: boolean };
  /** The job's last check before the chain's next one, and the risk it judged
   * at, when it found the job not ready. */
  checkBefore(chainId: string): { step: ChainStepRow; risk: ReviewChain["risk"] } | null;
  /** Why integrate must not merge this run now, or null (C13). */
  integrateRefusal(run: Run): string | null;
  /** The lead has to judge the run's changed tests and has not had its time yet. */
  leadStillReads(run: Run): boolean;
  /** The lead was woken in that conversation: its time starts for the work
   * there that waits for its word. */
  leadTold(lead: { botId: string; threadId: string }): void;
  /** That time is over: the owner's list is read again. False when the timer
   * was for something else. */
  leadTimeOver(timer: Timer): boolean;
  /** The lead says the run's changed tests are right. False when its word is
   * not what the run waits for. */
  leadApproves(run: Run): boolean;
  /** The lead's override at integrate (D5): below high risk only (normal,
   * and a sampled low-risk review), and never while a finding that breaks
   * the brief is open (L6): that is the owner's to accept. */
  acceptReview(runId: string, reason: string, by: string): { ok: true } | { ok: false; error: string };
  /** The owner's acceptance (D5), at any risk: the run's pending, blocked
   * or unreviewed review. Open findings become accepted-open with "accepted
   * by the owner: <reason>"; the acceptance is recorded on the chain. */
  ownerAccept(runId: string, reason: string): { ok: true; chainId: string } | { ok: false; status: number; error: string };
  /** The acceptance of its chain that covers the run's work, or null. */
  acceptedWork(runId: string): ReviewChain["accepted"];
  /** Whether the run's review waits on the owner: high risk, or an open
   * finding that breaks the brief (L6); ended blocked or unreviewed, not
   * accepted (Needs you's Accept item). */
  ownerAcceptDue(run: Run): boolean;
  /** The owner's Accept for the run, read once (Needs you reads it per
   * run): whether it is due, the brief lines it would accept as broken, what
   * a chain under way still waits for, and whether its lineage was too long
   * to check (L6 then fails closed). */
  ownerAcceptState(run: Run): OwnerAcceptState;
  /** The answers given to these findings, oldest first (A1). */
  answersFor(findingIds: readonly string[]): ReviewAnswer[];
  /** The brief lines the owner's Accept would accept as broken (L6): the
   * quotes of the open verified findings no acceptance covers, at most
   * NEEDS_YOU_QUOTES of them. Empty when the item is due for risk alone. */
  ownerAcceptBreaks(run: Run): string[];
  /** While the run waits on the owner for breaks, whether its own chain
   * under way will still answer them: a group's new head, or its review. */
  ownerAcceptAwaits(run: Run): "new_head" | "review" | null;
  /** The open breaks of the chain's work's lineage that sit outside the
   * chain (a redo's, a group's earlier head's, a sibling's), for its review
   * bundle (A1). */
  carried(chainId: string): Finding[];
  /** The other blocking findings the checks before this chain left open on the
   * job, for its review to say whether each is gone. */
  leftOpen(chainId: string): Finding[];
  /** The notes on work in that component no run was given yet (openNotes,
   * notes.ts), the newest first, of its last NOTED_CHAINS ended chains that
   * have any. One given to a run that failed is free again, unless another
   * try of it is under way or done. */
  freeNotes(projectId: string, componentId: string): Finding[];
  /** Gives those of the notes that are still free to the run. */
  giveNotes(runId: string, ids: readonly string[]): void;
  /** The notes given to any of these runs. */
  notesGiven(runIds: readonly string[]): Finding[];
  /** At a review run's submit_result (A1): the error that sends the
   * submission back because a `breaks` quote is not in the brief, counting
   * the refusal and keeping the submission; null to take it. After
   * QUOTE_REFUSALS_MAX refusals in one run the submission is taken, its
   * quotes then stored unverified; and a run that ends with no submission
   * taken after a refusal has the kept one taken (reviewEnded), so a review
   * never ends unreviewed over a quote. */
  quoteRefusal(reviewRunId: string, submitted: DelegatedResult): string | null;
  /** A review run's submission was taken: a submission kept from an earlier
   * refusal is dropped, so it can never stand in for this one. */
  submissionTaken(reviewRunId: string): void;
  /** The status a run that asked-from list holds counts as, for the held
   * wake: an ended run whose chain still goes counts as going. */
  goingStatus(run: Run): Run["status"];
  /** Set the drain the runtime runs when a chain queued a run. */
  onQueued(listener: (() => void) | null): void;
  /** Set what chooses the model of a rework (rework-route.ts); without it, a
   * rework runs on the model of the work it redoes. */
  onRework(router: ((work: Run) => ReworkAnswer) | null): void;
}

export function createReviewChains(deps: ReviewChainDeps): ReviewChains {
  const { db, runs, outbox } = deps;
  const now = deps.now ?? Date.now;
  const roomThreadRuns = createRoomThreadRuns(db, now);
  let queued: (() => void) | null = null;
  let routeRework: ((work: Run) => ReworkAnswer) | null = null;

  const get = (chainId: string): ReviewChain | null => {
    const row = db.prepare("SELECT * FROM review_chains WHERE id = ?").get(chainId) as ChainRow | undefined;
    return row ? toChain(row) : null;
  };
  const stepOf = (runId: string): ChainStepRow | null => {
    const row = db.prepare("SELECT * FROM review_runs WHERE run_id = ?").get(runId) as StepRow | undefined;
    return row ? toStep(row) : null;
  };
  const steps = (chainId: string): ChainStepRow[] =>
    (db.prepare("SELECT * FROM review_runs WHERE chain_id = ? ORDER BY round, rowid").all(chainId) as unknown as StepRow[]).map((row) => {
      const step = toStep(row);
      // An older review's, by the same rule.
      return step.step === "review" && step.verdict !== null && (step.independence === null || step.otherBot === null) ? { ...step, ...reviewerOf(db, runs, step.runId) } : step;
    });
  const findings = (chainId: string): Finding[] =>
    (db.prepare("SELECT * FROM review_findings WHERE chain_id = ? ORDER BY round, rowid").all(chainId) as unknown as FindingRow[]).map(toFinding);
  const coveredBy = (chainId: string): string[] =>
    (db.prepare("SELECT run_id FROM review_group_runs WHERE chain_id = ? ORDER BY rowid").all(chainId) as { run_id: string }[]).map((row) => row.run_id);
  /** The chains a run's work is in, newest first by insertion (rowid, never
   * a clock): its own, the one it is a rework of, and the group chains that
   * cover it. */
  const chainsOf = (runId: string): ReviewChain[] =>
    (db.prepare(`SELECT * FROM review_chains WHERE id = ? OR id IN (SELECT chain_id FROM review_runs WHERE run_id = ? AND step = 'rework')
      OR id IN (SELECT chain_id FROM review_group_runs WHERE run_id = ?) ORDER BY rowid DESC`).all(runId, runId, runId) as unknown as ChainRow[]).map(toChain);
  const chainOfWork = (runId: string): ReviewChain | null => chainsOf(runId)[0] ?? null;
  const anchorOf = (chain: Pick<ReviewChain, "id" | "anchorRunId">) => chain.anchorRunId ?? chain.id;
  /** Every run whose work the chain reviewed: the executor, or the runs a
   * group chain covers, and the reworks. */
  const workRuns = (chain: ReviewChain): string[] =>
    [...new Set([...(chain.groupId ? coveredBy(chain.id) : [chain.id]), ...steps(chain.id).filter((step) => step.step === "rework").map((step) => step.runId)])];
  const toGroup = (row: { id: string; label: string; requester_bot_id: string; requester_thread_id: string; created_at: number }): ReviewGroup =>
    ({ id: row.id, label: row.label, requester: { botId: row.requester_bot_id, threadId: row.requester_thread_id }, createdAt: Number(row.created_at) });
  const group = (groupId: string): ReviewGroup | null => {
    const row = db.prepare("SELECT * FROM review_groups WHERE id = ?").get(groupId) as Parameters<typeof toGroup>[0] | undefined;
    return row ? toGroup(row) : null;
  };
  const groupByLabel = (requester: { botId: string; threadId: string }, label: string): ReviewGroup | null => {
    const row = db.prepare("SELECT * FROM review_groups WHERE requester_bot_id = ? AND requester_thread_id = ? AND label = ?").get(requester.botId, requester.threadId, label) as Parameters<typeof toGroup>[0] | undefined;
    return row ? toGroup(row) : null;
  };
  const groupChainAt = (groupId: string, workspaceId: string, headSha: string): ReviewChain | null => {
    const row = (db.prepare("SELECT * FROM review_chains WHERE group_id = ? AND workspace_id = ? AND head_sha = ? AND unreviewed_for IS NULL ORDER BY rowid DESC LIMIT 1").get(groupId, workspaceId, headSha)
      ?? db.prepare("SELECT * FROM review_chains WHERE group_id = ? AND workspace_id = ? AND state = 'pending'").get(groupId, workspaceId)) as ChainRow | undefined;
    return row ? toChain(row) : null;
  };
  /** The risk a group chain's rework carries: that of the covered run the
   * chain's level came from. */
  const groupRisk = (chain: ReviewChain, work: Run): Run["risk"] =>
    work.risk.level === chain.risk ? work.risk : coveredBy(chain.id).map((id) => runs.get(id)).find((run) => run?.risk.level === chain.risk)?.risk ?? work.risk;
  /** Per root, the latest run of the group that is no chain step: a redo
   * stands for the work it redoes. */
  const groupMembers = (groupId: string): Run[] => {
    const all = runs.list({ reviewGroupId: groupId }).filter((run) => stepOf(run.id) === null);
    const latest = new Map<string, Run>();
    for (const run of all) latest.set(run.rootRunId, run);
    return [...latest.values()];
  };
  const touch = (chainId: string, given: Record<string, string | number | null>) => {
    // A wait's reason goes with its words, and so does its start.
    const fields: Record<string, string | number | null> = given.waiting === null ? { ...given, waiting_reason: null, unavailable_since: null } : { ...given };
    // A wait the owner alone can end keeps its start (waitFor sets it);
    // any other wait, or none, ends it and its deadline.
    if ("waiting_reason" in fields && !OWNER_WAITS.has(fields.waiting_reason as WaitingReason)) {
      fields.owner_wait_since = null;
      deps.timers.cancel("review_wait_deadline", chainId);
    }
    const keys = Object.keys(fields);
    db.prepare(`UPDATE review_chains SET ${keys.map((key) => `${key} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map((key) => fields[key]!), now(), chainId);
    if (deps.changed) afterCommit(db, deps.changed);
  };
  const deliverAfterCommit = (id: string) => afterCommit(db, () => void outbox.deliver(id));

  /** D6: a low-risk run that left a lasting change, under a policy that
   * reviews nothing at low risk but reviews normal-risk work, is sampled.
   * The decision is taken once and kept on the run with the rate in force
   * (sampling.ts); a second settle reads it back, never draws again. A
   * sampled review runs on the normal-risk policy's rounds and diversity. */
  /** The review an open break of the run's lineage makes due (A1): on the
   * policy's step at the run's risk, or the next one that reviews, or one
   * round when the policy reviews nothing. */
  function breaksDue(run: Run, policy: Run["assurance"], breaks: number): { step: AssuranceStep; lasting: boolean; why: string } | null {
    if (!breaks || !deliveredWork(resultOf(run))) return null;
    const step = [policy?.[run.risk.level], policy?.normal, policy?.high].find((candidate) => candidate && candidate.review !== "off")
      ?? { review: "always" as const, rounds: 1, diversity: "preferred" as const };
    return { step, lasting: isLasting(resultOf(run)), why: `its lineage holds ${breaks} open break(s) of the brief, which a review must answer` };
  }

  function sampleDue(run: Run, policy: Run["assurance"]): { step: NonNullable<Run["assurance"]>["normal"]; lasting: true; why: string; sampled: true } | null {
    if (!policy || run.risk.level !== "low" || policy.low.review !== "off" || policy.normal.review === "off") return null;
    const result = resultOf(run);
    if (!deliveredWork(result) || !isLasting(result)) return null;
    const decision = sampleOf(run);
    if (!decision.sampled) return null;
    return { step: policy.normal, lasting: true, sampled: true, why: `risk low: sampled for review, as ${rateText(decision.rate)} low-risk results that left a change are` };
  }

  /** The draw for one result: taken once, and read back after that. */
  function sampleOf(run: Run) {
    const rate = run.sample?.rate ?? readSampleRate(db);
    return runs.recordSample(run.id, { rate, sampled: sampledAt(run.id, rate) });
  }

  /** The level the run was handed out at, after any raise. */
  function levelOf(run: Run): Level | null {
    const row = run.routeDecisionId ? db.prepare("SELECT work_level FROM route_decisions WHERE id = ?").get(run.routeDecisionId) as { work_level: string | null } | undefined : undefined;
    return isLevel(row?.work_level) ? row.work_level : null;
  }

  function enqueueStart(chain: Pick<ReviewChain, "id" | "groupId">, reviewedRunId: string, round: number): void {
    const payload: StartReviewPayload = { chainId: chain.id, reviewedRunId, round };
    // A group chain's first round reviews its anchor's root, which may hold
    // that run's own chain too: keyed by the chain.
    const row = outbox.enqueue({ key: `start_review:${chain.groupId ? chain.id : reviewedRunId}:${round}`, kind: "start_review", target: REVIEW_TARGET, payload });
    deliverAfterCommit(row.id);
  }

  /** The chain waits: its words and reason, its recheck, and for a wait
   * only the owner can end, the lead's notice for this chain (once: keyed
   * by the reason and the chain). Inside the caller's transaction. */
  function waitFor(chain: ReviewChain, why: string, recheck: boolean, reason: WaitingReason): void {
    touch(chain.id, { waiting: why.slice(0, 500), waiting_reason: reason });
    if (recheck) deps.timers.schedule("review_recheck", chain.id, now() + REVIEW_RECHECK_MS);
    if (reason === "model_unavailable") db.prepare("UPDATE review_chains SET unavailable_since = COALESCE(unavailable_since, ?) WHERE id = ?").run(now(), chain.id);
    if (!OWNER_WAITS.has(reason)) return;
    // The owner-only wait's start is kept across rechecks, restarts and a
    // move between two such reasons, so a sampled chain's deadline is set
    // from when it first began waiting for the owner (R5).
    db.prepare("UPDATE review_chains SET owner_wait_since = COALESCE(owner_wait_since, ?) WHERE id = ?").run(now(), chain.id);
    const since = get(chain.id)!.ownerWaitSince!;
    if (isControl(chain)) deps.timers.schedule("review_wait_deadline", chain.id, since + SAMPLE_OWNER_WAIT_MS);
    const executor = runs.get(anchorOf(chain));
    if (!executor?.requester) return;
    const notice: ReviewWaitingNotice = {
      kind: "review_waiting", chainId: chain.id, runId: chain.workRunId, executorRunId: executor.id, reason,
      text: waitingNoticeText(chain, reason, chain.groupId ? group(chain.groupId)?.label ?? chain.groupId : null),
    };
    deliverAfterCommit(outbox.enqueue({ key: `review_waiting:${reason}:${chain.id}`, kind: "wake_requester", target: executor.requester.botId, payload: notice }).id);
  }

  /** The chain ends: its state on every run of its work, its recheck gone,
   * and the lead's one wake. */
  function end(chain: ReviewChain, state: ChainState, reason: string, options: { quiet?: boolean; skippedFor?: WaitingReason; unreviewedFor?: NobodyToReview } = {}): void {
    const at = now();
    touch(chain.id, { state, end_reason: reason.slice(0, 500), waiting: null, ended_at: at, ...(options.skippedFor ? { skipped_for: options.skippedFor } : {}),
      ...(options.unreviewedFor ? { unreviewed_for: options.unreviewedFor } : {}) });
    runs.setReviewState(workRuns(chain), state);
    if (leadReadsInstead(chain, state, steps(chain.id))) giveToLead(chain.workRunId);
    deps.timers.cancel("review_recheck", chain.id);
    deps.timers.cancel("review_wait_deadline", chain.id);
    const ended = get(chain.id)!;
    const executor = runs.get(anchorOf(chain));
    if (!executor?.requester) return;
    const label = chain.groupId ? group(chain.groupId)?.label ?? chain.groupId : null;
    // The lead's one wake for this chain also says what its group still
    // awaits, if anything.
    const awaits = executor.reviewGroupId ? groupAwaits(executor) : null;
    const wake: ChainEndWake = {
      kind: "chain_ended", chainId: chain.id, runId: ended.workRunId, executorRunId: executor.id, threadId: executor.threadId, state,
      ...(options.unreviewedFor ? { unreviewedFor: options.unreviewedFor } : {}),
      report: `${chainReport(ended, runs, steps(chain.id), findings(chain.id), label === null ? null : { label, covered: coveredBy(chain.id) }, deps.projectLine, ownersBreaksOf(ended.workRunId), answersOf(chain.id), spentOn(ended))}${awaits ? `\n${awaits}` : ""}`,
      ...(ended.wakeEach ? { wakeEach: true as const } : {}), ...(options.quiet ? { quiet: true as const } : {}), ...(label !== null ? { group: label } : {}),
    };
    const row = outbox.enqueue({ key: `chain_end:${chain.id}`, kind: "wake_requester", target: executor.requester.botId, payload: wake });
    deliverAfterCommit(row.id);
  }

  function nobodyToReview(chain: ReviewChain, reason: NobodyToReview, why: string, wait: boolean): void {
    // Work held for its checks waits whatever the policy prefers, unless the
    // lead can be its reader: then its word is what it waits for.
    // So does high-risk work: its review starts once there is a reviewer.
    if (wait || chain.risk === "high" || (workChecks(chain, runs) !== null && !leadReadsInstead(chain, "unreviewed", steps(chain.id)))) return waitFor(chain, why, true, reason);
    // A sample that waited its day for a model that was there: skipped (R5).
    end(chain, "unreviewed", why, { unreviewedFor: reason, ...(isControl(chain) && chain.unavailableSince !== null ? { skippedFor: reason } : {}) });
    // Once per install and cause, whatever the number of runs: the row's key
    // is unique.
    deliverAfterCommit(outboxNotices(outbox)(`reviews_missing:${reason}`, { topic: "reviews_missing", workspaceId: null, message: REVIEWS_MISSING[reason] }));
  }

  const makers = (chain: ReviewChain, facts?: NameFacts): Maker[] => makersOfChain(db, runs, chain.id, facts);

  /** A review run ended: who did it is stored with it, whether that is
   * another bot than the work's makers, and whether it ran another model. */
  function noteReviewer(chain: ReviewChain, review: Run): Reviewer | null {
    // It left the line before any bot took it.
    if (review.botId === null) return null;
    const reviewer = judgeReview(db, runs, chain.id, review);
    db.prepare("UPDATE review_runs SET reviewer_bot_id = ?, reviewer_model = ?, independence = ?, other_bot = ? WHERE run_id = ?")
      .run(review.botId, review.actualSource === "engine_reported" ? review.actualModel : null, reviewer.independence, reviewer.otherBot ? 1 : 0, review.id);
    return reviewer;
  }

  function groupAwaits(run: Run): string | null {
    const found = run.reviewGroupId ? group(run.reviewGroupId) : null;
    if (!found) return null;
    const members = groupMembers(found.id);
    if (members.some((member) => live(member))) return null;
    const waiting = members.filter((member) => member.reviewState === "grouped");
    if (!waiting.length) return null;
    return `review group "${found.label}": every slice has ended, and ${waiting.length} await the group's review (run ${waiting.map((member) => member.id).join(", ")}). Integrate them, then call request_review with group "${found.label}" and the integration workspace_id (or project and component), once per component; until then their work is unreviewed.`;
  }

  /** The acceptance of the chain's work that covers this run's: an acceptance
   * is for the work that was seen, so a rework after it needs its own. */
  const acceptedFor = (chain: ReviewChain, runId: string) => (chain.accepted && acceptanceCovers(chain, steps(chain.id), runId) ? chain.accepted : null);

  /** Records an acceptance of the run's work on the chain, and every open finding of it as
   * accepted-open with who accepted it and why. */
  function accept(chain: ReviewChain, runId: string, reason: string, by: string, who: string): void {
    const at = now();
    touch(chain.id, { accepted_reason: reason.slice(0, 500), accepted_by: by, accepted_at: at, accepted_run_id: runId });
    db.prepare("UPDATE review_findings SET fate = 'accepted-open', fate_reason = ?, updated_at = ? WHERE chain_id = ? AND fate = 'open'").run(`accepted by ${who}: ${reason.slice(0, 400)}`, at, chain.id);
  }

  /** A run's lineage (A1, L6): the runs its content was built from, never
   * runs that came later. The run; the run it redoes (previous_run), and
   * for a rework the run it reworks (a rework's previous_run too),
   * transitively; for a group's rework, the slices its chain covers, which
   * it was built on. `groups`: the group chains whose review was of an
   * integration holding this content (they cover a run of the lineage, or
   * the run is one of their reworks): their findings and answers count. A
   * later rework of an ancestor, or another work run of a shared chain, is
   * no ancestor. A walk that reaches LINEAGE_MAX runs stops and says so:
   * the caller fails closed. */
  function lineage(runId: string): Lineage {
    const seen = new Set<string>();
    const groups = new Set<string>();
    const todo = [runId];
    while (todo.length && seen.size < LINEAGE_MAX) {
      const id = todo.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const run = runs.get(id);
      if (run?.previousRunId) todo.push(run.previousRunId);
      const step = stepOf(id);
      const own = step?.step === "rework" ? get(step.chainId) : null;
      if (own?.groupId) {
        groups.add(own.id);
        todo.push(...coveredBy(own.id));
      }
      for (const row of db.prepare("SELECT chain_id FROM review_group_runs WHERE run_id = ?").all(id) as { chain_id: string }[]) groups.add(row.chain_id);
    }
    return { runs: seen, groups, truncated: todo.some((id) => !seen.has(id)) };
  }

  const marks = (ids: readonly string[]) => ids.map(() => "?").join(", ");

  /** The chain of the check before this chain's first: that of the nearest run
   * its work redoes that was checked; for a group, that of the head before. */
  function chainBefore(chain: ReviewChain): ReviewChain | null {
    if (chain.groupId) {
      const row = db.prepare("SELECT * FROM review_chains WHERE group_id = ? AND workspace_id = ? AND rowid < (SELECT rowid FROM review_chains WHERE id = ?) ORDER BY rowid DESC LIMIT 1").get(chain.groupId, chain.workspaceId, chain.id) as ChainRow | undefined;
      return row ? toChain(row) : null;
    }
    const seen = new Set<string>();
    for (let id = runs.get(chain.id)?.previousRunId ?? null; id && !seen.has(id); id = runs.get(id)?.previousRunId ?? null) {
      seen.add(id);
      const found = chainOfWork(id);
      if (found && found.id !== chain.id) return found;
    }
    return null;
  }

  /** The checks in a row that found a job not ready, up to this chain's last
   * one, and their chains, newest first. One that let the work through, or work
   * accepted as it is, starts the count again. */
  function failedInARow(last: ReviewChain | null): { count: number; chains: ReviewChain[] } {
    let count = 0;
    const chains: ReviewChain[] = [];
    const seen = new Set<string>();
    for (let chain = last; chain && !seen.has(chain.id) && !chain.accepted; chain = chainBefore(chain)) {
      seen.add(chain.id);
      const ended = steps(chain.id).filter((step) => step.step === "review" && step.outcome !== null).reverse();
      const passed = ended.findIndex((step) => step.outcome === "passed");
      count += passed === -1 ? ended.length : passed;
      if (passed !== 0 && ended.length) chains.push(chain);
      if (passed !== -1) break;
    }
    return { count, chains };
  }
  const spentOn = (chain: ReviewChain): number => {
    const { count } = failedInARow(chain);
    return count >= spentAt(chain) ? count : 0;
  };
  const spentAt = (chain: Pick<ReviewChain, "rounds">) => Math.max(JOB_CHECKS, chain.rounds + 1);
  const leftOpen = (chain: ReviewChain): Finding[] => {
    const due = new Set(dueAnswers(chain).map((found) => found.id));
    // The last one only: it repeated what still held of those before it.
    const before = failedInARow(chain).chains.find((found) => found.id !== chain.id);
    return before ? openBlocking(findings(before.id)).filter((found) => !due.has(found.id)) : [];
  };

  /** Records one answer to a finding (A1), never overwriting the finding:
   * what a later review, or an acceptance, said about it for one run. */
  function answer(input: { findingId: string | null; kind: AnswerKind; runId: string; reviewRunId?: string | null; repeatFindingId?: string | null; evidence?: string | null; by: string; headSha?: string | null }): void {
    db.prepare(`INSERT INTO review_answers (id, finding_id, kind, run_id, review_run_id, repeat_finding_id, evidence, by, created_at, head_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ulid(now()), input.findingId, input.kind, input.runId, input.reviewRunId ?? null, input.repeatFindingId ?? null, input.evidence?.slice(0, MAX_ANSWER_EVIDENCE) ?? null, input.by, now(), input.headSha ?? null);
  }

  /** The owner accepted the whole run, its lineage too long to check. */
  const runAccepted = (runId: string): boolean =>
    db.prepare("SELECT 1 FROM review_answers WHERE finding_id IS NULL AND kind = 'accepted' AND by = ? AND run_id = ? LIMIT 1").get(OWNER_ACCEPTS, runId) !== undefined;

  /** The open breaks of the brief in a lineage (A1, L6). Each verified
   * finding on a run of the lineage starts a line. The line moves forward
   * along a repeat only when the repeating review was about a run of the
   * lineage, so a sibling redo's repeat never moves it; it closes only by
   * a fixed, disputed or accepted answer about a run of the lineage, so a
   * sibling's answer, or the owner's accept of another run, never closes
   * it. A line's head that is still open is an open break. */
  function lineBreaks(within: Lineage): Finding[] {
    const ids = [...within.runs];
    const groups = [...within.groups];
    // A row is about this lineage when it reviewed one of its runs, or was
    // found by a group review of an integration holding its content.
    const about = (run: string, chain: string) => `(${run} IN (${marks(ids)})${groups.length ? ` OR ${chain} IN (${marks(groups)})` : ""})`;
    const aboutArgs = [...ids, ...groups];
    const heads = new Map<string, { head: Finding; line: Set<string> }>();
    const starts = (db.prepare(`SELECT * FROM review_findings WHERE breaks_verified = 1 AND ${about("reviewed_run_id", "chain_id")} ORDER BY rowid`).all(...aboutArgs) as unknown as FindingRow[]).map(toFinding);
    for (const start of starts) {
      let head = start;
      const line = new Set([start.id]);
      for (;;) {
        const next = db.prepare(`SELECT * FROM review_findings WHERE repeats = ? AND ${about("reviewed_run_id", "chain_id")} ORDER BY rowid DESC LIMIT 1`).get(head.id, ...aboutArgs) as FindingRow | undefined;
        if (!next || line.has(next.id)) break;
        head = toFinding(next);
        line.add(head.id);
      }
      const known = heads.get(head.id);
      if (known) for (const id of line) known.line.add(id);
      else heads.set(head.id, { head, line });
    }
    // An answer closes a line when it is about a run of the lineage, or was
    // given by a group review of an integration holding its content.
    const answeredBy = `(run_id IN (${marks(ids)})${groups.length ? ` OR review_run_id IN (SELECT run_id FROM review_runs WHERE chain_id IN (${marks(groups)}))` : ""})`;
    return [...heads.values()].filter(({ line }) => {
      const lineIds = [...line];
      return db.prepare(`SELECT 1 FROM review_answers WHERE kind IN ('fixed', 'disputed', 'accepted') AND finding_id IN (${marks(lineIds)}) AND ${answeredBy} LIMIT 1`)
        .get(...lineIds, ...aboutArgs) === undefined;
    }).map(({ head }) => head);
  }

  /** The answers given to a chain's findings, from any run (A1). */
  const answersOf = (chainId: string): ReviewAnswer[] =>
    (db.prepare("SELECT a.* FROM review_answers a JOIN review_findings f ON f.id = a.finding_id WHERE f.chain_id = ? ORDER BY a.rowid").all(chainId) as unknown as AnswerRow[]).map(toAnswer);

  /** The open breaks of the run's lineage. */
  const breaksOfRun = (runId: string): Finding[] => lineBreaks(lineage(runId));

  /** Those of them only the owner may accept. */
  const ownersBreaksOf = (runId: string): Finding[] => {
    const run = runs.get(runId);
    return run ? ownersToAccept(run, breaksOfRun(runId)) : [];
  };

  /** The breaks a chain's next review must answer (A1): every open break of
   * its work's lineage, its own earlier rounds' and those it carries from
   * the work before it (a redo's, a group's earlier head's). A sibling's
   * answer does not count; its own review must answer each, by a repeat or
   * as fixed with evidence. */
  const dueAnswers = (chain: ReviewChain): Finding[] => breaksOfRun(chain.workRunId);

  function startRework(chain: ReviewChain, review: Run, blocking: readonly Finding[]): void {
    const work = runs.get(chain.workRunId)!;
    const next = routeRework?.(work) ?? null;
    const { frozen: _frozen, ...same } = work.requested;
    const requested = next?.route?.requested ?? same;
    const selectionSource = next?.route ? "recovery" as const : work.selectionSource;
    const routeDecisionId = next?.route?.routeDecisionId ?? work.routeDecisionId;
    const reason = `rework, round ${chain.round}: review run ${review.id} found ${blocking.length} blocking finding(s)${next ? `. ${next.why}` : ""}`;
    // A group chain's first rework: a redo of its anchor, in the
    // integration workspace (the anchor worked in its own slice), on the
    // anchor's role, briefed with the group's briefs; it is
    // a chain step, never a slice of the group. A later round redoes that
    // rework, in the same workspace, as a run's own chain does.
    const rework = chain.groupId && chain.workspaceId && work.workspaceId !== chain.workspaceId
      ? runs.create({
        kind: "delegation", requested, selectionSource, previousRunId: work.id,
        ...(work.roleId ? { roleId: work.roleId } : {}),
        ...(routeDecisionId ? { routeDecisionId } : {}),
        workspaceId: chain.workspaceId,
        ...(work.requester ? { requester: work.requester } : {}),
        risk: groupRisk(chain, work),
        brief: groupBrief(group(chain.groupId)?.label ?? chain.groupId, coveredBy(chain.id).map((id) => runs.get(id)).filter((run): run is Run => run !== null && stepOf(run.id) === null)),
        reviewGroupId: null, reason,
      })
      : runs.retryWith(work.id, {
        requested, selectionSource, unassigned: true,
        ...(routeDecisionId ? { routeDecisionId } : {}),
        reason,
      });
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at) VALUES (?, ?, 'rework', ?, ?, ?)")
      .run(rework.id, chain.id, chain.round, work.id, now());
    next?.route?.made(rework);
    touch(chain.id, { waiting: null });
    const brief: RunBrief = rework.brief ?? work.brief ?? { title: `Run ${work.id}`, brief: { goal: `Carry on with the work of run ${work.id}; its thread holds the brief.`, doneCheck: "as that brief says" } };
    const request: DelegateRequest = {
      title: `Rework: ${brief.title}`.slice(0, 80), brief: brief.brief,
      ...(rework.workspaceId ? { workspace: { workspaceId: rework.workspaceId } } : {}),
      chain: { step: "rework", text: reworkText(chain, work, review, findings(chain.id).filter((finding) => finding.round === chain.round && finding.forLead !== "outside")) },
    };
    const roomThreadId = roomThreadRuns.threadOf(work);
    const payload: QueuedRunPayload = { title: request.title, request, depth: 0, origin: null, ...(roomThreadId ? { roomThreadId } : {}) };
    // The bot that did the work goes on in its own chat when it can; else any
    // bot of the role takes the rework.
    const ownChat = next?.ownFix === true && rework.workspaceId === work.workspaceId;
    const target: QueueTarget = work.roleId ? { kind: "role", id: work.roleId } : { kind: "bot", id: work.botId ?? "" };
    deps.queue.enqueue({ kind: "run", ref: rework.id, target, payload: { ...payload, ...(ownChat ? { ownChat: true as const } : {}) } });
    afterCommit(db, () => queued?.());
  }

  /** Nobody has the note: it was given to no run, or that one and each later
   * try of it ended with nothing done. */
  function noteFree(note: Finding): boolean {
    const tries = db.prepare("SELECT id FROM runs WHERE previous_run_id = ?");
    const seen = new Set<string>();
    for (const todo = note.givenRunId ? [note.givenRunId] : []; todo.length; ) {
      const id = todo.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const run = runs.get(id);
      if (run && !NOT_DONE.includes(run.status)) return false;
      todo.push(...(tries.all(id) as { id: string }[]).map((later) => later.id));
    }
    return true;
  }

  const findingById = (id: string): Finding | null => {
    const row = db.prepare("SELECT * FROM review_findings WHERE id = ?").get(id) as FindingRow | undefined;
    return row ? toFinding(row) : null;
  };

  /** The briefs a finding's `breaks` quote is checked against (A1): the
   * reviewed run's, or for a review group's chain every member slice's,
   * at every round (a group rework's own brief is a summary of them); and
   * each owner's standing rule the work was given with those briefs (F2c):
   * the reviewed run's and the chain's work run's, or every member slice's,
   * each as a whole field of its own. A rule recorded after the work's
   * brief was not asked of it, and does not verify. */
  function briefsOf(chain: ReviewChain, reviewedRunId: string): QuoteBrief[] {
    const { briefs, rules } = quotedFrom(chain, reviewedRunId);
    return [...briefs, ...rules];
  }
  function quotedFrom(chain: ReviewChain, reviewedRunId: string): { briefs: QuoteBrief[]; rules: QuoteBrief[] } {
    const asked = chain.groupId ? coveredBy(chain.id).filter((id) => stepOf(id) === null) : [reviewedRunId, chain.id];
    const held = chain.groupId ? asked.map((id) => runs.get(id)?.brief) : [runs.get(reviewedRunId)?.brief ?? runs.get(chain.id)?.brief];
    const rules = [...new Set(asked.flatMap((id) => deps.rulesShown?.(id) ?? []))];
    return { briefs: held.filter((brief): brief is RunBrief => brief != null).map((brief) => brief.brief), rules: rules.map(ruleQuoteBrief) };
  }

  /** The submission last sent back for a quote, kept with its run. */
  function refusedResult(reviewRunId: string): DelegatedResult | null {
    const row = db.prepare("SELECT refused_result_json FROM review_runs WHERE run_id = ?").get(reviewRunId) as { refused_result_json: string | null } | undefined;
    return row?.refused_result_json ? JSON.parse(row.refused_result_json) as DelegatedResult : null;
  }

  /** A review run ended with its verdict. */
  function verdictOf(chain: ReviewChain, step: ChainStepRow, review: Run, verdict: NonNullable<DelegatedResult["review"]>): void {
    const at = now();
    db.prepare("UPDATE review_runs SET verdict = ? WHERE run_id = ?").run(verdict.verdict, review.id);
    const insert = db.prepare(`INSERT INTO review_findings (id, chain_id, review_run_id, reviewed_run_id, round, severity, reviewer_severity, text, evidence, repeats, breaks, breaks_verified, for_lead, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // The breaks this review must answer (A1), its own earlier ones and
    // those its work's lineage carries, taken before its findings land.
    const due = dueAnswers(chain);
    const earlier = [...findings(chain.id), ...due.filter((found) => found.chainId !== chain.id), ...leftOpen(chain)];
    const briefs = briefsOf(chain, step.reviewedRunId);
    // Only a recheck can find something that was there at the check before it.
    // A repeat of what was left to the lead in this chain is still the lead's.
    // A note holds nothing up, so there is nothing in it for the lead to settle.
    const leadsOwn = (finding: SubmittedFinding, repeated: Finding | null, stored: "blocking" | "minor"): ForLead | null => {
      if (stored === "minor") return null;
      if (finding.forLead) return finding.forLead === "outside" && !step.recheck ? null : finding.forLead;
      return repeated?.chainId === chain.id ? repeated.forLead : null;
    };
    for (const finding of verdict.findings) {
      const earlierOne = finding.repeats ? earlier.find((found) => found.id === finding.repeats) ?? null : null;
      // A1: severity is not the reviewer's alone. A finding whose quote is
      // a line of the brief breaks it, and is blocking whatever its label;
      // a quote not found keeps the label and is shown as unverified. A
      // result stored before A1 has no breaks.
      const own = typeof finding.breaks === "string" && finding.breaks.trim() ? finding.breaks.trim() : null;
      const ownVerified = own !== null && quoteInBriefs(own, briefs);
      // A repeat says the earlier finding still holds: it keeps what was
      // stored for it, so relabelling it minor (or breaks none) never
      // clears a blocking finding or a verified break.
      const inherits = earlierOne !== null && !ownVerified && earlierOne.breaksVerified;
      const breaks = inherits ? earlierOne.breaks : own;
      const verified = ownVerified || inherits;
      const stored = verified || finding.severity === "blocking" || earlierOne?.severity === "blocking" ? "blocking" : "minor";
      insert.run(ulid(at), chain.id, review.id, step.reviewedRunId, chain.round, stored, finding.severity, finding.text, finding.evidence, earlierOne?.id ?? null,
        breaks, verified ? 1 : 0, leadsOwn(finding, earlierOne, stored), at, at);
    }
    // The fates of the last round's findings: a blocking one this review
    // repeats, at whatever label, still holds; one it does not is fixed, or
    // disputed when the rework disputed it with evidence.
    const now_ = findings(chain.id);
    const repeated = new Map(now_.filter((found) => found.round === chain.round && found.repeats).map((found) => [found.repeats!, found.id]));
    const fate = db.prepare("UPDATE review_findings SET fate = ?, fate_reason = ?, updated_at = ? WHERE id = ? AND fate = 'open'");
    const byId = new Map([...earlier, ...now_].map((found) => [found.id, found]));
    // A fate given to a repeat is the fate of what it repeats, all the way
    // back, so no original is left open behind a fixed repeat.
    // Its fate is the chain's own view: only this chain's rows change; an
    // answer about another chain's finding is an answer row alone.
    const settle = (found: Finding, to: "fixed" | "disputed", why: string) => {
      const seen = new Set<string>();
      for (let item: Finding | null | undefined = found; item && !seen.has(item.id) && item.chainId === chain.id; item = item.repeats ? byId.get(item.repeats) ?? findingById(item.repeats) : null) {
        seen.add(item.id);
        fate.run(to, why, at, item.id);
      }
    };
    // Every repeat is an answer about the reviewed run.
    for (const found of now_.filter((item) => item.round === chain.round && item.repeats)) {
      answer({ findingId: found.repeats!, kind: "repeat", runId: step.reviewedRunId, reviewRunId: review.id, repeatFindingId: found.id, by: `review run ${review.id}` });
    }
    const where = (found: Finding) => found.chainId === chain.id ? `review round ${chain.round}` : `the review of chain ${chain.id}, whose work follows it,`;
    // A verified break is answered, never fixed by silence: repeated, it
    // still holds; listed in breaks_fixed, it is fixed with that evidence;
    // left out, it stays open and holds this round like a blocking finding.
    const fixedBy = new Map((verdict.breaksFixed ?? []).map((answer) => [answer.findingId, answer.evidence]));
    const unanswered: Finding[] = [];
    for (const found of due) {
      const again = repeated.get(found.id);
      const evidence = fixedBy.get(found.id);
      if (again) {
        if (found.chainId === chain.id) fate.run("open", `still holds: ${where(found)} repeats it as ${again}`, at, found.id);
      } else if (evidence !== undefined) {
        answer({ findingId: found.id, kind: "fixed", runId: step.reviewedRunId, reviewRunId: review.id, evidence, by: `review run ${review.id}` });
        settle(found, "fixed", `${where(found)} answered it fixed: ${evidence.slice(0, 400)}`);
      } else {
        if (found.chainId === chain.id) db.prepare("UPDATE review_findings SET fate_reason = ?, updated_at = ? WHERE id = ? AND fate = 'open'").run(`not answered by review run ${review.id}: it stays open`, at, found.id);
        unanswered.push(found);
      }
    }
    // Every other blocking finding of the round before: repeated, it still
    // holds; not repeated, it is fixed, or disputed when the rework
    // disputed it with evidence.
    const dueIds = new Set(due.map((found) => found.id));
    for (const found of now_.filter((item) => item.round === chain.round - 1 && item.severity === "blocking" && item.fate === "open" && item.forLead === null && !dueIds.has(item.id))) {
      const again = repeated.get(found.id);
      if (again) fate.run("open", `still holds: review round ${chain.round} repeats it as ${again}`, at, found.id);
      else if (found.response === "disputed") {
        if (found.breaksVerified) answer({ findingId: found.id, kind: "disputed", runId: step.reviewedRunId, reviewRunId: review.id, evidence: found.responseEvidence, by: `review run ${review.id}` });
        settle(found, "disputed", `review round ${chain.round} accepted the rework's dispute`);
      } else settle(found, "fixed", `review round ${chain.round} did not repeat it`);
    }
    // The chain's end follows the stored findings, not the verdict word
    // (A1): it passes only with no blocking finding of this round open and
    // no known break left unanswered, so an approve that carries one
    // reworks like changes does.
    // What was left to the lead waits for it, whatever later rounds say.
    const waiting = openBlocking(findings(chain.id)).filter((found) => found.round < chain.round && found.forLead !== null && !dueIds.has(found.id));
    const blocking = [...findings(chain.id).filter((found) => found.round === chain.round && found.severity === "blocking" && found.fate === "open"), ...unanswered, ...waiting];
    // What the brief leaves open goes to the lead: a rework before that is
    // settled guesses again, and the next check may read the line the other way.
    const unclear = blocking.filter((found) => found.forLead === "unclear");
    const forWorker = blocking.filter((found) => found.forLead === null);
    // One more than were stored: this one.
    const failed = failedInARow(chain).count + 1;
    const mayRework = chain.round - 1 < chain.rounds && failed < spentAt(chain);
    const outcome: ReviewOutcome = blocking.length === 0 ? "passed" : forWorker.length && !unclear.length && mayRework ? "rework" : "blocked";
    db.prepare("UPDATE review_runs SET outcome = ? WHERE run_id = ?").run(outcome, review.id);
    if (outcome === "passed") {
      end(chain, "passed", verdict.verdict === "changes" ? `review run ${review.id} asked for changes with minor findings only: approved with notes` : `review run ${review.id} approved`);
      return;
    }
    // Rounds left: each round past the first was bought by one rework.
    if (outcome === "rework") {
      startRework(chain, review, forWorker);
      return;
    }
    end(chain, "blocked", unclear.length ? `${unclear.length} of ${blocking.length} blocking finding(s) say the brief can be read two ways: the lead settles it (review run ${review.id})`
      : !forWorker.length ? `${blocking.length} blocking finding(s) are beside what the recheck was for: the lead decides (review run ${review.id})`
        : chain.round - 1 < chain.rounds ? `${failed} checks in a row found this job not ready: the lead decides how it goes on (review run ${review.id})`
          : `${blocking.length} blocking finding(s) open after ${chain.rounds} rework round(s) (review run ${review.id})`);
  }

  /** Which of the work's open breaks only the owner may accept: all of them on
   * high-risk work, and any of a rule the owner set. The rest breaks a line of
   * the brief, which the lead wrote: it decides. So it does, at any risk, where
   * the check says only that its line can be read two ways. */
  function ownersToAccept(run: Run, breaking: readonly Finding[]): Finding[] {
    const high = run.risk.level === "high" || chainOfWork(run.id)?.risk === "high";
    return breaking.filter((finding) => {
      if (high && finding.forLead !== "unclear") return true;
      const chain = get(finding.chainId);
      if (!chain || finding.breaks === null) return true;
      const { briefs, rules } = quotedFrom(chain, finding.reviewedRunId);
      return (chain.risk === "high" && finding.forLead !== "unclear") || (quoteInBriefs(finding.breaks, rules) && !quoteInBriefs(finding.breaks, briefs));
    });
  }

  /** Why the run's review, or an open break of its brief, keeps it out of a
   * merge now, or null. */
  function reviewRefusal(run: Run): string | null {
    // L6, by lineage: an open break anywhere in the run's lineage (the
    // work it redoes, its group's slices) holds it, whatever its own
    // review state and whether or not it has a chain, until a review
    // answers the break or the owner accepts it.
    const lin = lineage(run.id);
    if (lin.truncated && !runAccepted(run.id)) return `run ${run.id}'s lineage is too long to check (over ${LINEAGE_MAX} runs); the owner must accept it, in Needs you`;
    const breaking = lineBreaks(lin);
    if (breaking.length) {
      const own = chainOfWork(run.id);
      const owners = ownersToAccept(run, breaking).length > 0;
      const next = own?.state === "pending"
        ? `its review is under way and must answer them; otherwise ${owners ? "only the owner can accept it, in Needs you" : "you decide, with accept_review and a reason"}`
        : owners ? "only the owner can accept it, in Needs you; or have a review answer them"
          : "you decide: redo it with previous_run, settling in decisions what the line means when it can be read two ways, or accept it with accept_review and a reason";
      return `run ${run.id}'s work, or the work it redoes or is reviewed with, has ${breaking.length} open finding(s) that break its brief (${breaking.slice(0, 3).map((finding) => `${finding.id}: "${finding.breaks!.slice(0, 120)}"`).join("; ")}): ${next}`;
    }
    if (run.reviewState === "none" || run.reviewState === "passed" || run.reviewState === "grouped") return null;
    const chain = chainOfWork(run.id);
    if (!chain || acceptedFor(chain, run.id) !== null) return null;
    // integrate merges a group's slices without waiting: their review is
    // the one of the integration they are merged into (C3); a break is
    // held above, by lineage.
    if (chain.groupId) return null;
    // Nobody could review it, and no policy asked for that to stop the
    // work: a missing second bot never refuses it. High
    // risk stays the owner's (D5), and so does work a review found wrong.
    // The lead reads it in place of a review that could not be had; tests it
    // has to judge hold it until then (heldForChecks).
    if (run.reviewState === "unreviewed" && (run.leadRead === "due" || run.leadRead === "approved") && run.markedWrong === null) return null;
    if (run.reviewState === "unreviewed" && chain.unreviewedFor && chain.risk !== "high" && !openBlocking(findings(chain.id)).length) return null;
    const reviews = steps(chain.id).filter((step) => step.step === "review");
    const last = reviews.at(-1);
    const reviewRun = last ? `review run ${last.runId}` : "no review run yet";
    const found = findings(chain.id);
    const ownerOnly = ownerOnlyWhy(mustRead(chain), []);
    if (run.reviewState === "pending") {
      return `run ${run.id}'s required review is pending (round ${chain.round}, ${reviewRun}${chain.waiting ? `; waiting: ${chain.waiting}` : ""}); integrate it once the review passes${ownerOnly ? `; ${ownerOnly} only the owner can accept it, in Needs you` : ", or accept it with accept_review and a reason"}`;
    }
    const open = openBlocking(found).length;
    const state = run.reviewState === "blocked" ? `blocked with ${open} blocking finding(s) open` : `unreviewed (${chain.endReason ?? "the review did not finish"})`;
    const how = ownerOnly ? `redo it with previous_run; ${ownerOnly} only the owner can accept it, in Needs you` : "redo it with previous_run, or accept it with accept_review and a reason";
    return `run ${run.id}'s required review is ${state} (${reviewRun}); ${how}`;
  }

  const mustRead = (chain: ReviewChain) => mustReadOf(chain, runs, findings(chain.id));
  /** The one rule for work that changed the checks it started with and was
   * not shown to pass them: it is held until a review of it by another bot
   * passed or the owner accepted it, whatever the policy, the run's place
   * in its tree or the reason no review was done. Null when it is not held. */
  function heldForChecks(run: Run): ChangedChecks | null {
    const changed = runs.changedChecks(run);
    if (changed === null || runs.reviewedByAnother(run)) return null;
    const accepted = db.prepare("SELECT 1 FROM review_answers WHERE finding_id IS NULL AND kind = 'accepted' AND by = ? AND run_id = ? AND head_sha IS ? LIMIT 1").get(OWNER_ACCEPTS, run.id, stampOfWork(run)?.headSha ?? null);
    return accepted === undefined ? changed : null;
  }
  /** The lead is the reader of this work, and made none of it. */
  const leadIsReader = (run: Run, asked: AssuranceStep): boolean =>
    leadReads(run, resultOf(run), asked, levelOf(run)) && madeByOthers(db, runs, run.id, run.requester!.botId);
  /** The lead's time to say whether work it has to judge is right, as a timer,
   * so a restart keeps it. It runs from when the lead is told (leadTold). Before
   * that it is looked at again every time it is over, and holds while another
   * run goes on whose end wakes the lead; with none, nobody may ever tell it,
   * and the owner is asked. */
  const leadTimer = (run: Pick<Run, "id">) => `${LEAD_TIMER}${run.id}`;
  const lastLeadTimer = (run: Run) => deps.timers.history("review_wait_deadline", leadTimer(run)).at(-1);
  const isTold = (timer: Timer | undefined) => (timer?.payload as { told?: boolean } | null | undefined)?.told === true;
  const waitsForLead = (run: Run) => runs.leadJudges(run) !== null && !runs.reviewedByAnother(run);
  const leadStillReads = (run: Run) => waitsForLead(run) && lastLeadTimer(run)?.state === "pending";
  const startLeadTimer = (run: Run, told: boolean) => {
    const last = lastLeadTimer(run);
    if (!waitsForLead(run) || last?.state === "fired" || (last?.state === "pending" && (isTold(last) || !told))) return;
    deps.timers.schedule("review_wait_deadline", leadTimer(run), now() + LEAD_READS_MS, { told });
  };
  /** The lead becomes the reader of this work. */
  const giveToLead = (runId: string): Run => {
    runs.setLeadRead(runId, "due");
    const run = runs.get(runId)!;
    startLeadTimer(run, false);
    return run;
  };
  const heldText = (run: Run, changed: ChangedChecks) => runs.leadJudges(run) !== null
    ? `run ${run.id} waits for your word, as its reader. ${changedTestsLine(run.id, runs.leadJudges(run)!)} If it is not right, redo it with previous_run`
    : `run ${run.id}'s work ${changed === "failed" ? "changed the checks it started with and does not pass them" : "changed, or may have changed, the checks it started with, and nothing shows that it passes them"}, and no review of it by another bot passed: only the owner can accept it, in Needs you; or redo it with previous_run`;

  /** The review turned out to be by a bot that took part in the work, or
   * nobody knows who made some of it. Its verdict is not taken and nothing of
   * it is stored as a review; the round looks for another reviewer, or says
   * why there is none (review-start.ts). */
  function notAReview(chain: ReviewChain, review: Run): void {
    touch(chain.id, { waiting: null });
    const payload: StartReviewPayload = { chainId: chain.id, reviewedRunId: chain.workRunId, round: chain.round };
    deliverAfterCommit(outbox.enqueue({ key: `start_review:after:${review.id}`, kind: "start_review", target: REVIEW_TARGET, payload }).id);
  }

  function reviewEnded(chain: ReviewChain, step: ChainStepRow, review: Run): void {
    const otherBot = noteReviewer(chain, review)?.otherBot === true;
    if (step.round !== chain.round) return;
    const result = resultOf(review);
    if (review.status === "succeeded" && result?.review) {
      if (!otherBot) return notAReview(chain, review);
      return verdictOf(chain, step, review, result.review);
    }
    const reason = runs.transitions(review.id).at(-1)?.reason ?? null;
    // A review whose last submission was sent back for a quote, and that
    // ended with none taken at all, is not lost: that submission is taken,
    // its quotes unverified (A1). A taken submission clears it
    // (submissionTaken), so one kept here means none was taken after it and
    // a reviewer's final answer is never overridden. Not when someone
    // stopped the run (the cancel cascade records who) or its parent was
    // cancelled; any other end, a handoff that closed included, takes it.
    const stopped = review.status === "cancelled" && (review.cancelRequestedBy !== null || reason === PARENT_CANCELLED);
    const kept = stopped ? null : refusedResult(review.id);
    if (kept?.review) return otherBot ? verdictOf(chain, step, review, kept.review) : notAReview(chain, review);
    if (review.status === "succeeded" || review.status === "completed_with_held") {
      return end(chain, "unreviewed", `review run ${review.id} gave no verdict (${result?.status ?? "no result"})`);
    }
    // A queued review no bot could take any more never ran: no attempt, and
    // the chain waits for a reviewer again (reviewLeavesLine).
    if (review.status === "cancelled" && reason === REVIEWER_UNUSABLE) {
      return nobodyToReview(chain, "no_reviewer", noReviewerWhy(), chain.diversity === "required" || isControl(chain));
    }
    if (review.status === "cancelled" || review.status === "interrupted") {
      const why = review.status === "interrupted" ? `review run ${review.id} was interrupted (${review.interruptReason ?? "restart"})` : `review run ${review.id} was cancelled`;
      return end(chain, "unreviewed", why, { quiet: reason === PARENT_CANCELLED });
    }
    // Failed: the review did not happen. It is tried again, a bounded
    // number of times; the minimum is never skipped silently (P6). Only
    // reviews that failed, and reviews that could not be set up, are attempts.
    const attempts = attemptsOf(chain);
    if (attempts >= MAX_REVIEW_ATTEMPTS) {
      return end(chain, "unreviewed", `${attempts} review run(s) of round ${chain.round} failed, the last ${review.id} (${review.failureClass ?? "failed"})`);
    }
    // The next attempt is due at the recheck; one that fails earlier (a
    // boot, a role change) is not counted (startFailed).
    touch(chain.id, { start_failures: chain.startFailures, start_failures_round: chain.round, retry_due_at: now() + REVIEW_RECHECK_MS });
    waitFor(chain, `review run ${review.id} failed (${review.failureClass ?? "failed"}); Hattera tries again`, true, "review_failed");
  }

  /** The round's failed attempts: its review runs that failed, and the
   * times its review could not be set up (startFailed). */
  function attemptsOf(chain: ReviewChain): number {
    return steps(chain.id).filter((found) => found.step === "review" && found.round === chain.round && runs.get(found.runId)?.status === "failed").length + chain.startFailures;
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

  /** Whether the run waits on the owner (Needs you's Accept), and the open
   * breaks it would accept: null when it does not wait. It waits while its
   * lineage has an open break only the owner may accept (ownersToAccept) that
   * no pending chain is still working on (one a chain under way will answer
   * itself), whether or not the run has a chain of its own; and when its review ended blocked or unreviewed at
   * high risk, not accepted, with no breaks to show. */
  function ownerState(run: Run): OwnerAcceptState {
    const lin = lineage(run.id);
    const held = lineBreaks(lin).filter((finding) => get(finding.chainId)?.state !== "pending");
    const chain = chainOfWork(run.id);
    const owners = ownersToAccept(run, held);
    const quotes = [...new Set(owners.map((finding) => finding.breaks!))].slice(0, NEEDS_YOU_QUOTES).map((quote) => quote.slice(0, QUOTE_SHOWN_CHARS));
    const awaits = owners.length && chain?.state === "pending" ? (chain.groupId ? "new_head" as const : "review" as const) : null;
    // Too long to check: fail closed, the owner decides.
    const tooLong = lin.truncated && !runAccepted(run.id);
    const unreviewedFor = chain?.unreviewedFor ?? null;
    const changed = heldForChecks(run);
    const unknown = run.reviewState === "passed" && !runs.reviewedByAnother(run) ? { reviewerUnknown: true as const } : {};
    if (owners.length || tooLong) return { due: true, breaks: quotes, awaits, tooLong, unreviewedFor, changedChecks: changed, ...unknown };
    const highOver = chain !== null && mustRead(chain) === "high" && acceptedFor(chain, run.id) === null && (run.reviewState === "blocked" || run.reviewState === "unreviewed");
    // Work held for its checks could be merged but for that, and no review
    // of it is still to come. Merged work, or work whose copy is gone, waits
    // for nobody.
    const status = resultOf(run)?.status;
    const heldNow = changed !== null && chain?.state !== "pending" && !leadStillReads(run) && (status === "done" || status === "done_unverified")
      && runs.mergeOf(run.id) === null && db.prepare("SELECT 1 FROM workspaces WHERE id = ? AND state IN ('removed', 'archived')").get(run.workspaceId) === undefined;
    return { due: highOver || heldNow, breaks: [], awaits: null, tooLong: false, unreviewedFor, changedChecks: changed, ...unknown };
  }

  function goingStatus(run: Run): Run["status"] {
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
  }

  return {
    startFor(run, options = {}) {
      return inTransaction(db, () => {
        if (run.kind !== "delegation" || run.parentRunId !== null || run.status !== "succeeded" || stepOf(run.id)) return null;
        const existing = get(run.id);
        if (existing) return { kind: "started" as const, chain: existing, line: pendingLine(existing) };
        const root = run.rootRunId === run.id ? run : runs.get(run.rootRunId);
        // An open break in its lineage makes the review due whatever the
        // policy says (A1): a review must answer it, and integrate holds the
        // run until one does or the owner accepts it.
        const breaks = breaksOfRun(run.id).length;
        const asked = reviewDue({ policy: root?.assurance ?? null, risk: run.risk.level, result: resultOf(run) });
        const easy = asked !== null && !breaks && leadIsReader(run, asked.step) ? sampleOf(run) : null;
        if (easy && !easy.sampled) {
          const given = giveToLead(run.id);
          return { kind: "lead_reads" as const, line: leadReadsLine(run.id, run.brief?.brief.matters, runs.leadJudges(given)) };
        }
        const due = (asked && easy ? { ...asked, sampled: true as const, why: `easy work that the lead could read itself: sampled for review, as ${rateText(easy.rate)} such results are` } : asked) ?? breaksDue(run, root?.assurance ?? null, breaks) ?? sampleDue(run, root?.assurance ?? null);
        if (!due) return null;
        const sampled = "sampled" in due;
        // A grouped slice's review waits for its group's request_review;
        // one at high risk, or that changed its own checks, is reviewed at its own
        // end anyway (C3), and so
        // is a sampled one: a group of low-risk slices gets no review of
        // its own, and the sample must not vanish with it.
        const grouped = run.reviewGroupId ? group(run.reviewGroupId) : null;
        if (grouped && run.risk.level !== "high" && runs.changedChecks(run) === null && !sampled && !breaks) {
          runs.deferReview(run.id);
          return { kind: "deferred" as const, group: grouped, line: deferredLine(grouped.label) };
        }
        const at = now();
        db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, wake_each, created_at, updated_at, sampled)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?)`).run(run.id, run.rootRunId, run.risk.level, due.step.rounds, due.step.diversity, due.lasting ? 1 : 0,
          run.id, options.wakeEach ? 1 : 0, at, at, sampled ? 1 : 0);
        runs.setReviewState([run.id], "pending");
        const chain = get(run.id)!;
        enqueueStart(chain, run.id, 1);
        return { kind: "started" as const, chain, line: pendingLine(chain, due.why) };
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
    anchorOf,
    ensureGroup(requester, label) {
      return inTransaction(db, () => {
        const found = groupByLabel(requester, label);
        if (found) return found;
        const id = ulid(now());
        db.prepare("INSERT INTO review_groups (id, label, requester_bot_id, requester_thread_id, created_at) VALUES (?, ?, ?, ?, ?)").run(id, label, requester.botId, requester.threadId, now());
        return group(id)!;
      });
    },
    group,
    groupByLabel,
    groupMembers,
    covered: coveredBy,
    groupChainAt,
    startGroup(input) {
      return inTransaction(db, () => {
        const existing = groupChainAt(input.group.id, input.workspaceId, input.headSha);
        if (existing) return { chain: existing, created: false };
        const at = now();
        const id = ulid(at);
        db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, wake_each, created_at, updated_at, group_id, workspace_id, head_sha, anchor_run_id)
          VALUES (?, ?, ?, ?, ?, 1, 'pending', 1, ?, 0, ?, ?, ?, ?, ?, ?)`).run(id, input.anchor.rootRunId, input.risk, input.rounds, input.diversity, input.anchor.id, at, at,
          input.group.id, input.workspaceId, input.headSha, input.anchor.id);
        const cover = db.prepare("INSERT INTO review_group_runs (chain_id, run_id) VALUES (?, ?)");
        for (const runId of new Set(input.covered)) cover.run(id, runId);
        runs.setReviewState([...new Set(input.covered)], "pending");
        const chain = get(id)!;
        enqueueStart(chain, input.anchor.id, 1);
        return { chain, created: true };
      });
    },
    groupAwaits,
    stepOf,
    steps,
    findings,
    pending() {
      return (db.prepare("SELECT * FROM review_chains WHERE state = 'pending' ORDER BY created_at, id").all() as unknown as ChainRow[]).map(toChain);
    },
    waitingFor(reason) {
      return (db.prepare("SELECT * FROM review_chains WHERE state = 'pending' AND waiting_reason = ? ORDER BY created_at, id").all(reason) as unknown as ChainRow[]).map(toChain);
    },
    setWaiting(chainId, why, recheck, reason) {
      inTransaction(db, () => {
        const chain = get(chainId);
        if (!chain || chain.state !== "pending") return;
        waitFor(chain, why, recheck, reason);
      });
    },
    startFailed(chainId, why) {
      return inTransaction(db, () => {
        const chain = get(chainId);
        if (!chain || chain.state !== "pending") return false;
        const at = now();
        // Only an attempt that was due counts: the round's first, or one at
        // or after the recheck time. Any other trigger may try, not count.
        if (chain.retryDueAt !== null && at < chain.retryDueAt) {
          touch(chainId, { waiting: `${why}; not counted as an attempt: the next one is due at ${new Date(chain.retryDueAt).toISOString()}`.slice(0, 500), waiting_reason: "checkout" });
          deps.timers.schedule("review_recheck", chainId, chain.retryDueAt);
          return true;
        }
        touch(chainId, { start_failures: chain.startFailures + 1, start_failures_round: chain.round, retry_due_at: at + REVIEW_RECHECK_MS });
        const now_ = get(chainId)!;
        const attempts = attemptsOf(now_);
        if (attempts >= MAX_REVIEW_ATTEMPTS) {
          end(now_, "unreviewed", `${attempts} attempt(s) to review round ${now_.round} failed, the last: ${why}`);
        } else {
          touch(chainId, { waiting: `${why}; Hattera tries again (attempt ${attempts} of ${MAX_REVIEW_ATTEMPTS})`.slice(0, 500), waiting_reason: "checkout" });
          deps.timers.schedule("review_recheck", chainId, now_.retryDueAt!);
        }
        return true;
      });
    },
    endUnreviewed(chainId, why) {
      return inTransaction(db, () => {
        const chain = get(chainId);
        if (!chain || chain.state !== "pending") return false;
        end(chain, "unreviewed", why);
        return true;
      });
    },
    nobodyToReview(chainId, reason, why, wait) {
      inTransaction(db, () => {
        const chain = get(chainId);
        if (chain?.state === "pending") nobodyToReview(chain, reason, why, wait);
      });
    },
    makers(chainId, facts) {
      const chain = get(chainId);
      return chain ? makers(chain, facts) : [];
    },
    makersOfRun: (runId, facts) => makersOf(db, runs, runId, facts),
    names: { lastRanAs: (name) => lastRanAs(db, name), reports: (name) => reportsModel(db, name) },
    failedModels(chainId) {
      const chain = get(chainId);
      return steps(chainId).filter((step) => step.step === "review" && step.round === chain?.round).flatMap((step) => {
        const run = runs.get(step.runId);
        return run?.status === "failed" ? [{ instanceId: run.requested.instanceId, model: run.requested.model }] : [];
      });
    },
    triedModels(chainId) {
      return steps(chainId).filter((step) => step.independence === "same" || step.independence === "unconfirmed").flatMap((step) => {
        const run = runs.get(step.runId);
        return run ? [{ instanceId: run.requested.instanceId, model: run.requested.model }] : [];
      });
    },
    ownerWaitExpired(chainId) {
      return inTransaction(db, () => {
        const chain = get(chainId);
        if (!chain || chain.state !== "pending" || !isControl(chain) || !chain.waitingReason || !OWNER_WAITS.has(chain.waitingReason) || chain.ownerWaitSince === null) return false;
        const due = chain.ownerWaitSince + SAMPLE_OWNER_WAIT_MS;
        if (now() < due) {
          deps.timers.schedule("review_wait_deadline", chainId, due);
          return false;
        }
        const hours = Math.round(SAMPLE_OWNER_WAIT_MS / 3_600_000);
        const why = chain.waitingReason === "no_reviewer" ? "no reviewer for a sampled review" : chain.waiting ?? chain.waitingReason;
        end(chain, "unreviewed", `${why}; the sample was skipped after waiting ${hours} hours for the owner`, { skippedFor: chain.waitingReason });
        return true;
      });
    },
    reviewLeavesLine(runId) {
      return inTransaction(db, () => {
        const run = runs.get(runId);
        const step = stepOf(runId);
        const chain = step ? get(step.chainId) : null;
        if (run?.status !== "queued" || step?.step !== "review" || chain?.state !== "pending" || step.round !== chain.round) return false;
        // The run store's ended hook (runEnded, reviewEnded) moves the chain
        // back to waiting in this same transaction.
        runs.transition(runId, "cancelled", { reason: REVIEWER_UNUSABLE });
        return true;
      });
    },
    heldRuns: workRuns,
    recordReview({ chainId, round, runId, reviewedRunId, diversity, recheck = false }) {
      inTransaction(db, () => {
        db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, diversity_json, recheck, created_at) VALUES (?, ?, 'review', ?, ?, ?, ?, ?)")
          .run(runId, chainId, round, reviewedRunId, JSON.stringify(diversity), recheck ? 1 : 0, now());
        touch(chainId, { waiting: null });
        deps.timers.cancel("review_recheck", chainId);
        afterCommit(db, () => queued?.());
      });
    },
    unsettled(runId) {
      const chain = chainOfWork(runId);
      return chain?.state === "blocked" ? openBlocking(findings(chain.id)).filter((finding) => finding.forLead === "unclear") : [];
    },
    failedChecks(runId) {
      const own = chainOfWork(runId);
      const { count } = failedInARow(own);
      return { count, spent: own !== null && count >= spentAt(own) };
    },
    checkBefore(chainId) {
      const [last] = failedInARow(get(chainId)).chains;
      const step = last ? steps(last.id).filter((found) => found.step === "review" && found.outcome !== null).at(-1) : undefined;
      return last && step ? { step, risk: last.risk } : null;
    },
    leadStillReads,
    leadTold({ botId, threadId }) {
      const rows = db.prepare("SELECT id FROM runs WHERE requester_bot_id = ? AND requester_thread_id = ? AND lead_read = 'due' AND merged_at IS NULL").all(botId, threadId) as { id: string }[];
      for (const { id } of rows) startLeadTimer(runs.get(id)!, true);
    },
    leadTimeOver(timer) {
      if (!timer.ref.startsWith(LEAD_TIMER)) return false;
      const run = runs.get(timer.ref.slice(LEAD_TIMER.length));
      const others = run?.requester?.threadId && !isTold(timer) ? runs.liveAskedFrom({ botId: run.requester.botId, threadId: run.requester.threadId }) : [];
      const wakesLead = others.some((other) => other.rootRunId !== run!.rootRunId && ["queued", "running"].includes(goingStatus(other)));
      if (wakesLead) deps.timers.schedule("review_wait_deadline", timer.ref, now() + LEAD_READS_MS, { told: false });
      else deps.changed?.();
      return true;
    },
    leadApproves(run) {
      const judged = runs.leadJudges(run);
      if (judged === null) return false;
      inTransaction(db, () => {
        answer({ findingId: null, kind: "accepted", runId: run.id, evidence: judgedTests(run, judged), by: `lead ${run.requester!.botId}`, headSha: stampOfWork(run)?.headSha ?? null });
        runs.setLeadRead(run.id, "approved");
        deps.timers.cancel("review_wait_deadline", leadTimer(run));
      });
      return true;
    },
    integrateRefusal(run) {
      const changed = heldForChecks(run);
      // A merge may be what shows it: the lead hears it here.
      if (changed !== null) startLeadTimer(run, true);
      return reviewRefusal(run) ?? (changed === null ? null : heldText(run, changed));
    },
    acceptReview(runId, reason, by) {
      return inTransaction(db, () => {
        const run = runs.get(runId);
        if (!run) return { ok: false as const, error: `run ${runId} has no review to accept` };
        const lin = lineage(run.id);
        if (lin.truncated) return { ok: false as const, error: `run ${runId}'s lineage is too long to check (over ${LINEAGE_MAX} runs): only the owner can accept it, with Accept in Needs you` };
        const changed = heldForChecks(run);
        if (changed !== null) return { ok: false as const, error: heldText(run, changed) };
        const chain = chainOfWork(run.id);
        const breaking = lineBreaks(lin);
        if (!chain && !breaking.length) return { ok: false as const, error: `run ${runId} has no review to accept` };
        if (chain && mustRead(chain) === "high") {
          return { ok: false as const, error: `run ${runId} is high risk: only the owner can accept its review, not the lead; the owner can accept it in Needs you` };
        }
        const owners = ownersToAccept(run, breaking);
        if (owners.length) {
          return { ok: false as const, error: `run ${runId}'s work, or the work it redoes or is reviewed with, has ${owners.length} open finding(s) that break ${run.risk.level === "high" ? "its brief" : "a rule of the owner's"} (${owners.map((finding) => `${finding.id}: "${finding.breaks!.slice(0, 120)}"`).join("; ")}): only the owner can accept that, with Accept in Needs you; or redo it with previous_run` };
        }
        const text = reason.trim();
        if (!text) return { ok: false as const, error: "accept_review needs a reason" };
        for (const finding of breaking) answer({ findingId: finding.id, kind: "accepted", runId: run.id, evidence: text, by });
        if (chain) accept(chain, run.id, text, by, by);
        return { ok: true as const };
      });
    },
    ownerAccept(runId, reason) {
      return inTransaction(db, () => {
        const run = runs.get(runId);
        if (!run) return { ok: false as const, status: 404, error: `There is no run ${runId}.` };
        const chain = chainOfWork(run.id);
        // The open breaks of its lineage are the owner's to accept, with a
        // chain of its own or not (L6); the answer is about this run only.
        const lin = lineage(run.id);
        const breaking = lineBreaks(lin);
        const tooLong = lin.truncated && !runAccepted(run.id);
        const changed = heldForChecks(run);
        if (!breaking.length && !tooLong && changed === null) {
          if (!chain || run.reviewState === "none") return { ok: false as const, status: 409, error: `Run ${runId} has no review to accept.` };
          if (run.reviewState === "passed") return { ok: false as const, status: 409, error: `Run ${runId}'s review passed; there is nothing to accept.` };
        }
        const text = reason.trim();
        if (!text) return { ok: false as const, status: 400, error: "Say why you accept it: a reason is required." };
        for (const finding of breaking) answer({ findingId: finding.id, kind: "accepted", runId: run.id, evidence: text, by: OWNER_ACCEPTS });
        // Kept for the run and its commit too: a merge may still show that it
        // changed its checks, and the chain's own can be given again.
        answer({ findingId: null, kind: "accepted", runId: run.id, evidence: text, by: OWNER_ACCEPTS, headSha: stampOfWork(run)?.headSha ?? null });
        if (chain && run.reviewState !== "none" && run.reviewState !== "passed") {
          accept(chain, run.id, text, OWNER_ACCEPTS, "the owner");
          // The owner answered what the chain waited for them to decide: it
          // stops asking, and the lead hears the work may go on.
          const reason = chain.waitingReason;
          if (chain.state === "pending" && ownerWait(reason)) end(get(chain.id)!, "unreviewed", `the owner accepted the work without a review: ${text}`, { unreviewedFor: reason });
        }
        return { ok: true as const, chainId: chain?.id ?? breaking[0]?.chainId ?? run.id };
      });
    },
    acceptedWork(runId) {
      const chain = chainOfWork(runId);
      return chain ? acceptedFor(chain, runId) : null;
    },
    ownerAcceptState: ownerState,
    ownerAcceptDue: (run) => ownerState(run).due,
    ownerAcceptBreaks: (run) => ownerState(run).breaks,
    ownerAcceptAwaits: (run) => ownerState(run).awaits,
    answersFor(findingIds) {
      return (findingIds.length ? db.prepare(`SELECT * FROM review_answers WHERE finding_id IN (${marks(findingIds)}) ORDER BY rowid`).all(...findingIds) as unknown as AnswerRow[] : []).map(toAnswer);
    },
    carried(chainId) {
      const chain = get(chainId);
      return chain ? dueAnswers(chain).filter((finding) => finding.chainId !== chain.id) : [];
    },
    leftOpen(chainId) {
      const chain = get(chainId);
      return chain ? leftOpen(chain) : [];
    },
    freeNotes(projectId, componentId) {
      const ended = db.prepare(`SELECT c.id FROM review_chains c JOIN runs r ON r.id = c.work_run_id JOIN workspaces w ON w.id = r.workspace_id
        WHERE c.state != 'pending' AND w.project_id = ? AND w.component_id = ?
          AND EXISTS (SELECT 1 FROM review_findings f LEFT JOIN runs given ON given.id = f.given_run_id
            WHERE f.chain_id = c.id AND f.severity = 'minor' AND f.breaks IS NULL AND f.fate = 'open' AND (f.given_run_id IS NULL OR given.id IS NULL OR given.status IN (${NOT_DONE_SQL})))
        ORDER BY c.rowid DESC LIMIT ${NOTED_CHAINS}`).all(projectId, componentId) as { id: string }[];
      return ended.flatMap(({ id }) => openNotes(findings(id)).filter(noteFree));
    },
    giveNotes(runId, ids) {
      inTransaction(db, () => {
        for (const id of ids) {
          const note = findingById(id);
          if (note && noteFree(note)) db.prepare("UPDATE review_findings SET given_run_id = ?, updated_at = ? WHERE id = ?").run(runId, now(), id);
        }
      });
    },
    notesGiven: (runIds) => (runIds.length ? db.prepare(`SELECT * FROM review_findings WHERE given_run_id IN (${marks(runIds)}) ORDER BY rowid DESC`).all(...runIds) as unknown as FindingRow[] : []).map(toFinding),
    quoteRefusal(reviewRunId, result) {
      const submitted = result.review?.findings ?? [];
      return inTransaction(db, () => {
        const step = stepOf(reviewRunId);
        const chain = step?.step === "review" ? get(step.chainId) : null;
        if (!step || !chain) return null;
        const refusals = Number((db.prepare("SELECT quote_refusals FROM review_runs WHERE run_id = ?").get(reviewRunId) as { quote_refusals: number } | undefined)?.quote_refusals ?? 0);
        if (refusals >= QUOTE_REFUSALS_MAX) return null;
        const briefs = briefsOf(chain, step.reviewedRunId);
        const missing = new Map<string, QuoteMiss>();
        for (const quote of submitted.map((finding) => finding.breaks)) {
          if (typeof quote !== "string" || missing.has(quote)) continue;
          const checked = checkQuote(quote, briefs);
          if (!checked.ok) missing.set(quote, checked.miss);
        }
        // Every known break needs an answer: repeated, or fixed with
        // evidence; never left out (A1).
        const due = dueAnswers(chain);
        const repeatedIds = new Set(submitted.map((finding) => finding.repeats).filter(Boolean));
        const fixedIds = new Set((result.review?.breaksFixed ?? []).map((answer) => answer.findingId));
        const unanswered = due.filter((finding) => !repeatedIds.has(finding.id) && !fixedIds.has(finding.id));
        const unknown = [...fixedIds].filter((id) => !due.some((finding) => finding.id === id));
        if (!missing.size && !unanswered.length && !unknown.length) return null;
        db.prepare("UPDATE review_runs SET quote_refusals = quote_refusals + 1, refused_result_json = ? WHERE run_id = ?").run(JSON.stringify(result), reviewRunId);
        const left = QUOTE_REFUSALS_MAX - refusals - 1;
        const problems = [
          ...(missing.size ? [`${missing.size} breaks quote(s) did not verify: ${[...missing].map(([quote, miss]) => `"${quote.slice(0, QUOTE_SHOWN_CHARS)}" (${QUOTE_MISS_TEXT[miss]})`).join("; ")}. ${QUOTE_RULE} Quote the line again so it verifies (quoting its whole sentence always does), or set breaks to none.`] : []),
          ...(unanswered.length ? [`${unanswered.length} known break(s) of the brief have no answer: ${unanswered.map((finding) => `${finding.id} ("${(finding.breaks ?? "").slice(0, 120)}")`).join("; ")}. Repeat each that still holds as a finding with repeats set to its id, or list it in breaks_fixed with the evidence that the work no longer breaks that line; a break left out stays open.`] : []),
          ...(unknown.length ? [`breaks_fixed names ${unknown.join(", ")}, which are not open breaks you were asked about.`] : []),
        ];
        return `not taken: ${problems.join(" ")} Call submit_result again. ${left > 0 ? `After ${left} more refusal(s) the submission is taken as it is.` : "The next submission is taken as it is."} A submission taken as it is keeps such quotes unverified and such breaks open.`;
      });
    },
    submissionTaken(reviewRunId) {
      db.prepare("UPDATE review_runs SET refused_result_json = NULL WHERE run_id = ? AND refused_result_json IS NOT NULL").run(reviewRunId);
    },
    goingStatus,
    onQueued(listener) {
      queued = listener;
    },
    onRework(router) {
      routeRework = router;
    },
  };
}

function deferredLine(label: string): string {
  return `review: deferred to review group "${label}". Hattera reviews the group's integration when you call request_review; integrate merges this slice without waiting.`;
}

const BRIEF_FIELD = 8_000;
const bounded = (text: string) => (text.length > BRIEF_FIELD ? `${text.slice(0, BRIEF_FIELD - 1)}…` : text);

/** A group chain's rework brief: the group's slices, each with its title,
 * goal and done check, bounded like a delegate brief, and all that was settled
 * for them. */
export function groupBrief(label: string, members: readonly Pick<Run, "id" | "brief">[]): RunBrief {
  const decisions = members.reduce<Decision[]>((settled, member) => carriedOver(settled, member.brief?.brief.decisions), []);
  const matters = [...new Set(members.flatMap((member) => member.brief?.brief.matters ?? []))];
  return {
    title: `Review group ${label}`.slice(0, 80),
    brief: {
      goal: bounded(`The integrated work of review group "${label}", ${members.length} slice(s): ${members.map((member) => `run ${member.id}: ${member.brief?.title ?? "untitled"}: ${member.brief?.brief.goal ?? "(brief not kept)"}`).join(" | ")}`),
      doneCheck: bounded(members.map((member) => member.brief?.brief.doneCheck).filter(Boolean).join(" | ") || "the group's slices do what their briefs asked, together"),
      ...(decisions.length ? { decisions } : {}),
      ...(matters.length ? { matters } : {}),
    },
  };
}

function pendingLine(chain: ReviewChain, why?: string): string {
  return `review: pending. Hattera reviews this result${why ? ` (${why})` : ""} with up to ${chain.rounds} rework round(s), and wakes you once when the review ends; integrate waits for it.`;
}

// ── The reviewer's pick (D4) ────────────────────────────────────────────

export type ReviewPick =
  | { ok: true; decision: RouteDecisionDraft; diversity: DiversityOutcome }
  /** `passing`: what stands in the way may end on its own. `exists`: the
   * pool has another model for the role, only not to be had now. */
  | { ok: false; error: string; reason: Exclude<NobodyToReview, "no_reviewer">; passing: boolean; exists: boolean };

/** Whether no model can serve the role until the owner changes something: none
 * was left out for a cause that ends on its own. */
export function poolNeedsOwner(excluded: readonly Exclusion[], engines: RouterWorld["engines"] = []): boolean {
  return !excluded.some((found) => comesBack(found, engines));
}

/** The reviewer's model (D4): one good enough for the work it checks, another
 * than the one that did it when there is one. The router orders them
 * (reviewOrder) and the pick is recorded as a system decision; the bot is
 * always another (review-start.ts). With no pick, `required` changes nothing
 * here, only what the chain does then (nobodyToReview). */
export function reviewPick(world: RouterWorld, role: RolePolicy, input: {
  risk: Risk;
  /** The level the reviewed work was at. */
  level: Level;
  diversity: AssuranceDiversity;
  /** Who made the work (ReviewChains.makers). */
  makers: readonly Maker[];
  /** What earlier runs showed of the names (ReviewChains.names). */
  names?: NamesSeen;
  /** Names whose review of this round failed: taken only when no other is left. */
  failed?: readonly ModelName[];
  /** Names that reviewed this work and were not found to be another model. */
  tried?: readonly ModelName[];
  related?: RelatedRun;
  approvalMode?: RouteConstraints["approvalMode"];
}): ReviewPick {
  const { makers } = input;
  const standing = standingOf(world.pool.entries, makers, input.names ?? NOTHING_SEEN, input.tried);
  const related: RelatedRun = { ...(input.related ?? { roleId: "", instanceId: "", model: "", vendor: null }), made: madeBy(world.pool.entries, makers, standing) };
  const makerNames = makerNamesOf(makers);
  const decided = decide(world, {
    role, profile: input.risk === "high" ? { highRisk: true } : {}, requestedBy: { kind: "system", component: "review-chain" },
    constraints: { related: [related], ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}), review: { level: input.level, makers: makerNames, ...(input.failed?.length ? { failed: input.failed } : {}) } },
    // The chain's lead reads why no model could review.
    brandFree: leadLabel,
  });
  if (decided.ok) {
    const { chosen } = decided.decision;
    const model = world.pool.entries.find((entry) => entry.instanceId === chosen.instanceId && entry.model === chosen.model && entry.variant === chosen.variant)?.identity;
    const own = related.made!.models.find((found) => found.instanceId === chosen.instanceId && found.model === chosen.model);
    const otherMaker = !own && model?.known === true && !makerNames.includes(model.maker);
    const note = own ? `on another bot, by ${own.unsure ? "a model not known to be another than the one" : "the model"} that did the work; no other of its level can` : otherMaker ? "a model of another maker" : "another model; no other maker's can";
    return { ok: true, decision: decided.decision, diversity: { policy: input.diversity, step: own ? 4 : otherMaker ? 1 : 2, met: !own, note } };
  }
  const { excluded } = decided;
  return { ok: false, error: decided.error, reason: excluded.some((found) => found.code === "diversity") ? "no_independent_model" : "no_model", passing: !poolNeedsOwner(excluded, world.engines),
    exists: excluded.some((found) => found.code === "needs-auth" || comesBack(found, world.engines)) };
}

/** The role a review goes to: verifier, the one role that reviews
 * (reviewer lookup plan 4.1), whatever its bots; null when there is none
 * or it does not read (roles.ts refuses that edit). Which of its bots may
 * take a review is usableRoleBots' answer, per requester. */
export function reviewRoleOf(roles: readonly RolePolicy[]): RolePolicy | null {
  return roles.find((role) => role.roleId === REVIEW_ROLE && role.writerClass === "reader") ?? null;
}

/** The words of a `no_reviewer` wait. */
export function noReviewerWhy(): string {
  return `no reviewer: no bot of the ${REVIEW_ROLE} role can review this work for its lead (a bot never reviews work it did)`;
}

/** What the owner is told, once, when delegated work goes on unreviewed. */
const REVIEWS_MISSING: Record<NobodyToReview, string> = {
  no_reviewer: `Delegated work is going on without a review: no bot but the one that did the work can review it. To have such work reviewed, give the ${REVIEW_ROLE} role another bot in Settings, Model routing, Roles.`,
  no_model: `Delegated work is going on without a review: no model good enough for it can serve the ${REVIEW_ROLE} role now. Settings, AI, Model routing says why each one is left out.`,
  makers_unknown: `Delegated work is going on without a review: nobody Hattera has a record of made some of its commits, so no reviewer can be known to be another bot than the one that made them. Adding a bot or a model does not help: read that work yourself. Commits you make while you hold the work copy (Take over) are known to be yours.`,
  no_independent_model: `Delegated work is going on without a review: the ${REVIEW_ROLE} role has a rule that asks for another provider, account or model than the work's, and none can. To have such work reviewed, sign in to one in Settings, AI, Model providers, or lift the rule in Settings, Model routing, Roles.`,
};

/** What the lead reads when its chain enters a wait only the owner can
 * end (ReviewWaitingNotice). */
export function waitingNoticeText(chain: Pick<ReviewChain, "id" | "workRunId" | "groupId">, reason: WaitingReason, group: string | null): string {
  const what = group !== null ? `The review of group "${group}" (review chain ${chain.id})` : `Run ${chain.workRunId}'s review (review chain ${chain.id})`;
  switch (reason) {
    case "no_model":
      return `${what} is waiting: no model in the pool can serve the ${REVIEW_ROLE} role now. The owner was asked in Needs you; Hattera tries again on its own, and integrate waits until then.`;
    case "no_reviewer":
      return `${what} is waiting: no bot can review it (the ${REVIEW_ROLE} role has no bot Hattera may use for you that did not do the work). The owner was asked in Needs you; the review starts on its own once a bot is bound, and integrate waits until then or until the owner accepts the work without a review.`;
    case "no_independent_model":
      return `${what} is waiting: a rule of the ${REVIEW_ROLE} role asks for another provider, account or model than the work's, and none can. The owner was asked in Needs you; the review starts on its own once there is one, and integrate waits until then or until the owner accepts the work without a review.`;
    case "makers_unknown":
      return `${what} is waiting: nobody Hattera has a record of made some of the commits under review, so no reviewer can be known to be another bot, and adding one does not help. The owner was asked in Needs you to read the work and accept it; integrate waits until then.`;
    default:
      return `${what} is waiting (${reason}); the owner was asked in Needs you.`;
  }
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
    ...matterLines(b.matters),
    ...decisionLines(b.decisions),
  ];
}

function resultLines(run: Run, reviewedByAnother = false): string[] {
  const result = resultOf(run);
  if (!result) return [`Result of run ${run.id}: none was submitted.`];
  return [
    `Result of run ${run.id}: ${result.status}`,
    `Summary: ${result.summary}${result.truncated ? " [cut]" : ""}`,
    ...(result.artifacts.length ? [`Artifacts: ${result.artifacts.join(", ")}`] : []),
    ...(result.openQuestions.length ? [`Open questions: ${result.openQuestions.join(" | ")}`] : []),
    stampLine(result.workspace, run.workspaceId),
    // A result from before states were kept has none.
    ...(result.checkState ? [checkStateLine(withReview(result.checkState, reviewedByAnother)!)] : []),
  ];
}

/** Blocking findings still open on the work as it stands: one a later
 * round repeated is carried by that later finding. */
export const openBlocking = (found: readonly Finding[]): Finding[] =>
  found.filter((finding) => finding.severity === "blocking" && finding.fate === "open" && !found.some((later) => later.repeats === finding.id));

/** The notes: minor findings nobody answered, which hold nothing up. One the
 * reviewer says breaks the brief is no note, also when its quote was not found
 * there: the lead weighs it. What becomes of a note is notes.ts's. */
export const openNotes = (found: readonly Finding[]): Finding[] =>
  found.filter((finding) => finding.severity === "minor" && finding.breaks === null && finding.fate === "open" && finding.response === null && !found.some((later) => later.repeats === finding.id));

/** Open findings whose `breaks` quote was found in the brief or in a rule the
 * work was given (A1). */
export const briefBreaking = (found: readonly Finding[]): Finding[] =>
  found.filter((finding) => finding.breaksVerified && finding.fate === "open" && !found.some((later) => later.repeats === finding.id));

/** Submissions of one review run sent back for a quote not in the brief,
 * before the next is taken with the quote unverified. */
export const QUOTE_REFUSALS_MAX = 2;
/** Checks in a row that find one job not ready before the lead has to decide
 * how it goes on: a policy may ask for more reworks, never for fewer checks. */
export const JOB_CHECKS = 3;
/** The most runs a lineage walks (A1): a bound, never a rule. */
export const LINEAGE_MAX = 500;
/** An answer's evidence is kept to this many characters. */
const MAX_ANSWER_EVIDENCE = 2_000;
/** Brief quotes an owner's Accept item shows, and their length. */
export const NEEDS_YOU_QUOTES = 5;
const QUOTE_SHOWN_CHARS = 300;

/** What the chain's work as it stands changed of its own checks: its last
 * rework's, or its executor's. A group's slices were each held at their own
 * merge. */
const workChecks = (chain: ReviewChain, runs: Pick<RunStore, "get" | "changedChecks" | "leadJudges">): ChangedChecks | null => {
  const work = chain.groupId !== null && chain.workRunId === chain.anchorRunId ? null : runs.get(chain.workRunId);
  // Where the lead is its reader, its word settles that.
  return work && runs.leadJudges(work) === null ? runs.changedChecks(work) : null;
};

/** Whether the chain's acceptance covers the run's work: the run it was given
 * for, and what that was made from. */
function acceptanceCovers(chain: Pick<ReviewChain, "accepted">, steps: readonly ChainStepRow[], runId: string): boolean {
  const given = chain.accepted?.runId ?? null;
  const reworks = steps.filter((step) => step.step === "rework").map((step) => step.runId);
  return given === null || reworks.indexOf(runId) <= reworks.indexOf(given);
}

/** Why only the owner may accept the chain's work, or null: high risk (D5),
 * unless its brief is all that stopped it, or it changed its own checks. */
const mustReadOf = (chain: ReviewChain, runs: Pick<RunStore, "get" | "changedChecks" | "leadJudges">, found: readonly Finding[]): "high" | "checks" | null =>
  (chain.risk === "high" && !onlyUnclear(chain, found) ? "high" : workChecks(chain, runs) !== null ? "checks" : null);

/** Nothing but the brief stopped the work: it can be read two ways, which the
 * lead that wrote it settles. */
const onlyUnclear = (chain: Pick<ReviewChain, "state">, found: readonly Finding[]): boolean => {
  const open = openBlocking(found);
  return chain.state === "blocked" && open.length > 0 && open.every((finding) => finding.forLead === "unclear");
};

/** Why only the owner can accept the chain's review, as the start of a
 * clause ("at high risk"), or null when the lead may. */
function ownerOnlyWhy(read: ReturnType<typeof mustReadOf>, breaking: readonly Finding[]): string | null {
  if (read === "high") return "at high risk";
  if (read === "checks") return "since the work changed the checks it started with and was not shown to pass them,";
  return breaking.length ? `with ${breaking.length} open finding(s) that break a rule of the owner's,` : null;
}

/** A finding's brief quote, and whether Hattera found it in the brief. */
const breaksText = (finding: Pick<Finding, "breaks" | "breaksVerified" | "severity" | "reviewerSeverity">) =>
  finding.breaks === null ? "" : ` [breaks the brief: "${finding.breaks.slice(0, 300)}" (${finding.breaksVerified ? `verified${finding.reviewerSeverity !== finding.severity ? `; the reviewer said ${finding.reviewerSeverity}` : ""}` : "quote unverified"})]`;

/** The answers to one finding that are not its own chain's fate, as the
 * reports show them: each for the run it is about (A1), so a break fixed
 * for one redo reads as fixed for that run only. */
export function answersText(answers: readonly ReviewAnswer[], findingId: string): string {
  const mine = answers.filter((answer) => answer.findingId === findingId && answer.kind !== "repeat");
  return mine.length ? ` [answers: ${mine.map((answer) => `${answer.kind} for run ${answer.runId}${answer.by === OWNER_ACCEPTS ? " by the owner" : ""}`).join("; ")}]` : "";
}

/** A review's verdict as the reports show it: the reviewer's word and, when
 * stored, what the findings decided (they can differ since A1). */
const verdictText = (step: Pick<ChainStepRow, "verdict" | "outcome">) =>
  step.verdict ? `, ${step.verdict}${step.outcome ? ` (outcome ${step.outcome})` : ""}` : "";

/** The most of a finding its readers are shown. The lead decides on these words
 * and has no others: half of one reads as an open question. */
const FINDING_SHOWN_CHARS = 1_000;
/** The most of a report before the change itself. It holds two accounts, the
 * maker's and the reviewer's, each within RESULT_SUMMARY_LIMIT, and the
 * findings: what one account takes never pushes out a finding. */
const REPORT_SAID_CHARS = RESULT_SUMMARY_LIMIT * 5;
export const findingText = (finding: Pick<Finding, "text">): string =>
  finding.text.length > FINDING_SHOWN_CHARS ? `${finding.text.slice(0, FINDING_SHOWN_CHARS - 1)}…` : finding.text;
const forLeadText = (finding: Pick<Finding, "forLead">) => (finding.forLead ? ` [for the lead: ${finding.forLead}]` : "");
const findingLine = (finding: Finding) => `- [${finding.id}] ${finding.severity}: ${finding.text} (evidence: ${finding.evidence})${breaksText(finding)}${forLeadText(finding)}${finding.repeats ? ` [repeats ${finding.repeats}]` : ""}`;

const LINE_ENDINGS_SHOWN = 5;

/** What the diff part of a bundle holds. */
export interface BundleDiff {
  /** What the diff is against: where the work began, or `since`. */
  mergeBase: string;
  /** The commit an earlier review of this work judged, when the diff holds only
   * what changed after it, and where the whole work began. */
  since?: { judged: string; begin: string };
  totals: { files: number; added: number; removed: number };
  text: string;
  truncated: boolean;
  /** Files whose line endings changed, which is left out of the diff. */
  lineEndings?: readonly string[];
}

/** The review bundle (plan section 5.4): generated from records, never
 * written by a model. The original brief and done check, the executor's
 * result and artifacts, the diff (cut at BUNDLE_DIFF_BYTES, and it says
 * so) and the checks Hattera ran, the risk and its reason, the earlier
 * rounds' findings with the rework's answers, and how to report. When an
 * earlier review judged part of the work, the diff is of what changed since:
 * what that one read is not paid for twice, and a fault found in it still
 * counts. For work with no workspace, the result text and artifacts are the
 * bundle. */
/** `group`: a review group's first round (0083), which reviews the
 * integration workspace's head, not one run's result: its slices' briefs
 * and results are the bundle's brief, and the checkout is that head. */
export function reviewBundle(input: { chain: ReviewChain; work: Run; diff: BundleDiff | null; checkout: { workspaceId: string; sha: string } | null; earlier: readonly Finding[]; reviewRole: string;
  carried?: readonly Finding[];
  /** Other findings the check before left open (ReviewChains.leftOpen). */
  leftOpen?: readonly Finding[];
  /** The check before found this job not ready, and what changed since is
   * known: from `diff.since`, or, for work with no commits, against the result
   * of the run it `judged`. */
  recheck?: { judged: Run | null };
  /** What the reviewer reads of the notes the work was given (notes.ts). */
  notes?: readonly string[];
  group?: { label: string; members: readonly Run[] } }): string {
  const { chain, work, diff, checkout, group } = input;
  const lines = group
    ? [
      `You review the integration of review group "${group.label}": ${group.members.length} slice(s) merged into workspace ${chain.workspaceId} at ${short(chain.headSha ?? "")}, round ${chain.round} of at most ${chain.rounds + 1}. You judge the combined work; you do not change it.`,
      `risk: ${chain.risk} (the highest of the group's slices)`,
      "",
      "The slices, each with the brief it was given and its result:",
      ...group.members.flatMap((member) => ["", `Slice run ${member.id}:`, ...briefLines(member.brief), ...resultLines(member)]),
    ]
    : [
      `You review the work of run ${work.id}, round ${chain.round} of at most ${chain.rounds + 1}. You judge it; you do not change it.`,
      riskLine(work.risk),
      "",
      "The brief the work was given:",
      ...briefLines(work.brief),
      "",
      ...resultLines(work),
    ];
  lines.push(...(input.notes ?? []));
  if (checkout && group) {
    lines.push("", `Your working folder is a checkout of ${short(checkout.sha)}, the integration's head (workspace ${chain.workspaceId}); judge the slices together there.`, checkoutRules(checkout.sha));
  } else if (checkout) {
    lines.push("", `Your working folder is a checkout of ${short(checkout.sha)}, the head the result was stamped with (workspace ${checkout.workspaceId}).`, checkoutRules(checkout.sha));
  } else {
    lines.push("", "This work left no workspace change to check out: the result text and its artifacts above are what you review.");
  }
  const git = `git diff${diff?.lineEndings?.length ? " --ignore-cr-at-eol" : ""}`;
  const whole = diff?.since ? ` You need not read the rest again (${git} ${short(diff.since.begin)} shows the whole work)` : "";
  if (input.recheck) {
    lines.push("", `This is a recheck: the review before yours judged ${diff?.since ? `this work at ${short(diff.since.judged)}` : "the result given below"}. Say for each finding below whether it is gone, the rule behind it and not only its example, and judge what was changed since: whether it does what the brief asks and broke nothing.${whole ? `${whole}.` : ""} A fault that was there at the last check, which did not name it, gets for_lead outside: the lead decides on it, and no further round is spent on it.`,
      ...(input.recheck.judged ? ["", "What the review before yours judged:", ...resultLines(input.recheck.judged)] : []));
  } else if (diff?.since) {
    lines.push(`The review before yours judged this work at ${short(diff.since.judged)}. Judge what was done since, and whether it broke anything.${whole}, but a fault you find in it still counts.`);
  }
  if (diff?.since && diff.totals.files === 0) {
    lines.push(`Nothing changed since ${short(diff.since.judged)}.`);
  } else if (diff) {
    lines.push(`The change ${diff.since ? "since" : "against"} ${short(diff.mergeBase)}: ${diff.totals.files} file(s) +${diff.totals.added} -${diff.totals.removed}.`);
    if (diff.truncated) lines.push(`The diff below is cut at ${BUNDLE_DIFF_BYTES} bytes; read the rest with ${git} ${short(diff.mergeBase)} in your checkout.`);
    lines.push("```diff", diff.text, "```");
  }
  if (diff?.lineEndings?.length) {
    const more = diff.lineEndings.length - LINE_ENDINGS_SHOWN;
    lines.push(`Line endings changed as well, which the diff leaves out: ${diff.lineEndings.slice(0, LINE_ENDINGS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}. It is a finding only where it breaks something or goes against the brief.`);
  }
  if (input.earlier.length) {
    lines.push("", "Earlier rounds' findings, with the rework's answers (a finding that still holds: give it again with repeats set to its id; one that breaks the brief also needs an answer if it is fixed: list it in breaks_fixed with the evidence):");
    for (const finding of input.earlier) {
      lines.push(`${findingLine(finding)}${finding.response ? ` -> rework: ${finding.response}${finding.responseEvidence ? ` (evidence: ${finding.responseEvidence})` : ""}` : " -> no answer from the rework"}`);
    }
  }
  if (input.carried?.length) {
    lines.push("", "Known breaks of the brief, open on the work this follows (an earlier run it redoes, a sibling redo, or the group's earlier head). Answer each: if it still holds, give it again with repeats set to its id; if the work no longer breaks that line, list it in breaks_fixed with the evidence. One left out is sent back to you, and never counts as fixed:");
    for (const finding of input.carried) lines.push(findingLine(finding));
  }
  if (input.leftOpen?.length) {
    lines.push("", "Other findings the check before left open. Give one that still holds again with repeats set to its id; one you leave out is taken as gone:");
    for (const finding of input.leftOpen) lines.push(findingLine(finding));
  }
  const matters = (group ? group.members : [work]).some((run) => run.brief?.brief.matters?.length);
  lines.push("",
    `Report with submit_result, status done: verdict approve or changes, and your findings. A finding is blocking when the work must not go on as it is (a defect, a missed part of the done check, a broken test${matters ? ", a line of what matters that does not hold" : ""}), minor otherwise: what you would only have done another way is never blocking.${matters ? " Look at what matters first, each line of it." : ""} Each needs its evidence: a path and line, a failing test, a trace or a quote. Each also needs breaks: when the finding shows the work does not do what the brief above asks, or does what it rules out, or breaks one of the owner's rules the work was given, quote that line of the brief or that rule; otherwise breaks is none. What the brief leaves open is not yours to decide, and what is settled above stays settled. Where a line can be read two ways and the work does one of them, ask what the other would change. If the work would then be wrong in a way that matters to the person who asked, the finding is blocking, with for_lead unclear and both readings, and the lead settles it before the work goes on. If not, the reading the work took stands. A minor finding is a note: say what the work does and when, not what somebody should decide, for nobody has to act on it. ${QUOTE_RULE} A finding whose quote verifies is blocking whatever severity you give it; a quote that does not verify is sent back to you to fix. The review passes only with no blocking finding open, whatever your verdict. Check the claims in the result against the work itself; do not trust the summary. Do not re-run checks Hattera already ran unless you doubt them.`);
  return lines.join("\n");
}

/** What a reviewer may do in its checkout (A4). */
export function checkoutRules(sha: string): string {
  return [
    "It is a clone of its own, yours alone, thrown away when your review ends: run the project's tools and tests there (they may write files, such as temp files, caches or snapshots); nothing you do there reaches the reviewed work or its repository.",
    `Keep HEAD detached at ${short(sha)}: a commit or a branch there refuses your verdict.`,
    `An approve is refused while any tracked file differs from how the checkout left it, or a new untracked file is there: restore them first (git checkout ${short(sha)} -- ., or git stash -u) and delete what your tools left. Files the repository's own .gitignore files or the owner's global excludes file ignore are not checked. Files you changed there are named with your verdict.`,
    "Large files kept with Git LFS are pointer files in this copy and their contents are not available, so tests that need them cannot run here.",
  ].join(" ");
}

/** What a rework is told: the findings to answer, and how. */
export function reworkText(chain: Pick<ReviewChain, "round" | "rounds"> & Partial<Pick<ReviewChain, "groupId" | "workspaceId" | "headSha">>, work: Run, review: Pick<Run, "id">, found: readonly Finding[]): string {
  const result = resultOf(work);
  const integration = chain.groupId && chain.workspaceId && work.workspaceId !== chain.workspaceId;
  return [
    integration
      ? `Rework, round ${chain.round} of ${chain.rounds}: review run ${review.id} found blocking problems in the integration of a review group at ${short(chain.headSha ?? "")}, in this workspace (${chain.workspaceId}). The slices' briefs are above; run ${work.id} is the slice that ended last.`
      : `Rework, round ${chain.round} of ${chain.rounds}: review run ${review.id} found blocking problems in the work of run ${work.id}${work.workspaceId ? ", in this same workspace" : ""}.`,
    ...(result ? [`That run's result: ${result.status}. ${result.summary.slice(0, 600)}`] : []),
    "Findings:",
    ...found.map(findingLine),
    "Fix each blocking finding, or dispute it with evidence (a test, a trace or a quote) if it is wrong. Minor findings are notes. The next review judges your answers.",
  ].join("\n");
}

/** What the job's first report told the lead and its reviewer is not told. The
 * end report stands in for the first (job-reports.ts), so it says this too. */
function onlyForLead(work: Run): string[] {
  const result = resultOf(work);
  const note = result ? statusNote(result).trim() : "";
  return [leadModelLine(work), ...(note ? [`status note: ${note}`] : []), ...(result?.proposedSplit?.length ? [splitLine(result.proposedSplit)] : [])];
}

/** What the lead reads at the chain's end: one line first, then the
 * reviewed result, the verdict, the findings with their fates and the
 * review run ids. */
/** `group`: a review group's chain, its label and the runs it covers. */
/** `projectLine`: the reviewed work's project as its lead reads it. */
export function chainReport(chain: ReviewChain, runs: Pick<RunStore, "get" | "reviewedByAnother" | "changedChecks" | "leadJudges">, steps: readonly ChainStepRow[], found: readonly Finding[], group: { label: string; covered: readonly string[] } | null = null,
  projectLine?: (run: Run) => string, breaking: readonly Finding[] = briefBreaking(found), answers: readonly ReviewAnswer[] = [], spent = 0): string {
  const work = runs.get(chain.workRunId);
  const reviews = steps.filter((step) => step.step === "review");
  const reworks = steps.filter((step) => step.step === "rework");
  const blockingOpen = openBlocking(found);
  const read = mustReadOf(chain, runs, found);
  const ownerOnly = ownerOnlyWhy(read, breaking);
  const lead = group ? groupLead(chain, group, blockingOpen.length, ownerOnly, read !== null, briefBreaking(found).length > 0) : chain.state === "passed"
    ? `Review passed: run ${chain.workRunId}'s work ${work && stampOfWork(work)?.holdsNewest ? "is good as it stands" : "may be integrated"}${chain.workRunId !== chain.id ? ` (it reworks run ${chain.id}; use run ${chain.workRunId})` : ""}.`
    : chain.state === "unreviewed" && chain.accepted && acceptanceCovers(chain, steps, chain.workRunId)
      ? `Not reviewed, and accepted without a review by ${chain.accepted.by === OWNER_ACCEPTS ? "the owner" : chain.accepted.by}: run ${chain.workRunId}'s work may be integrated.`
    : chain.unreviewedFor && !ownerOnly && !blockingOpen.length
      ? `Not reviewed: nobody else could review run ${chain.workRunId}'s work (${chain.endReason ?? chain.unreviewedFor}). This is no approval: nobody but its maker has checked it. Integrate takes it; say it was not reviewed when you report it.`
    : chain.state === "blocked"
      ? `Review blocked: ${blockingOpen.length} blocking finding(s) open on run ${chain.workRunId}. You decide: redo with previous_run ${chain.workRunId}${ownerOnly ? ` (${ownerOnly} only the owner can accept it, in Needs you)` : ", or accept it at integrate with accept_review and a reason"}.`
      : `Unreviewed: run ${chain.workRunId}'s review did not finish (${chain.endReason ?? "no verdict"}). Integrate refuses it${ownerOnly ? ` unless the owner accepts it in Needs you${read === "high" ? "" : ` (${ownerOnly.replace(/,$/, "")})`}` : " unless you accept it with accept_review and a reason"}; you may delegate the work again with previous_run ${chain.workRunId}.`;
  const lines = [
    lead,
    ...(leadReadsInstead(chain, chain.state, steps) ? [leadReadsLine(chain.workRunId, work?.brief?.brief.matters, work ? runs.leadJudges(work) : null)] : []),
    ...forLeadLines(chain, blockingOpen, spent),
    ...(work && projectLine ? [projectLine(work)] : []),
    `[review chain ${chain.id}] state ${chain.state} · risk ${chain.risk}${!chain.sampled ? "" : isControl(chain) ? " (a sampled review of low-risk work)" : " (a sampled review: the lead could have read this work itself)"} · round ${chain.round}, ${reworks.length} rework(s) of at most ${chain.rounds} · ${chain.endReason ?? ""}`.trim(),
    `review runs: ${reviews.map((step) => `${step.runId} (round ${step.round}${verdictText(step)}${reviewerText(step)})`).join(", ") || "none ran"}`,
    ...reviewerWords(reviews.at(-1), runs),
    ...reviews.flatMap((step) => checkoutChangedLine(step.runId, runs.get(step.runId))),
    ...(reworks.length ? [`rework runs: ${reworks.map((step) => `${step.runId} (round ${step.round})`).join(", ")}`] : []),
    ...(work ? [...resultLines(work, runs.reviewedByAnother(work)), ...onlyForLead(work)] : []),
  ];
  const notes = openNotes(found);
  const others = found.filter((finding) => !notes.includes(finding));
  if (others.length) {
    lines.push("findings:");
    for (const finding of others) {
      lines.push(`- [${finding.id}] round ${finding.round} ${finding.severity}, ${finding.fate}: ${findingText(finding)}${breaksText(finding)}${forLeadText(finding)}${finding.response ? ` (rework: ${finding.response})` : ""}${answersText(answers, finding.id)}`);
    }
  } else {
    lines.push("findings: none");
  }
  if (notes.length) {
    const goOn = reviews.some((step) => stampOfWork(runs.get(step.runId) ?? { result: null })?.headSha !== undefined);
    lines.push(`notes (${chain.state === "passed" ? "the check let the work through with these in view, and it stands as it is" : "they hold nothing up"}. They are to know, not to do: start no job for one, and tell the person those they would want to know.${goOn ? " Hattera gives each to the next job that works on that code." : ""} One that shows something the person asked for is missing or does not work is no note: ${group ? `have it fixed in workspace_id ${chain.workspaceId} and call request_review again` : `redo it with previous_run ${chain.workRunId}`}):`,
      ...notes.map((note) => `- [${note.id}] round ${note.round}: ${findingText(note)}`));
  }
  const text = lines.join("\n");
  const said = text.length > REPORT_SAID_CHARS ? `${text.slice(0, REPORT_SAID_CHARS - 1)}…` : text;
  // Last, and beyond the limit above: a change never pushes out a finding.
  return [said, ...patchLines(work ? resultOf(work)?.workspace : undefined)].join("\n");
}

/** The last reviewer's own account, whole: what it looked at and ran. Without
 * it, or with its end cut off, the lead opens the review to learn what the
 * verdict rests on, which is a step of its own each time. It is within
 * RESULT_SUMMARY_LIMIT since it was handed in. */
function reviewerWords(step: Pick<ChainStepRow, "runId" | "verdict"> | undefined, runs: Pick<RunStore, "get">): string[] {
  const review = step?.verdict ? runs.get(step.runId) : null;
  const summary = review ? resultOf(review)?.summary.trim() : "";
  return summary ? [`the reviewer's summary: ${summary}`] : [];
}

/** What the lead has to decide before the work goes on, when a check left it
 * that. `spent`: the checks in a row that found the job not ready, once they
 * are as many as Hattera asks for reworks of its own accord. */
function forLeadLines(chain: Pick<ReviewChain, "state">, open: readonly Finding[], spent: number): string[] {
  if (chain.state !== "blocked") return [];
  const of = (kind: ForLead) => open.filter((finding) => finding.forLead === kind).map((finding) => finding.id).join(", ");
  const [unclear, outside] = [of("unclear"), of("outside")];
  return [
    ...(unclear ? [`${unclear}: the brief can be read two ways here. Decide which reading holds. If the work already does that, accept it with that as the reason; if not, redo it and settle the line in decisions: a redo that settles nothing is refused.`] : []),
    ...(outside ? [`${outside}: there before the last change, and beside what this recheck was for, so nobody was asked to fix it. Decide: ${spent ? "" : "have it fixed in a redo, "}make it a job of its own, or have the work accepted as it is.`] : []),
    ...(spent ? [`${spent} checks in a row found this job not ready, so another round of the same will not help. Settle in decisions what keeps failing and redo it, split what is left into smaller jobs, have it accepted as it is, or ask the person: a redo that settles nothing is refused.`] : []),
  ];
}

/** Who reviewed, as the reports say it: that another bot did is one fact, the
 * model it ran another. */
function reviewerText(step: Pick<ChainStepRow, "independence" | "otherBot" | "verdict">): string {
  if (step.otherBot === true) {
    return step.independence === "independent" ? ", by another bot on another model"
      : step.independence === "same" ? ", by another bot on the model that did the work" : ", by another bot, on a model not known to be another than the one that did the work";
  }
  // A verdict that was not taken is not stored; an older one was.
  if (step.verdict === null) return step.otherBot === null ? "" : ", not taken: a bot that did the work did it, or nobody knows who made some of the work";
  return `, ${NOT_KNOWN_ANOTHER}`;
}

/** A review run whose tools changed files in its checkout (A4): which,
 * so the lead can judge whether the verdict was about the reviewed commit. */
function checkoutChangedLine(runId: string, review: Run | null): string[] {
  const changed = review ? resultOf(review)?.checkoutChanged : undefined;
  if (!changed?.length) return [];
  return [`review run ${runId} changed files in its throwaway checkout (discarded, never in the reviewed work): ${changed.join(", ")}`];
}

/** The first line of a group chain's report: what its end means for the
 * group's slices and the integration. */
function groupLead(chain: ReviewChain, group: { label: string; covered: readonly string[] }, open: number, ownerOnly: string | null, mustBeRead: boolean, breaksBrief: boolean): string {
  const where = `the integration at ${short(chain.headSha ?? "")} in workspace ${chain.workspaceId}`;
  const slices = `runs ${group.covered.join(", ")}`;
  const reworked = chain.workRunId !== chain.anchorRunId ? `; its last rework is run ${chain.workRunId}, in that workspace` : "";
  if (chain.state === "passed") return `Review of group "${group.label}" passed: ${where} (${slices}) may go on${reworked}.`;
  const decide = ownerOnly === null
    ? breaksBrief
      ? "or accept the slices with accept_review and a reason; until then integrate refuses them and any redo of them, and a later head's review must answer it"
      : "or go on with it as it is: integrate does not wait for a group's review"
    : mustBeRead
      ? `${ownerOnly} only the owner can accept it, in Needs you`
      : `${ownerOnly} only the owner can accept it, in Needs you; until then integrate refuses the group's slices and any redo of them, and a later head's review must answer it`;
  if (chain.state === "blocked") {
    return `Review of group "${group.label}" blocked: ${open} blocking finding(s) open on ${where} (${slices})${reworked}. You decide: delegate a fix in workspace_id ${chain.workspaceId} and call request_review again, ${decide}.`;
  }
  return `Review of group "${group.label}" did not finish (${chain.endReason ?? "no verdict"}): ${where} (${slices}) is unreviewed. Call request_review again, ${decide}.`;
}

/** What get_run adds about a run's review chain: the chain its work is in,
 * or the chain step it is. */
export function chainLines(chains: Pick<ReviewChains, "chainOfWork" | "stepOf" | "get" | "steps" | "findings" | "answersFor">, run: Pick<Run, "id">): string[] {
  const step = chains.stepOf(run.id);
  const chain = chains.chainOfWork(run.id) ?? (step ? chains.get(step.chainId) : null);
  if (!chain) return [];
  const lines = [`review chain ${chain.id}: ${chain.state} · risk ${chain.risk} · round ${chain.round} · up to ${chain.rounds} rework round(s)${chain.waiting ? ` · waiting: ${chain.waiting}` : ""}${chain.endReason ? ` · ${chain.endReason}` : ""}${chain.unreviewedFor ? ` · not reviewed (${chain.unreviewedFor})` : ""}`];
  if (chain.groupId) lines.push(`a review group's chain: the integration at ${short(chain.headSha ?? "")} in workspace ${chain.workspaceId}`);
  if (step) lines.push(`this run is the chain's ${step.step} of round ${step.round} (of run ${step.reviewedRunId})${step.verdict ? `, verdict ${step.verdict}${step.outcome ? `, outcome ${step.outcome}` : ""}` : ""}${step.diversity ? `; ${step.diversity.note}` : ""}`);
  const all = chains.steps(chain.id);
  if (all.length) lines.push(`chain runs: ${all.map((item) => `${item.step} ${item.runId} (round ${item.round}${verdictText(item)}${item.step === "review" ? reviewerText(item) : ""})`).join(", ")}`);
  const found = chains.findings(chain.id);
  const answers = chains.answersFor(found.map((finding) => finding.id));
  const notes = openNotes(found);
  if (found.length) lines.push(`findings: ${found.map((finding) => `${finding.id} ${notes.includes(finding) ? `note${finding.givenRunId ? ` (given to run ${finding.givenRunId})` : ""}` : `${finding.severity} ${finding.fate}`}${finding.breaks === null ? "" : finding.breaksVerified ? " (breaks the brief)" : " (brief quote unverified)"}${answersText(answers, finding.id)}`).join(", ")}`);
  return lines;
}

/** The selection a review decision runs on. */
export const selectionOf = (decision: RouteDecisionDraft): { instanceId: string; model: string; variant?: string } =>
  ({ instanceId: decision.chosen.instanceId, model: decision.chosen.model, ...(decision.chosen.variant ? { variant: decision.chosen.variant } : {}) });

/** A pool key from a chosen entry, for tests and the bundle. */
export const keyOfDecision = (decision: RouteDecisionDraft): PoolKey => ({ instanceId: decision.chosen.instanceId, model: decision.chosen.model, variant: decision.chosen.variant });

/** The stamp a work run's result carries, if any. */
export const stampOfWork = (run: Pick<Run, "result">): WorkspaceStamp | null => resultOf(run)?.workspace ?? null;
