// Runs (P1-04): one row per unit of model work, with the selection frozen at
// creation (invariant 2: the model belongs to the run). A different model is
// a new run whose previous_run_id points back; nothing here updates
// requested_json, and a trigger refuses it in SQL as well.
//
// Every status change writes one append-only run_transitions row in the same
// transaction. Moving into running opens the run's next segment (one engine
// turn, P2-08: `initial` from queued, `resume` from waiting) and moving out
// of running ends it, in that same transaction, so a segment is on disk
// before its turn is dispatched. The boot reconciler (reconcile.ts, P2-11)
// decides what happens to runs an earlier boot left unfinished. A run that
// stops waiting cancels its resume timer (P2-10) in the same transaction,
// and a run that leaves queued leaves the capacity queue (P2-12). Each write
// is announced once it commits (UI-06's run frames), in order.
//
// A run with a role records the role's definition version it starts with
// (P2-16, role_definitions), read in the same transaction as the insert, so
// an edit of the role applies from the next run. A redo (retryWith) keeps
// the version of the run it redoes: it is the same work on another
// selection.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { unsettledOwnChecks, type CheckState } from "../../shared/check-state.ts";
import type { AssurancePolicy, ModelIdentity } from "../../shared/routing.ts";
import type { ActualModel } from "./actual-model.ts";
import { judgedTests, parseAssurance, seenInChange, type ChangedTests } from "./assurance.ts";
import { reviewedByAnother } from "./makers.ts";
import { readIdentity } from "./model-identity.ts";
import type { DelegateBrief } from "./delegate.ts";
import { changedChecks, DEFAULT_RISK, riskAbove, type ChangedChecks, type RunRisk } from "./risk.ts";
import type { ThreadRun } from "./run-project.ts";
import { createSegmentStore, type SegmentStore } from "./segments.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
import { createCheckRounds, type CheckRounds } from "../workspaces/check-rounds.ts";

// The plan's whole run vocabulary (P2-07, migration 0058). Values no slice
// produces yet are here so that one table rebuild serves all of phase 2.
export type RunKind = "delegation" | "room_turn" | "lead_turn" | "migration" | "onboard" | "knowledge" | "integration";
export type RunStatus = "queued" | "running" | "waiting" | "suspended" | "paused_by_human" | "succeeded" | "completed_with_held" | "failed" | "cancelled" | "interrupted";
export type SelectionSource = "lead" | "router_top" | "owner_override" | "bot_default" | "recovery";
/** rnd/spikes/SP-3-actual-model.md: never a copy of the request. */
export type ActualSource = "engine_reported" | "switch_acknowledged" | "unknown";
/** What a waiting run waits on. Phase 1 uses only `quota`. */
export type WaitKind = "decision" | "quota" | "budget" | "schedule" | "lease" | "child" | "storage";
/** Why a run was interrupted, when that is known (P2-11, P2-14, P2-15). */
export type InterruptReason = "crash" | "upgrade" | "restored" | "computer_lost" | "place_changed" | "workspace_missing";
/** What a run does when its parent is cancelled (P2-13). */
export type OnParentCancel = "cancel" | "finish" | "detach";
/** Where the review of a run's work stands (0082,
 * review-chain.ts): none asked, pending (a chain is live), passed, blocked
 * (blocking findings survived the rounds), or unreviewed (the review was
 * cancelled, interrupted or gave no verdict). Stored on the run. */
export type StoredReviewState = "none" | "pending" | "passed" | "blocked" | "unreviewed";
export const REVIEW_STATES: readonly StoredReviewState[] = ["none", "pending", "passed", "blocked", "unreviewed"];
/** What a run reads as: a stored state, or `grouped` (0083): its own
 * review was deferred to its review group, and no group review has
 * covered it yet (stored `none` with review_deferred_at set). */
export type ReviewState = StoredReviewState | "grouped";

/** The delegate brief a run was given, kept with it (0082) for its review
 * bundle and a rework's brief. */
export interface RunBrief {
  title: string;
  brief: DelegateBrief;
}

export interface RequestedSelection {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: string;
}

export interface FrozenSelection extends RequestedSelection {
  frozen: true;
}

export interface NewRun {
  kind: RunKind;
  requested: RequestedSelection;
  selectionSource: SelectionSource;
  parentRunId?: string;
  botId?: string;
  roleId?: string;
  threadId?: string;
  /** The engine session the run works in. At most one live run (queued,
   * running or waiting) holds a session key at a time (P1-22). */
  sessionKey?: string;
  /** The run is its own engine session: its session key is its id (a room
   * turn, P1-22), so two bots in one thread never share a session. Not
   * together with `sessionKey`. */
  ownSession?: boolean;
  routeDecisionId?: string;
  /** Why this run was asked for (a lead's reason), kept on its first
   * transition. */
  reason?: string;
  /** The ended run this one redoes (a lead's re-delegation after a
   * failure): linked as previous_run_id, in the same root. */
  previousRunId?: string;
  /** Who sees what the run is given (knowledge K-09, server/knowledge/
   * audience.ts), frozen with the run in run_audience. Without one, the run
   * inherits its parent's, else the run it redoes. */
  audience?: readonly string[];
  /** The project the run works on (knowledge `project:{project}` scopes),
   * frozen with the run in run_project (0072). Without one, the run
   * inherits its parent's, else the run it redoes. */
  project?: string;
  /** The workspace the run writes in (P2-18). The writer lease is taken
   * separately, before the engine starts (server/workspaces/run-leases.ts). */
  workspaceId?: string;
  /** Who asked for the run: the bot and the thread it asked from (P2-10),
   * so the run can report back after a restart. */
  requester?: Requester;
  /** The engine turn the requester's turn was in when it asked for the run
   * (0087): a person's delegation only, never a run a run asked for, a
   * review or rework step, or a redo Hattera made. What a batch of the
   * conversation's memory and its session's project are matched to
   * (run-project.ts, knowledge/turn-match.ts). */
  requesterTurnId?: string;
  /** What the run does when its parent, or its requester's request, is
   * cancelled (P2-13); `cancel` when not given. */
  onParentCancel?: OnParentCancel;
  /** The run's task risk (risk.ts, 0081); `normal` from `default` when not
   * given. A redo (retryWith) keeps the risk of the run it redoes. */
  risk?: RunRisk;
  /** The delegate brief (0082). A redo (retryWith) keeps it. */
  brief?: RunBrief;
  /** The review group the lead put the run in (0083). Without one, a run
   * that redoes another keeps that run's group (the same work); null says
   * none. */
  reviewGroupId?: string | null;
  /** The delivered run whose defect this run fixes (0084): the lead marked
   * its ask a fix of the run its related_run names. */
  fixesRunId?: string;
}

/** The bot that asked for a run and the thread it asked from. */
export interface Requester {
  botId: string;
  threadId: string | null;
}

/** What a run on another selection may set beyond its selection: a fresh
 * thread and session (P1-16 recovery), the decision that chose it, and why. */
export interface NextSelection {
  requested: RequestedSelection;
  selectionSource: SelectionSource;
  threadId?: string;
  sessionKey?: string;
  routeDecisionId?: string;
  reason?: string;
  /** The new run gets no thread and no session yet: it waits in the
   * capacity queue for a bot (P2-12), like a delegated run with no free
   * slot. A rework of a review chain starts this way (review-chain.ts). */
  unassigned?: true;
}

export interface Run {
  id: string;
  parentRunId: string | null;
  rootRunId: string;
  previousRunId: string | null;
  kind: RunKind;
  botId: string | null;
  roleId: string | null;
  /** The role definition version the run started with (P2-16); null
   * without a role. */
  roleVersion: number | null;
  threadId: string | null;
  sessionKey: string | null;
  principalId: string;
  placeId: string;
  requested: FrozenSelection;
  routeDecisionId: string | null;
  selectionSource: SelectionSource;
  actualModel: string | null;
  actualSource: ActualSource;
  /** Which model that was, established when the engine reported it (0100);
   * never worked out again later, since a name can move. */
  modelIdentity: ModelIdentity;
  status: RunStatus;
  waitKind: WaitKind | null;
  failureClass: string | null;
  result: unknown;
  bootId: string;
  createdAt: number;
  updatedAt: number;
  interruptReason: InterruptReason | null;
  onParentCancel: OnParentCancel;
  cancelRequestedAt: number | null;
  cancelRequestedBy: string | null;
  /** No foreign key until workspaces exist (P2-18). */
  workspaceId: string | null;
  /** Who asked for the run (P2-10), when it was recorded. */
  requester: Requester | null;
  /** The run's task risk (risk.ts): what decides how strongly its work is
   * checked, never which model does it. */
  risk: RunRisk;
  /** Where the review of the run's work stands (0082; `grouped`, 0083). */
  reviewState: ReviewState;
  /** The review group the lead put the run in (0083), or null. */
  reviewGroupId: string | null;
  /** The executor role's assurance, frozen on a delegated root run at
   * creation (0082); null on any other run, and on a root with no role. */
  assurance: AssurancePolicy | null;
  /** The delegate brief the run was given; null when it had none. */
  brief: RunBrief | null;
  /** The delivered run this run fixes (0084), or null. */
  fixesRunId: string | null;
  /** The lead reads this work itself (0115): due, sent back by it, or approved
   * where it had to say so (assurance.ts testsToRead). */
  leadRead: LeadRead | null;
  /** The low-risk sampling decision (D6, 0084), taken once when the run
   * settled at low risk with a lasting result: the rate then in force and
   * whether it was drawn. Null when none was taken. */
  sample: RunSample | null;
  /** The owner marked the delivered result wrong (0084), or null. */
  markedWrong: { reason: string; at: number } | null;
}

export type LeadRead = "due" | "sent_back" | "approved";

/** A low-risk sampling decision as a run keeps it. */
export interface RunSample {
  rate: number;
  sampled: boolean;
}

export interface RunTransition {
  id: number;
  runId: string;
  fromStatus: RunStatus | null;
  toStatus: RunStatus;
  reason: string | null;
  at: number;
  bootId: string;
}

export interface TransitionDetails {
  reason?: string;
  /** Required with `waiting`, refused otherwise. */
  waitKind?: WaitKind;
  /** Only with `failed`. */
  failureClass?: string;
  /** Only with `succeeded` or `failed`. */
  result?: unknown;
  /** Only with `interrupted`: why, when it is known (P2-11; P2-21 sets
   * `workspace_missing`). */
  interruptReason?: InterruptReason;
}

export interface RunFilter {
  rootRunId?: string;
  parentRunId?: string;
  botId?: string;
  roleId?: string;
  status?: RunStatus;
  threadId?: string;
  kind?: RunKind;
  workspaceId?: string;
  reviewGroupId?: string;
}

export interface RunStore {
  /** Each run's engine turns (P2-08), opened and ended by `transition`. */
  readonly segments: SegmentStore;
  /** What each round of test commands showed per run and commit (0094). */
  readonly checkRounds: CheckRounds;
  create(input: NewRun): Run;
  get(id: string): Run | null;
  list(filter: RunFilter): Run[];
  transition(id: string, to: RunStatus, details?: TransitionDetails): Run;
  transitions(id: string): RunTransition[];
  /** The newest running or waiting run of `botId` in `threadId`. */
  liveRunFor(threadId: string, botId: string): Run | null;
  /** The live run holding this session key, if any (the per-session lock,
   * P1-22). */
  liveOnSession(sessionKey: string): Run | null;
  /** The sessions `botId`'s running runs hold: each run's session key, else
   * its thread, else its id. A waiting run (on quota) holds no slot, so it
   * is not here (per-bot capacity, P1-22). */
  runningSessions(botId: string): string[];
  /** What the engine said it ran (P1-06). Only on a live run; a later
   * session replaces an earlier answer, including with unknown. */
  recordActual(id: string, actual: ActualModel, identity?: ModelIdentity): Run;
  /** A new run on another selection, after `previousId` ended. */
  retryWith(previousId: string, next: NextSelection): Run;
  /** A queued run that waited without a bot or thread (P2-12) gets the bot
   * that freed a slot and the thread its turn runs in. The bot may already
   * be set (a run that waited on a named bot), never changed. */
  assign(id: string, place: { botId: string; threadId: string; sessionKey: string }): Run;
  /** Someone asked to cancel the run (P2-13): when and who, written once. */
  markCancel(id: string, by: string): Run;
  /** The run and every run under it by parent: a detached run's tree
   * becomes its own for reporting (P2-13). */
  reroot(id: string): void;
  /** The runs whose parent is `id`, in any status, oldest first. */
  children(id: string): Run[];
  /** Runs `requester` asked for from that thread that have no parent and
   * are live, oldest first: unfinished, or ended with work still going
   * under them (a review chain: an unfinished run in the same root, or a
   * review pending, 0082). What stopping that conversation's request
   * reaches first (P2-13); the runs under them are reached through them. */
  liveAskedFrom(requester: { botId?: string; threadId: string }): Run[];
  /** The threads of the work delegated from `threadId`, newest first, at
   * most `limit`: a run sent again stands for the ones before it. */
  jobsAskedFrom(threadId: string, limit: number): Array<{ botId: string; threadId: string; at: number }>;
  /** Whether any run is running or queued: what keeps the machine awake
   * while the owner's setting is on (P2-14). */
  anyActive(): boolean;
  /** Whether a run has ended (no move leaves its status). */
  ended(run: Pick<Run, "status">): boolean;
  /** A live run's worker submitted its result (P2-11): kept on the run
   * before the worker is told, so a restart does not lose it. */
  recordResult(id: string, result: unknown): Run;
  /** Runs an earlier boot left queued, running or waiting, oldest first:
   * what the boot reconciler decides (P2-11). */
  leftByEarlierBoots(): Run[];
  /** Runs `botId` asked for, and the runs in their trees (list_runs,
   * P2-11), oldest first. */
  askedBy(botId: string, filter?: { rootRunId?: string; status?: RunStatus; since?: number; project?: string }): Run[];
  /** How many of the runs `botId` may read (askedBy, unfiltered) are in
   * each project; the key null counts runs with no project. */
  askedByProjects(botId: string): Map<string | null, number>;
  /** Runs with no parent that ended in one of `statuses` at or after
   * `since`, newest first, each with the first run that redoes it (its
   * previous_run_id), if any: what Needs you lists as results and failures
   * (UI-07). Only an ended status is asked for. */
  endedRoots(statuses: readonly RunStatus[], since: number): Array<{ run: Run; redoneBy: string | null; redoneByStatus?: RunStatus | null }>;
  /** Where the review of these runs' work stands now (review-chain.ts):
   * written for every run of a chain's work at once. */
  setReviewState(ids: readonly string[], state: StoredReviewState): void;
  /** The run's own review was deferred to its review group (0083): it
   * reads `grouped` until a group review covers it. Written once. */
  deferReview(id: string): Run;
  /** Runs `work` in one write transaction with the run writes it makes, or
   * inside the caller's: a status change and the timer or record that goes
   * with it land together. */
  atomic<T>(work: () => T): T;
  /** The run's audience, sorted, or null when it was created without one. */
  audience(id: string): string[] | null;
  /** The project the run works on (RUN_PROJECT_SQL), or null when it has
   * none. */
  project(id: string): string | null;
  /** The projects of these runs, in one query; a run with none is absent. */
  projectsOf(ids: readonly string[]): Map<string, string>;
  /** The runs asked for from `threadId`, each with its project, its status
   * whether the registry holds that project, whether it ever ran and the
   * engine turn it was asked for in, oldest first (in the order written):
   * what the thread's project, a batch of its turns' project and its
   * session's project are derived from (run-project.ts). */
  threadRunProjects(threadId: string): ThreadRun[];
  /** The delegated run that owns each of these threads (its newest), with
   * its project or null, in one query; a thread no delegated run owns is
   * absent. */
  threadDelegations(threadIds: readonly string[]): Map<string, { runId: string; project: string | null }>;
  /** A declared risk area raised the run's risk (risk.ts doneRaise): stored
   * when it is above the run's level, ignored otherwise; Hattera never
   * lowers a run's risk. */
  raiseRisk(id: string, risk: RunRisk): Run;
  /** Records the run's low-risk sampling decision (D6), once: a second
   * call leaves the first decision as it is and returns it. */
  recordSample(id: string, sample: RunSample): RunSample;
  /** The lead is to read this work, or had it done again (0115). */
  setLeadRead(id: string, state: LeadRead): void;
  /** Whether a review of the run's work passed that another bot than its
   * makers did (0110): the one answer for work that changed its own checks. */
  reviewedByAnother(run: Run): boolean;
  /** The changed checks the lead's word is about, whoever asks: the merge, the
   * lead's own call, the reports and the owner's list. All that the result and
   * its latest merge show. Null when its word settles nothing: it is not the
   * reader, the work was marked wrong, nothing is open, or the change does not
   * show all of it (assurance.ts seenInChange). */
  leadJudges(run: Run): ChangedTests | null;
  /** Whether the run's work changed the checks it started with (risk.ts
   * changedChecks), as its result or a merge of it showed. */
  changedChecks(run: Pick<Run, "id" | "result" | "workspaceId">): ChangedChecks | null;
  /** The run's work was merged into that integration workspace; null takes
   * back a mark that turned out wrong. */
  noteMerged(id: string, into: string | null): void;
  /** Where the run's work was merged, or null when it was not; no `into` for
   * a merge from before 0099. */
  mergeOf(id: string): { into: string | null } | null;
  /** The finished runs of which that holds, still unmerged, whoever asked for them and
   * however long ago, as endedRoots gives them. */
  withChangedChecks(): ReturnType<RunStore["endedRoots"]>;
  /** The owner marks the run's delivered result wrong (0084), or, with
   * null, takes the mark back. */
  markWrong(id: string, reason: string | null): Run;
}

/** Phase 1 has one principal and one place (phase-1-slices section 2). */
const OWNER_PRINCIPAL = "owner";
const HOST_PLACE = "host";

// A suspended run was stopped by Hattera and goes on later (it can wait
// again first); a run paused by a person goes back to the queue or runs
// again. `completed_with_held` is done with some of its output held for
// the owner, and ends the run like the other final statuses.
const MOVES: Record<RunStatus, readonly RunStatus[]> = {
  // A queued writer run whose workspace lease is held waits before its
  // first turn (waiting(lease), P2-18).
  queued: ["running", "waiting", "paused_by_human", "failed", "cancelled", "interrupted"],
  running: ["waiting", "suspended", "paused_by_human", "succeeded", "completed_with_held", "failed", "cancelled", "interrupted"],
  waiting: ["running", "suspended", "paused_by_human", "failed", "cancelled", "interrupted"],
  suspended: ["running", "waiting", "failed", "cancelled", "interrupted"],
  paused_by_human: ["queued", "running", "failed", "cancelled", "interrupted"],
  succeeded: [],
  completed_with_held: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};
/** Not ended: such a run holds its session, and nothing redoes it. */
export const UNFINISHED: readonly RunStatus[] = (Object.keys(MOVES) as RunStatus[]).filter((status) => MOVES[status].length > 0);

/** Ended with nothing done. */
export const NOT_DONE: readonly RunStatus[] = ["failed", "cancelled", "interrupted"];

/** The runs this one reworks, redoes or tries again, the last one first. */
export function runsBefore(runs: Pick<RunStore, "get">, run: Pick<Run, "id" | "previousRunId">): Run[] {
  const before: Run[] = [];
  for (let next = run.previousRunId; next; ) {
    const found = runs.get(next);
    if (!found || found.id === run.id || before.some((seen) => seen.id === found.id)) break;
    before.push(found);
    next = found.previousRunId;
  }
  return before;
}

/** Whether a run has ended: a final status, or no such run. The workspace
 * lease core asks this (P2-18). */
export function runHasEnded(runs: Pick<RunStore, "get">): (runId: string) => boolean {
  return (runId) => {
    const run = runs.get(runId);
    return !run || !UNFINISHED.includes(run.status);
  };
}
/** The project a run's row stands for, as every view, check and report
 * reads it (run-project.ts, assurance-report.ts): the stored run_project,
 * else the project of the workspace the run worked in (a run from before
 * 0072). A stored value is never matched by name when read: a name can
 * later belong to another project, so a value that is not a registered id
 * reads as unregistered or removed. Names are resolved once, when a run is
 * created (delegate's resolveProject, inheritedProject below). */
export const RUN_PROJECT_SQL = "coalesce((SELECT p.project FROM run_project p WHERE p.run_id = r.id), (SELECT w.project_id FROM workspaces w WHERE w.id = r.workspace_id))";
/** The runs a bot may read (list_runs, P2-11): it asked for them, or for
 * their root. Takes the bot id twice. */
const ASKED_BY_SQL = "(r.requester_bot_id = ? OR EXISTS (SELECT 1 FROM runs root WHERE root.id = r.root_run_id AND root.requester_bot_id = ?))";
const UNFINISHED_SQL = UNFINISHED.map((status) => `'${status}'`).join(", ");
/** What the boot reconciler looks at (P2-11). A suspended or paused run is
 * meant to outlast a restart. */
const CUT_BY_RESTART: readonly RunStatus[] = ["queued", "running", "waiting"];
const DETAIL_KEYS = new Set(["reason", "waitKind", "failureClass", "result", "interruptReason"]);

/** A runs row as SQLite returns it; toRun reads it. */
export interface RunRow {
  id: string;
  parent_run_id: string | null;
  root_run_id: string;
  previous_run_id: string | null;
  kind: RunKind;
  bot_id: string | null;
  role_id: string | null;
  role_version: number | null;
  thread_id: string | null;
  session_key: string | null;
  principal_id: string;
  place_id: string;
  requested_json: string;
  route_decision_id: string | null;
  selection_source: SelectionSource;
  actual_model: string | null;
  actual_source: ActualSource;
  model_identity_json?: string | null;
  status: RunStatus;
  wait_kind: WaitKind | null;
  failure_class: string | null;
  result_json: string | null;
  boot_id: string;
  created_at: number;
  updated_at: number;
  interrupt_reason: InterruptReason | null;
  on_parent_cancel: OnParentCancel;
  cancel_requested_at: number | null;
  cancel_requested_by: string | null;
  workspace_id: string | null;
  requester_bot_id: string | null;
  requester_thread_id: string | null;
  risk: RunRisk["level"];
  risk_source: RunRisk["source"];
  risk_reason: string | null;
  risk_raised_at: RunRisk["raisedAt"];
  risk_area: string | null;
  review_state: StoredReviewState;
  review_group_id?: string | null;
  review_deferred_at?: number | null;
  assurance_json: string | null;
  brief_json: string | null;
  fixes_run_id?: string | null;
  sample_rate?: number | null;
  sampled?: number | null;
  lead_read?: LeadRead | null;
  wrong_reason?: string | null;
  wrong_at?: number | null;
}

interface TransitionRow {
  id: number;
  run_id: string;
  from_status: RunStatus | null;
  to_status: RunStatus;
  reason: string | null;
  at: number;
  boot_id: string;
}

export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    parentRunId: row.parent_run_id,
    rootRunId: row.root_run_id,
    previousRunId: row.previous_run_id,
    kind: row.kind,
    botId: row.bot_id,
    roleId: row.role_id,
    roleVersion: row.role_version === null ? null : Number(row.role_version),
    threadId: row.thread_id,
    sessionKey: row.session_key,
    principalId: row.principal_id,
    placeId: row.place_id,
    requested: JSON.parse(row.requested_json) as FrozenSelection,
    routeDecisionId: row.route_decision_id,
    selectionSource: row.selection_source,
    actualModel: row.actual_model,
    actualSource: row.actual_source,
    modelIdentity: readIdentity(row.model_identity_json),
    status: row.status,
    waitKind: row.wait_kind,
    failureClass: row.failure_class,
    result: row.result_json === null ? null : JSON.parse(row.result_json),
    bootId: row.boot_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    interruptReason: row.interrupt_reason,
    onParentCancel: row.on_parent_cancel,
    cancelRequestedAt: row.cancel_requested_at === null ? null : Number(row.cancel_requested_at),
    cancelRequestedBy: row.cancel_requested_by,
    workspaceId: row.workspace_id,
    requester: row.requester_bot_id ? { botId: row.requester_bot_id, threadId: row.requester_thread_id ?? null } : null,
    risk: row.risk_area === OWN_CHECKS_AREA ? { level: row.risk, source: "checks", reason: row.risk_reason, raisedAt: row.risk_raised_at, area: null }
      : { level: row.risk, source: row.risk_source, reason: row.risk_reason, raisedAt: row.risk_raised_at, area: row.risk_area },
    // Read on a database before 0082 too (the migration tests): absent
    // columns read as none.
    reviewState: (row.review_state ?? "none") === "none" && row.review_deferred_at != null ? "grouped" : row.review_state ?? "none",
    reviewGroupId: row.review_group_id ?? null,
    assurance: row.assurance_json == null ? null : parseAssurance(JSON.parse(row.assurance_json)),
    brief: row.brief_json == null ? null : JSON.parse(row.brief_json) as RunBrief,
    // Absent before 0084: no fix, no sampling decision, not marked wrong.
    fixesRunId: row.fixes_run_id ?? null,
    leadRead: row.lead_read ?? null,
    sample: row.sample_rate == null || row.sampled == null ? null : { rate: Number(row.sample_rate), sampled: Number(row.sampled) === 1 },
    markedWrong: row.wrong_reason == null || row.wrong_at == null ? null : { reason: row.wrong_reason, at: Number(row.wrong_at) },
  };
}

/** What `risk_area` holds for a risk of source `checks`. The table knows only
 * the sources of 0081, and holds such a row as an area's; `!` is in no area's
 * pattern (areaPatternProblem). */
const OWN_CHECKS_AREA = "!checks";
const storedRisk = (risk: RunRisk) => (risk.source === "checks" ? { source: "area", area: OWN_CHECKS_AREA } : { source: risk.source, area: risk.area });

/** A risk as a run stores it: an area raise names its area, and nothing
 * else records one. */
function checkRisk(risk: RunRisk): RunRisk {
  if ((risk.raisedAt !== null) !== (risk.source === "area" || risk.source === "checks") || (risk.source === "area") !== (risk.area !== null)) {
    throw new Error("A run's risk is raised only by a risk area (with it) or by what the work did to its checks.");
  }
  if (risk.source === "lead" && risk.level !== "normal" && !risk.reason) throw new Error(`A lead's ${risk.level} risk needs a reason.`);
  return risk;
}

/** Only the selection fields, in a fixed order, so the stored JSON is the
 * selection and nothing a caller happened to attach. */
function freeze(requested: RequestedSelection): FrozenSelection {
  if (!requested.instanceId || !requested.model) throw new Error("A run needs an instance and a model.");
  return {
    instanceId: requested.instanceId,
    model: requested.model,
    ...(requested.variant !== undefined ? { variant: requested.variant } : {}),
    ...(requested.effort !== undefined ? { effort: requested.effort } : {}),
    frozen: true,
  };
}

export interface RunStoreOptions {
  /** A run changed status or recorded the model it runs on: what runs
   * showed of a model's sign-in may have changed (model-auth.ts). */
  written?(): void;
  /** A run was created, changed status, recorded its result or its actual
   * model: the run as that write left it. Called once the write's
   * transaction commits, in the order of the writes, and never for a write
   * that was rolled back. */
  changed?(run: Run): void;
  /** A run moved to a final status. Called inside the transition's
   * transaction, so what it writes (the workspace lease release, P2-18)
   * commits or rolls back with the status; it must not start other work
   * synchronously. */
  ended?(run: Run): void;
  /** Told inside the same transaction when a turn of the run began or ended. */
  turned?(run: Run): void;
}

export function createRunStore(hdb: { db: DatabaseSync; bootId: string }, now: () => number = Date.now, options: RunStoreOptions = {}): RunStore {
  const { db, bootId } = hdb;
  const segments = createSegmentStore(hdb, now);
  const checkRounds = createCheckRounds(db, now);
  /** Ended runs, newest first, each with the first run that redid it. */
  const ended = (where: string, ...values: (string | number)[]): ReturnType<RunStore["endedRoots"]> =>
    (db.prepare(`SELECT r.*, (SELECT n.id FROM runs n WHERE n.previous_run_id = r.id ORDER BY n.created_at, n.id LIMIT 1) AS redone_by,
      (SELECT n.status FROM runs n WHERE n.previous_run_id = r.id ORDER BY n.created_at, n.id LIMIT 1) AS redone_by_status
      FROM runs r WHERE ${where} ORDER BY r.updated_at DESC, r.id DESC`)
      .all(...values) as unknown as Array<RunRow & { redone_by: string | null; redone_by_status: RunStatus | null }>)
      .map((row) => ({ run: toRun(row), redoneBy: row.redone_by, redoneByStatus: row.redone_by_status }));
  const written = <T>(result: T): T => {
    options.written?.();
    return result;
  };

  function get(id: string): Run | null {
    const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  function mustGet(id: string): Run {
    const run = get(id);
    if (!run) throw new Error(`There is no run ${id}.`);
    return run;
  }

  /** The run as a write left it, announced after that write commits. */
  function announce(id: string): Run {
    const run = mustGet(id);
    const changed = options.changed;
    if (changed) afterCommit(db, () => changed(run));
    return run;
  }

  function writeTransition(runId: string, from: RunStatus | null, to: RunStatus, reason: string | null, at: number): void {
    db.prepare("INSERT INTO run_transitions (run_id, from_status, to_status, reason, at, boot_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(runId, from, to, reason, at, bootId);
  }

  function audienceOf(runId: string): string[] | null {
    const rows = db.prepare("SELECT principal FROM run_audience WHERE run_id = ? ORDER BY principal").all(runId) as { principal: string }[];
    return rows.length ? rows.map((row) => row.principal) : null;
  }

  function projectOf(runId: string): string | null {
    const row = db.prepare(`SELECT ${RUN_PROJECT_SQL} AS project FROM runs r WHERE r.id = ?`).get(runId) as { project: string | null } | undefined;
    return row?.project ?? null;
  }

  /** The project a new run inherits from the run it comes from: only a
   * registered project's id. An old run's value stored as a name is
   * resolved here, once, and the id is frozen into the new row; a value
   * that names no registered project is not inherited. */
  function inheritedProject(runId: string | null | undefined): string | null {
    const project = runId ? projectOf(runId) : null;
    if (project === null) return null;
    const found = (db.prepare("SELECT id FROM projects WHERE id = ?").get(project) ?? db.prepare("SELECT id FROM projects WHERE name = ?").get(project)) as { id: string } | undefined;
    return found?.id ?? null;
  }

  /** The role's current definition version; null for a role id with no
   * definition (a run may name a role the owner has not defined). */
  function currentRoleVersion(roleId: string): number | null {
    const found = db.prepare("SELECT max(version) AS version FROM role_definitions WHERE role_id = ?").get(roleId) as { version: number | null };
    return found.version === null ? null : Number(found.version);
  }

  /** A role version's assurance (0082), frozen on a root run. */
  function assuranceJsonOf(roleId: string, version: number): string | null {
    const found = db.prepare("SELECT assurance_json FROM role_definitions WHERE role_id = ? AND version = ?").get(roleId, version) as { assurance_json: string | null } | undefined;
    return found?.assurance_json ?? null;
  }

  function liveOnSession(sessionKey: string): Run | null {
    const row = db.prepare(`SELECT * FROM runs WHERE session_key = ? AND status IN (${UNFINISHED_SQL}) ORDER BY created_at, id LIMIT 1`)
      .get(sessionKey) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  function insert(input: NewRun, previousRunId: string | null, rootOverride?: string, keptRoleVersion?: number | null): Run {
    const requested = freeze(input.requested);
    if (input.ownSession && input.sessionKey !== undefined) throw new Error("A run on its own session takes no other session key.");
    return inTransaction(db, () => {
      const at = now();
      const id = ulid(at);
      const sessionKey = input.ownSession ? id : input.sessionKey ?? null;
      const parent = input.parentRunId ? mustGet(input.parentRunId) : null;
      // The per-session lock (P1-22): one live run per engine session.
      const holder = sessionKey === null ? null : liveOnSession(sessionKey);
      if (holder) throw new Error(`Session ${sessionKey} already has live run ${holder.id} (${holder.status}); a session holds one live run at a time.`);
      const rootRunId = rootOverride ?? parent?.rootRunId ?? id;
      const audience = input.audience ? [...new Set(input.audience)] : (parent ? audienceOf(parent.id) : null) ?? (previousRunId ? audienceOf(previousRunId) : null);
      if (audience && (audience.length === 0 || audience.some((principal) => typeof principal !== "string" || !principal))) {
        throw new Error("A run's audience names at least one principal.");
      }
      // Without a project of its own, a run takes its parent's, else the
      // run it redoes, else the delivered run it fixes (0084).
      const project = input.project ?? inheritedProject(parent?.id) ?? inheritedProject(previousRunId) ?? inheritedProject(input.fixesRunId);
      if (project !== null && (!project || /[\s:*]/.test(project))) throw new Error("A run's project is one project id, without spaces, colons or stars.");
      const roleId = input.roleId ?? null;
      const roleVersion = roleId === null ? null : keptRoleVersion !== undefined ? keptRoleVersion : currentRoleVersion(roleId);
      const risk = checkRisk(input.risk ?? DEFAULT_RISK);
      // A delegated root run freezes its role's checking (0082): an owner
      // edit of the role never changes a live chain.
      const assurance = rootRunId === id && input.kind === "delegation" && roleId !== null && roleVersion !== null ? assuranceJsonOf(roleId, roleVersion) : null;
      // A redo is the same work: it stays in the review group of the run it
      // redoes unless it names one (0083).
      const reviewGroupId = input.reviewGroupId !== undefined ? input.reviewGroupId
        : previousRunId ? (db.prepare("SELECT review_group_id FROM runs WHERE id = ?").get(previousRunId) as { review_group_id: string | null } | undefined)?.review_group_id ?? null : null;
      db.prepare(`INSERT INTO runs (
        id, parent_run_id, root_run_id, previous_run_id, kind, bot_id, role_id, role_version, thread_id, session_key,
        principal_id, place_id, requested_json, route_decision_id, selection_source, actual_source,
        status, boot_id, created_at, updated_at, workspace_id, requester_bot_id, requester_thread_id, on_parent_cancel,
        risk, risk_source, risk_reason, risk_raised_at, risk_area, assurance_json, brief_json, review_group_id, fixes_run_id, requester_turn_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, parent?.id ?? null, rootRunId, previousRunId, input.kind, input.botId ?? null, roleId, roleVersion,
        input.threadId ?? null, sessionKey, OWNER_PRINCIPAL, HOST_PLACE, JSON.stringify(requested),
        input.routeDecisionId ?? null, input.selectionSource, bootId, at, at, input.workspaceId ?? null,
        input.requester?.botId ?? null, input.requester ? input.requester.threadId : null, input.onParentCancel ?? "cancel",
        risk.level, storedRisk(risk).source, risk.reason, risk.raisedAt, storedRisk(risk).area, assurance, input.brief ? JSON.stringify(input.brief) : null, reviewGroupId,
        input.fixesRunId ?? null, input.requester?.threadId && input.requesterTurnId ? input.requesterTurnId : null,
      );
      writeTransition(id, null, "queued", input.reason ?? null, at);
      if (audience) {
        const row = db.prepare("INSERT INTO run_audience (run_id, principal) VALUES (?, ?)");
        for (const principal of audience) row.run(id, principal);
      }
      if (project !== null) db.prepare("INSERT INTO run_project (run_id, project) VALUES (?, ?)").run(id, project);
      return announce(id);
    });
  }

  function transition(id: string, to: RunStatus, details: TransitionDetails = {}): Run {
    for (const key of Object.keys(details)) {
      if (!DETAIL_KEYS.has(key)) throw new Error(`A status change cannot change ${key}; a run's selection is frozen at creation.`);
    }
    if ((to === "waiting") !== (details.waitKind !== undefined)) {
      throw new Error(to === "waiting" ? "A waiting run needs a wait kind." : `A wait kind belongs only to a waiting run, not ${to}.`);
    }
    if (details.failureClass !== undefined && to !== "failed") throw new Error(`A failure class belongs only to a failed run, not ${to}.`);
    if (details.result !== undefined && to !== "succeeded" && to !== "failed") throw new Error(`A result belongs only to a finished run, not ${to}.`);
    if (details.interruptReason !== undefined && to !== "interrupted") throw new Error(`An interrupt reason belongs only to an interrupted run, not ${to}.`);
    return inTransaction(db, () => {
      const run = mustGet(id);
      if (!MOVES[run.status].includes(to)) throw new Error(`Run ${id} cannot move from ${run.status} to ${to}.`);
      const at = now();
      db.prepare(`UPDATE runs SET status = ?, wait_kind = ?, failure_class = coalesce(?, failure_class),
        result_json = coalesce(?, result_json), interrupt_reason = ?, boot_id = ?, updated_at = ? WHERE id = ?`).run(
        to, details.waitKind ?? null, details.failureClass ?? null,
        details.result === undefined ? null : JSON.stringify(details.result), details.interruptReason ?? null, bootId, at, id,
      );
      writeTransition(id, run.status, to, details.reason ?? null, at);
      // A run that stops waiting, however it does, needs no resume (P2-10).
      if (run.status === "waiting") db.prepare("UPDATE timers SET state = 'cancelled' WHERE kind = 'run_resume' AND ref = ? AND state = 'pending'").run(id);
      // A run that leaves queued, however it does, leaves the capacity
      // queue (P2-12).
      if (run.status === "queued") db.prepare("DELETE FROM run_queue WHERE entry_kind = 'run' AND ref = ?").run(id);
      if (run.status === "running") segments.end(id, to === "interrupted" ? "interrupted" : "ended", to);
      // A run that waited before its first turn (on a lease) starts its
      // initial turn; a run that waited after a turn resumes.
      if (to === "running") segments.begin(run, run.status === "waiting" && segments.list(id).length > 0 ? "resume" : "initial");
      const moved = announce(id);
      if (MOVES[to].length === 0) options.ended?.(moved);
      if (run.status === "running" || to === "running") options.turned?.(moved);
      return moved;
    });
  }

  /** The run a new one redoes, which must have ended. */
  function endedPrevious(previousId: string): Run {
    const previous = mustGet(previousId);
    if (UNFINISHED.includes(previous.status)) throw new Error(`Run ${previousId} is still ${previous.status}; end it before starting a run on another selection.`);
    return previous;
  }

  /** The states that say the run changed the checks it started with: its
   * result's, then its latest merge's. */
  function unsettledStates(run: Pick<Run, "id" | "result" | "workspaceId">): CheckState[] {
    const own = (run.result as { checkState?: CheckState } | null)?.checkState ?? null;
    // A merge keeps a round for the run in the integration workspace.
    const merge = db.prepare("SELECT state_json FROM check_rounds WHERE run_id = ? AND workspace_id IS NOT ? ORDER BY rowid DESC LIMIT 1").get(run.id, run.workspaceId) as { state_json: string } | undefined;
    const merged = merge ? JSON.parse(merge.state_json) as CheckState : null;
    return [own, merged].filter((state): state is CheckState => changedChecks(state) !== null);
  }

  /** The lead said that the tests it has to judge now are right: these, on
   * this commit (review-chain.ts leadApproves). */
  function leadSaid(run: Run): boolean {
    const judged = run.leadRead === "approved" ? store.leadJudges(run) : null;
    return judged !== null && db.prepare("SELECT 1 FROM review_answers WHERE finding_id IS NULL AND kind = 'accepted' AND run_id = ? AND evidence = ? LIMIT 1").get(run.id, judgedTests(run, judged)) !== undefined;
  }

  const store: RunStore = {
    segments,
    checkRounds,
    create(input) {
      if (!input.previousRunId) return insert(input, null);
      return inTransaction(db, () => {
        const previous = endedPrevious(input.previousRunId!);
        return insert(input, previous.id, previous.rootRunId);
      });
    },
    get,
    list(filter) {
      const clauses: string[] = [];
      const values: string[] = [];
      const columns: Record<keyof RunFilter, string> = { rootRunId: "root_run_id", parentRunId: "parent_run_id", botId: "bot_id", roleId: "role_id", status: "status", threadId: "thread_id", kind: "kind", workspaceId: "workspace_id", reviewGroupId: "review_group_id" };
      for (const [key, column] of Object.entries(columns) as [keyof RunFilter, string][]) {
        const value = filter[key];
        if (value === undefined) continue;
        clauses.push(`${column} = ?`);
        values.push(value);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      return (db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at, id`).all(...values) as unknown as RunRow[]).map(toRun);
    },
    transition: (id, to, details) => written(transition(id, to, details)),
    liveOnSession,
    runningSessions(botId) {
      const rows = db.prepare("SELECT DISTINCT coalesce(session_key, thread_id, id) AS session FROM runs WHERE bot_id = ? AND status = 'running' ORDER BY session")
        .all(botId) as { session: string }[];
      return rows.map((row) => row.session);
    },
    liveRunFor(threadId, botId) {
      const row = db.prepare("SELECT * FROM runs WHERE thread_id = ? AND bot_id = ? AND status IN ('running', 'waiting') ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(threadId, botId) as RunRow | undefined;
      return row ? toRun(row) : null;
    },
    recordActual(id, actual, identity) {
      if ((actual.actualSource === "unknown") !== (actual.actualModel === null)) {
        throw new Error("An actual model is stored only with an engine source, and unknown only without one.");
      }
      return written(inTransaction(db, () => {
        const run = mustGet(id);
        if (run.status !== "running" && run.status !== "waiting") throw new Error(`Run ${id} is ${run.status}; only a live run records the model it runs on.`);
        db.prepare("UPDATE runs SET actual_model = ?, actual_source = ?, model_identity_json = ?, updated_at = ? WHERE id = ?").run(actual.actualModel, actual.actualSource, identity ? JSON.stringify(identity) : null, now(), id);
        segments.noteActual(id, actual, identity);
        return announce(id);
      }));
    },
    transitions(id) {
      return (db.prepare("SELECT * FROM run_transitions WHERE run_id = ? ORDER BY id").all(id) as unknown as TransitionRow[]).map((row) => ({
        id: Number(row.id),
        runId: row.run_id,
        fromStatus: row.from_status,
        toStatus: row.to_status,
        reason: row.reason,
        at: Number(row.at),
        bootId: row.boot_id,
      }));
    },
    retryWith(previousId, next) {
      return inTransaction(db, () => {
        const previous = endedPrevious(previousId);
        if (next.unassigned && (next.threadId !== undefined || next.sessionKey !== undefined)) throw new Error("A run that waits for a bot has no thread or session yet.");
        const threadId = next.unassigned ? null : next.threadId ?? previous.threadId;
        // A run that was its own session hands its successor a session of
        // its own, never the ended run's id.
        const ownSession = !next.unassigned && next.sessionKey === undefined && previous.sessionKey === previous.id;
        const sessionKey = next.unassigned ? null : next.sessionKey ?? (ownSession ? null : previous.sessionKey);
        return insert({
          kind: previous.kind,
          requested: next.requested,
          selectionSource: next.selectionSource,
          ...(previous.parentRunId ? { parentRunId: previous.parentRunId } : {}),
          // One that waits for a role's bot has none until it starts.
          ...(previous.botId && !(next.unassigned && previous.roleId) ? { botId: previous.botId } : {}),
          ...(previous.roleId ? { roleId: previous.roleId } : {}),
          ...(threadId ? { threadId } : {}),
          ...(sessionKey ? { sessionKey } : {}),
          ...(ownSession ? { ownSession: true } : {}),
          ...(next.routeDecisionId ? { routeDecisionId: next.routeDecisionId } : {}),
          ...(next.reason ? { reason: next.reason } : {}),
          // A redo is the same work: it writes in the same workspace.
          ...(previous.workspaceId ? { workspaceId: previous.workspaceId } : {}),
          // The new run answers the same requester.
          ...(previous.requester ? { requester: previous.requester } : {}),
          // The same work carries the same risk.
          risk: previous.risk,
          // And the same brief.
          ...(previous.brief ? { brief: previous.brief } : {}),
        }, previous.id, previous.rootRunId, previous.roleVersion);
      });
    },
    audience: audienceOf,
    project: projectOf,
    projectsOf(ids) {
      if (!ids.length) return new Map();
      const rows = db.prepare(`SELECT r.id AS run_id, ${RUN_PROJECT_SQL} AS project FROM runs r WHERE r.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(ids)) as Array<{ run_id: string; project: string | null }>;
      return new Map(rows.filter((row) => row.project !== null).map((row) => [row.run_id, row.project!]));
    },
    threadDelegations(threadIds) {
      if (!threadIds.length) return new Map();
      const rows = db.prepare(`SELECT r.thread_id AS thread_id, r.id AS id, ${RUN_PROJECT_SQL} AS project FROM runs r
        WHERE r.kind = 'delegation' AND r.thread_id IN (SELECT value FROM json_each(?)) ORDER BY r.created_at, r.id`)
        .all(JSON.stringify(threadIds)) as Array<{ thread_id: string; id: string; project: string | null }>;
      return new Map(rows.map((row) => [row.thread_id, { runId: row.id, project: row.project }]));
    },
    threadRunProjects(threadId) {
      const rows = db.prepare(`SELECT ${RUN_PROJECT_SQL} AS project, r.status AS status, r.requester_turn_id AS asked_in,
        (${RUN_PROJECT_SQL}) IN (SELECT p.id FROM projects p) AS registered,
        EXISTS (SELECT 1 FROM run_transitions t WHERE t.run_id = r.id AND t.to_status = 'running') AS started
        FROM runs r WHERE r.requester_thread_id = ? ORDER BY r.created_at, r.rowid`)
        .all(threadId) as Array<{ project: string | null; status: RunStatus; started: number; registered: number | null; asked_in: string | null }>;
      return rows.map((row) => ({
        project: row.project, registered: Number(row.registered) === 1, status: row.status, started: Number(row.started) === 1, askedIn: row.asked_in,
      }));
    },
    raiseRisk(id, risk) {
      checkRisk(risk);
      if (risk.source !== "area" && risk.source !== "checks") throw new Error("Only a risk area or a change of its own checks raises a run's risk after it was created.");
      return inTransaction(db, () => {
        const run = mustGet(id);
        if (!riskAbove(risk.level, run.risk.level)) return run;
        db.prepare("UPDATE runs SET risk = ?, risk_source = ?, risk_reason = ?, risk_raised_at = ?, risk_area = ?, updated_at = ? WHERE id = ?")
          .run(risk.level, storedRisk(risk).source, risk.reason, risk.raisedAt, storedRisk(risk).area, now(), id);
        return announce(id);
      });
    },
    atomic: (work) => inTransaction(db, work),
    setLeadRead(id, state) {
      inTransaction(db, () => {
        db.prepare("UPDATE runs SET lead_read = ?, updated_at = ? WHERE id = ?").run(state, now(), id);
        announce(id);
      });
    },
    recordSample(id, sample) {
      if (!Number.isFinite(sample.rate) || sample.rate < 0 || sample.rate > 1) throw new Error("A sampling rate is a share from 0 to 1.");
      return inTransaction(db, () => {
        const run = mustGet(id);
        if (run.sample) return run.sample;
        db.prepare("UPDATE runs SET sample_rate = ?, sampled = ?, updated_at = ? WHERE id = ?").run(sample.rate, sample.sampled ? 1 : 0, now(), id);
        return announce(id).sample!;
      });
    },
    markWrong(id, reason) {
      return inTransaction(db, () => {
        mustGet(id);
        const text = reason === null ? null : reason.trim().slice(0, 500);
        if (text === "") throw new Error("Marking a result wrong needs a reason.");
        db.prepare("UPDATE runs SET wrong_reason = ?, wrong_at = ?, updated_at = ? WHERE id = ?").run(text, text === null ? null : now(), now(), id);
        return announce(id);
      });
    },
    reviewedByAnother: (run) => reviewedByAnother(db, store, run) || leadSaid(run),
    leadJudges(run) {
      if ((run.leadRead !== "due" && run.leadRead !== "approved") || run.markedWrong !== null) return null;
      const states = unsettledStates(run);
      const own = states.map((state) => unsettledOwnChecks(state)!);
      if (!own.length || !own.every(seenInChange)) return null;
      const files = [...new Map(own.flatMap((one) => one.files).map((file) => [file.path, file])).values()];
      return { failed: states.some((state) => state.kind === "start_checks_failed"), ownChecks: { count: files.length, files } };
    },
    changedChecks: (run) => changedChecks(unsettledStates(run)[0]),
    noteMerged(id, into) {
      db.prepare("UPDATE runs SET merged_at = ?, merged_into = ? WHERE id = ?").run(into === null ? null : now(), into, id);
    },
    mergeOf(id) {
      const row = db.prepare("SELECT merged_into FROM runs WHERE id = ? AND merged_at IS NOT NULL").get(id) as { merged_into: string | null } | undefined;
      return row ? { into: row.merged_into } : null;
    },
    withChangedChecks() {
      const unsettled = (state: string) => `json_extract(${state}.ownChecks') IS NOT NULL AND json_extract(${state}.kind') IS NOT 'passed'`;
      return ended(`r.kind = 'delegation' AND r.status = 'succeeded' AND r.merged_at IS NULL AND (${unsettled("r.result_json, '$.checkState")}
        OR r.id IN (SELECT c.run_id FROM check_rounds c WHERE c.workspace_id IS NOT r.workspace_id AND ${unsettled("c.state_json, '$")}))`);
    },
    setReviewState(ids, state) {
      if (!REVIEW_STATES.includes(state)) throw new Error(`There is no review state ${state}.`);
      inTransaction(db, () => {
        const update = db.prepare("UPDATE runs SET review_state = ?, updated_at = ? WHERE id = ?");
        for (const id of ids) {
          mustGet(id);
          update.run(state, now(), id);
          announce(id);
        }
      });
    },
    deferReview(id) {
      return inTransaction(db, () => {
        const run = mustGet(id);
        if (run.reviewGroupId === null) throw new Error(`Run ${id} is in no review group; only a grouped run's review is deferred.`);
        db.prepare("UPDATE runs SET review_deferred_at = coalesce(review_deferred_at, ?), updated_at = ? WHERE id = ?").run(now(), now(), id);
        return announce(id);
      });
    },
    markCancel(id, by) {
      return inTransaction(db, () => {
        mustGet(id);
        db.prepare("UPDATE runs SET cancel_requested_at = ?, cancel_requested_by = ? WHERE id = ? AND cancel_requested_at IS NULL").run(now(), by, id);
        return mustGet(id);
      });
    },
    reroot(id) {
      inTransaction(db, () => {
        db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT r.id FROM runs r JOIN tree ON r.parent_run_id = tree.id)
          UPDATE runs SET root_run_id = ? WHERE id IN (SELECT id FROM tree)`).run(id, id);
      });
    },
    children(id) {
      return (db.prepare("SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at, id").all(id) as unknown as RunRow[]).map(toRun);
    },
    liveAskedFrom({ botId, threadId }) {
      // A run with a parent is reached through it, by its own rule. An ended
      // run whose review chain still goes (a run of its root unfinished, or
      // its review pending) is live too (0082).
      const rows = db.prepare(`SELECT * FROM runs r WHERE r.requester_thread_id = ? AND (? IS NULL OR r.requester_bot_id = ?) AND r.parent_run_id IS NULL
        AND (r.status IN (${UNFINISHED_SQL}) OR r.review_state = 'pending'
          OR EXISTS (SELECT 1 FROM runs d WHERE d.root_run_id = r.root_run_id AND d.id != r.id AND d.status IN (${UNFINISHED_SQL})))
        ORDER BY r.created_at, r.id`)
        .all(threadId, botId ?? null, botId ?? null) as unknown as RunRow[];
      return rows.map(toRun);
    },
    jobsAskedFrom(threadId, limit) {
      const rows = db.prepare(`SELECT r.bot_id AS bot_id, r.thread_id AS thread_id, r.created_at AS created_at FROM runs r
        WHERE r.requester_thread_id = ? AND r.kind = 'delegation' AND r.parent_run_id IS NULL AND r.bot_id IS NOT NULL AND r.thread_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM runs d WHERE d.previous_run_id = r.id AND d.parent_run_id IS NULL AND d.thread_id IS NOT NULL)
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`).all(threadId, limit) as Array<{ bot_id: string; thread_id: string; created_at: number }>;
      return rows.map((row) => ({ botId: row.bot_id, threadId: row.thread_id, at: Number(row.created_at) }));
    },
    ended: (run) => !UNFINISHED.includes(run.status),
    anyActive: () => db.prepare("SELECT 1 FROM runs WHERE status IN ('running', 'queued') LIMIT 1").get() !== undefined,
    assign(id, { botId, threadId, sessionKey }) {
      return inTransaction(db, () => {
        const run = mustGet(id);
        if (run.status !== "queued") throw new Error(`Run ${id} is ${run.status}; only a queued run gets its bot and thread.`);
        if (run.threadId !== null) throw new Error(`Run ${id} already has thread ${run.threadId}.`);
        if (run.botId !== null && run.botId !== botId) throw new Error(`Run ${id} waits on ${run.botId}, not ${botId}.`);
        const holder = liveOnSession(sessionKey);
        if (holder) throw new Error(`Session ${sessionKey} already has live run ${holder.id} (${holder.status}); a session holds one live run at a time.`);
        db.prepare("UPDATE runs SET bot_id = ?, thread_id = ?, session_key = ?, updated_at = ? WHERE id = ?").run(botId, threadId, sessionKey, now(), id);
        return mustGet(id);
      });
    },
    recordResult(id, result) {
      return inTransaction(db, () => {
        const run = mustGet(id);
        if (run.status !== "running") throw new Error(`Run ${id} is ${run.status}; only a running run records its worker's result.`);
        db.prepare("UPDATE runs SET result_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(result), now(), id);
        return announce(id);
      });
    },
    askedBy(botId, filter = {}) {
      const clauses = [ASKED_BY_SQL];
      const values: (string | number)[] = [botId, botId];
      if (filter.project) {
        clauses.push(`${RUN_PROJECT_SQL} = ?`);
        values.push(filter.project);
      }
      if (filter.rootRunId) {
        clauses.push("r.root_run_id = ?");
        values.push(filter.rootRunId);
      }
      if (filter.status) {
        clauses.push("r.status = ?");
        values.push(filter.status);
      }
      if (filter.since !== undefined) {
        clauses.push("r.created_at >= ?");
        values.push(filter.since);
      }
      return (db.prepare(`SELECT r.* FROM runs r WHERE ${clauses.join(" AND ")} ORDER BY r.created_at, r.id`).all(...values) as unknown as RunRow[]).map(toRun);
    },
    askedByProjects(botId) {
      const rows = db.prepare(`SELECT ${RUN_PROJECT_SQL} AS project, count(*) AS runs FROM runs r WHERE ${ASKED_BY_SQL} GROUP BY 1`)
        .all(botId, botId) as Array<{ project: string | null; runs: number }>;
      return new Map(rows.map((row) => [row.project, Number(row.runs)]));
    },
    endedRoots(statuses, since) {
      if (!statuses.length) return [];
      if (statuses.some((status) => UNFINISHED.includes(status))) throw new Error(`Only an ended status is asked for, not ${statuses.join(", ")}.`);
      return ended(`r.parent_run_id IS NULL AND r.status IN (${statuses.map(() => "?").join(", ")}) AND r.updated_at >= ?`, ...statuses, since);
    },
    leftByEarlierBoots() {
      const marks = CUT_BY_RESTART.map(() => "?").join(", ");
      return (db.prepare(`SELECT * FROM runs WHERE status IN (${marks}) AND boot_id != ? ORDER BY created_at, id`).all(...CUT_BY_RESTART, bootId) as unknown as RunRow[]).map(toRun);
    },
  };
  return store;
}
