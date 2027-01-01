// The `delegate` tool's routing half (P1-08). A lead hands a slice of work to
// a named teammate on a selection it chose from the model pool; the harness
// opens a fresh thread frozen on that selection (a fresh engine session, with
// today's thread-keyed drivers), records a run, and when the worker's turn
// ends returns a short structured result stamped with what the harness knows:
// run id, requested and actual model, tokens and duration.
//
// What lives here: reading the tool's input, checking the selection against
// the pool, the worker's brief, the worker's submit_result, and the run's
// lifecycle (queued at delegate, running at dispatch, finished at settle).
// What stays in runtime.ts: the thread itself and the handoff queue, which
// are shared with start_thread.
//
// Routing (P1-14): a run for a role (the one named, or the one role the
// named bot serves) is routed by the router at the level the lead says the
// work is (`difficulty`): the first candidate when the lead gives no
// selection, else its pick with a reason.
// A run for a bot that serves no role needs an explicit in-pool selection,
// as in P1-08. A run for a role alone goes to a bot Hattera picks
// (role-target.ts, P1-15).
import { classifyError } from "../drivers/retry.ts";
import { QUOTE_RULE } from "./brief-quote.ts";
import { decisionLines, FOR_LEAD, newlySettled, sentDecisions, type Decision, type ForLead } from "./decisions.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { isLevel, type Level, type PoolEntry, type PoolKey, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import { isEffortLevel, type ModelSelection } from "../../shared/wire.ts";
import {
  avoidedBy, CHECKS_FAILED_CLASS, continuationNote, ENGINE_STARTUP_CLASS, failureAction, NEEDS_YES_CLASS, OWNER_LEVEL_CLASS, NO_CANDIDATE_CLASS, reportHint, rerouteDecision, rerouteReason, resumeNote,
  WORKER_FAILURE_CLASSES, type FailureAction, type ReportReason,
} from "./failures.ts";
import { accountLetters, leadLabel, policyFor, refusalText, requesterVendorOf, resolvePick, roleNeeded, selectionSourceOf, type PickInput } from "./lead-routing.ts";
import type { ModelChangeLedger } from "./model-changes.ts";
import type { Headroom } from "./quota.ts";
import type { RouteDecision, RouteDecisionStore } from "./route-decisions.ts";
import { placeName } from "./levels.ts";
import { asRatedNow, asOwnerSaid, asSaidBefore, type WorkSoFar } from "./work-so-far.ts";
import { GENERAL_ROLE } from "./roles.ts";
import { checkOf, decide, levelOf, type DecideRequest, type RelatedRun, type RouteConstraints, type RouteDecisionDraft, type RouteProfile, type RouterWorld } from "./router.ts";
import { deliveredWork } from "./assurance.ts";
import { decideOnceReset, holdable } from "./hold.ts";
import { SCRIPT_NOTE } from "../lead-review/script-note.ts";
import { handoverText } from "../job-threads.ts";
import { PARENT_CANCELLED } from "./cancel.ts";
import { parseRiskAsk, riskLine, type Risk, type RunRisk } from "./risk.ts";
import type { InterruptReason, OnParentCancel, Requester, RequestedSelection, ReviewState, Run, RunStore, SelectionSource } from "./runs.ts";
import type { CheckState } from "../../shared/check-state.ts";
import type { RunCheckStates } from "../workspaces/check-gate.ts";
import { checkStateLine } from "../workspaces/check-state.ts";
import { entryOf, whyNotUsable } from "./usable.ts";
import { parseWorkspaceAsk, stampLine, type WorkspaceAsk, type WorkspaceStamp } from "../workspaces/delegated.ts";

/** The harness enforces this; the model is told, not trusted. */
export const RESULT_SUMMARY_LIMIT = 1_500;
const MAX_ALTERNATIVES = 5;
const MAX_TITLE = 80;
const MAX_BRIEF_FIELD = 8_000;
const MAX_LIST = 20;
const MAX_LIST_ITEM = 300;
/** A review group's label (0083). */
export const REVIEW_GROUP = /^[A-Za-z0-9][\w.-]{0,39}$/;

export const RESULT_STATUSES = ["done", "partial", "blocked", "too_big", "failed"] as const;
export type SubmittedStatus = (typeof RESULT_STATUSES)[number];

export interface DelegateBrief {
  goal: string;
  scopeIn?: string;
  scopeOut?: string;
  files?: string[];
  doneCheck: string;
  /** What the request left open and the lead settled (decisions.ts), as
   * binding for the checker as for the worker. The tools ask for it with
   * every hand-off; absent when nothing was open. */
  decisions?: Decision[];
  /** Facts from the lead's memory the run should know, by id (`f:12`, or a
   * short id of the lead's session such as `f3`), never by text (knowledge
   * R7): the run's envelope turns them into text under its own audience. */
  facts?: string[];
}

export interface DelegateRequest {
  toBotId?: string;
  role?: string;
  title: string;
  brief: DelegateBrief;
  /** The project the slice works on, for a role's project memory
   * (knowledge K-09's `project:{project}` scopes, K-12). */
  project?: string;
  /** A candidate id from route_preview, or an instance and model. */
  selection?: PickInput;
  /** How costly a mistake in the work would be (risk.ts): the lead's own
   * level, with `riskReason` for low and high. The run's effective risk
   * may be higher (a declared area, a redo's floor). It decides how
   * strongly the work is checked, and high-risk work starts at hard at
   * least. The old `high_risk: true` arrives here as `high`. */
  risk?: Risk;
  riskReason?: string;
  /** How hard the lead says the work is, and why in one sentence. Absent:
   * nobody said, which counts as normal. */
  difficulty?: Level;
  difficultyReason?: string;
  effort?: string;
  reason?: string;
  /** The failed run this one redoes (P1-16): a re-delegation after the
   * worker reported failed, too_big or blocked. */
  previousRun?: string;
  /** Another role's run on the same slice, for the role's diversity rules. */
  relatedRun?: string;
  /** This run fixes a defect found in the delivered run `relatedRun` names
   * (0084): the routing report counts that run as escaped. Refused without
   * relatedRun. */
  fixesRelated?: true;
  /** Where the run works (P2-20): a slice, review or integration workspace,
   * or an existing one. Without it the run works where its bot does, and
   * its result says "not isolated". */
  workspace?: WorkspaceAsk;
  /** What the run does when the lead's request is stopped (P2-13): it is
   * cancelled (the default), or `detach` keeps it running. */
  onParentCancel?: "cancel" | "detach";
  /** `each`: the run's end wakes the lead even while its other runs are
   * still going. Left out (`all`, the default), a done result waits for the
   * last of them (holdsLeadWake). A reviewed run wakes it at its review
   * chain's end, not at its own (review-chain.ts). */
  wake?: "each";
  /** A review group (0083): a short label the lead chooses for slices whose
   * reviews wait for one review of their integration (request_review). A
   * high-risk slice is still reviewed at its own end. */
  reviewGroup?: string;
  /** Hattera's own, never the lead's: the run is a step of a review chain
   * (review-chain.ts). `text` is the generated review bundle, or the
   * findings a rework answers; the worker's submit_result takes the step's
   * fields. */
  chain?: ChainBriefing;
}

/** What a review chain's step adds to the brief. */
export interface ChainBriefing {
  step: ChainStep;
  text: string;
}
export type ChainStep = "review" | "rework";

export const FINDING_SEVERITIES = ["blocking", "minor"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** One finding of a review, as its worker submitted it. */
export interface SubmittedFinding {
  severity: FindingSeverity;
  text: string;
  /** What shows it: a path and line, a test, a trace, a quote. */
  evidence: string;
  /** An earlier finding (its id) this one says still holds. */
  repeats?: string;
  /** Why the lead has to decide on it, not the worker (FOR_LEAD). */
  forLead?: ForLead;
  /** The brief line the finding says the work violates, quoted, or null
   * when the reviewer said `none` (A1). Required in submit_result; review
   * chains verify the quote against the brief (brief-quote.ts). A result
   * stored before A1 has no such field. */
  breaks?: string | null;
}

/** A review's answer that a known break of the brief no longer holds (A1):
 * a verified break is never fixed by being left out, only by this answer,
 * with its evidence, or it is repeated as a finding. */
export interface BreakFixed {
  findingId: string;
  evidence: string;
}

/** What a finding that breaks no brief line gives as its `breaks`. */
export const BREAKS_NONE = "none";

/** A rework's answer to one finding. */
export interface FindingResponse {
  findingId: string;
  response: "fixed" | "disputed";
  /** Required for a dispute: a test, a trace or a quote that shows the
   * finding is wrong. */
  evidence: string;
}

/** What Hattera itself made of a worker that ended without submit_result
 * but left commits in a writing workspace (unstructured.ts, C12):
 * no check of the component's failed on its committed head. Never a
 * worker's own status: submit_result refuses it. */
export const DONE_UNVERIFIED = "done_unverified";

export interface DelegatedResult {
  /** `unstructured`: the worker ended without submit_result.
   * `done_unverified`: such a worker left commits in a writing workspace and
   * no check of the component's failed there (`checkState` says what ran):
   * Hattera took it as done without the worker's word, and its review applies as for done. */
  status: SubmittedStatus | "unstructured" | typeof DONE_UNVERIFIED;
  summary: string;
  /** The summary was longer than RESULT_SUMMARY_LIMIT and was cut. */
  truncated?: true;
  artifacts: string[];
  openQuestions: string[];
  proposedSplit: { title: string; goal: string }[];
  /** Stamped by the harness, never the model (P2-22): the project's tests
   * Hattera ran in the run's workspace before it took "done". */
  checks?: { kind: string; passed: boolean | null; evidenceId: string; sha: string | null }[];
  /** Stamped by the harness, never the model: how a writing run's result
   * was checked (check-state.ts). Set as the result is taken, whichever way
   * that is. A result from before states were kept has none, nor has a
   * run's that writes nothing (a review). */
  checkState?: CheckState;
  /** Stamped by the harness: Hattera took a result without the worker's
   * word (done_unverified) and the component has no test command in use, so
   * nothing was checked (C12). `checkState` says why. */
  noChecks?: true;
  /** Stamped by the harness, never the model (P2-20): the workspace, the
   * commit the run left and its change against the merge base. */
  workspace?: WorkspaceStamp;
  /** A review run's verdict and findings (review-chain.ts). */
  review?: { verdict: "approve" | "changes"; findings: SubmittedFinding[]; breaksFixed?: BreakFixed[] };
  /** Stamped by the harness, never the model (A4): files a review run's
   * tools changed in its throwaway checkout against the reviewed commit
   * (at most CHECKOUT_CHANGED_LIMIT). The verdict still stands; the chain
   * report names them, and the checkout is discarded at the review's end. */
  checkoutChanged?: string[];
  /** A rework run's answers to the findings it was given. */
  findingResponses?: FindingResponse[];
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function list(value: unknown, field: string): Parsed<string[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX_LIST || value.some((item) => typeof item !== "string" || !item.trim() || item.length > MAX_LIST_ITEM)) {
    return { ok: false, error: `${field} must be a list of at most ${MAX_LIST} non-empty strings of at most ${MAX_LIST_ITEM} characters` };
  }
  return { ok: true, value: value.map((item: string) => item.trim()) };
}

/** A fix mark with no run to fix (delegate and room asks). */
export const FIX_NEEDS_RELATED = "fixes_related marks this work as the fix of a defect in a delivered run: name that run in related_run";

/** Why `related` cannot be the run a fix mark names: a fix answers a
 * defect found after delivery, so the run must have delivered work. Null
 * when it may. */
export function fixTargetRefusal(runId: string, related: Pick<Run, "kind" | "status" | "result"> | null): string | null {
  if (!related || related.kind !== "delegation") return `There is no delegated run ${runId} to fix; related_run takes the run id from a delegated run's result.`;
  if (related.status !== "succeeded" || !deliveredWork((related.result ?? null) as DelegatedResult | null)) {
    return `Run ${runId} delivered no work (${related.status}), so there is no delivered defect to fix; leave fixes_related out, or redo it with previous_run.`;
  }
  return null;
}

/** How hard the work was said to be. A missing word, or one that is no level,
 * is "nobody said" and never a refusal. */
export function difficultyOf(raw: Record<string, unknown>): Pick<DelegateRequest, "difficulty" | "difficultyReason"> {
  if (!isLevel(raw.difficulty)) return {};
  const why = text(raw.difficultyReason).slice(0, MAX_LIST_ITEM);
  return { difficulty: raw.difficulty, ...(why ? { difficultyReason: why } : {}) };
}

/** The internal route's body (camelCase, as agents-call.ts sends it). */
export function parseDelegateRequest(body: unknown): Parsed<DelegateRequest> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const title = text(raw.title);
  if (!title) return { ok: false, error: "title is required" };
  if (title.length > MAX_TITLE || /[\r\n]/.test(title)) return { ok: false, error: `title must be one line of at most ${MAX_TITLE} characters` };
  const briefRaw = raw.brief as Record<string, unknown> | undefined;
  if (!briefRaw || typeof briefRaw !== "object" || Array.isArray(briefRaw)) return { ok: false, error: "brief is required: goal and done_check, with scope and files when they help" };
  const goal = text(briefRaw.goal);
  const doneCheck = text(briefRaw.doneCheck);
  if (!goal || !doneCheck) return { ok: false, error: "brief needs a goal and a done_check" };
  const scopeIn = text(briefRaw.scopeIn);
  const scopeOut = text(briefRaw.scopeOut);
  if ([goal, doneCheck, scopeIn, scopeOut].some((field) => field.length > MAX_BRIEF_FIELD)) return { ok: false, error: `each brief field is at most ${MAX_BRIEF_FIELD} characters` };
  const files = list(briefRaw.files, "brief.files");
  if (!files.ok) return files;
  const facts = list(briefRaw.facts, "brief.facts");
  if (!facts.ok) return facts;
  if (facts.value.some((ref) => !/^f:?[1-9]\d*$/.test(ref))) return { ok: false, error: "brief.facts names facts by id only, such as f:12 or f3" };
  const decisions = sentDecisions(briefRaw.decisions);
  if (!decisions.ok) return decisions;
  // A registered project's id or name; delegate resolves it to the id
  // (run-project.ts resolveProject).
  const project = text(raw.project);
  if (project.length > MAX_TITLE || /[\r\n]/.test(project)) return { ok: false, error: `project is one registered project's id or name, one line of at most ${MAX_TITLE} characters` };
  let selection: DelegateRequest["selection"];
  if (raw.selection !== undefined) {
    const sel = raw.selection as Record<string, unknown>;
    const id = text(sel?.id);
    const instanceId = text(sel?.instanceId);
    const model = text(sel?.model);
    if (!id && (!instanceId || !model)) return { ok: false, error: "selection needs a candidate id from route_preview, or instance_id and model" };
    const variant = text(sel.variant);
    selection = id ? { id } : { instanceId, model, ...(variant ? { variant } : {}) };
  }
  const risk = parseRiskAsk(raw);
  if (!risk.ok) return risk;
  const workspace = parseWorkspaceAsk(raw.workspace);
  if (!workspace.ok) return workspace;
  if (raw.onParentCancel !== undefined && raw.onParentCancel !== "cancel" && raw.onParentCancel !== "detach") {
    return { ok: false, error: "on_parent_cancel is cancel (the default: the run stops when your request is stopped) or detach (it keeps running)" };
  }
  if (raw.wake !== undefined && raw.wake !== "each" && raw.wake !== "all") {
    return { ok: false, error: "wake is all (the default: a done result waits until your other runs end) or each (this run's end wakes you at once)" };
  }
  if (raw.fixesRelated !== undefined && typeof raw.fixesRelated !== "boolean") return { ok: false, error: "fixes_related is true or false" };
  if (raw.fixesRelated === true && !text(raw.relatedRun)) {
    return { ok: false, error: FIX_NEEDS_RELATED };
  }
  const reviewGroup = text(raw.reviewGroup);
  if (raw.reviewGroup !== undefined && !REVIEW_GROUP.test(reviewGroup)) {
    return { ok: false, error: "review_group is a short label of your own: 1 to 40 letters, digits, dots, dashes or underscores, starting with a letter or digit" };
  }
  const optional = (key: string) => (text(raw[key]) ? { [key]: text(raw[key]) } : {});
  return {
    ok: true,
    value: {
      title,
      brief: { goal, doneCheck, ...(scopeIn ? { scopeIn } : {}), ...(scopeOut ? { scopeOut } : {}), ...(files.value.length ? { files: files.value } : {}),
        ...(decisions.value.length ? { decisions: decisions.value } : {}), ...(facts.value.length ? { facts: [...new Set(facts.value)] } : {}) },
      ...(project ? { project } : {}),
      ...(selection ? { selection } : {}),
      ...(text(raw.toBotId) ? { toBotId: text(raw.toBotId) } : {}),
      ...optional("role"),
      ...(risk.value ? { risk: risk.value.risk, ...(risk.value.reason ? { riskReason: risk.value.reason } : {}) } : {}),
      ...difficultyOf(raw),
      ...optional("effort"),
      ...optional("reason"),
      ...optional("previousRun"),
      ...optional("relatedRun"),
      ...(raw.fixesRelated === true ? { fixesRelated: true as const } : {}),
      ...(workspace.value ? { workspace: workspace.value } : {}),
      ...(raw.onParentCancel === "detach" ? { onParentCancel: "detach" as const } : {}),
      ...(raw.wake === "each" ? { wake: "each" as const } : {}),
      ...(reviewGroup ? { reviewGroup } : {}),
    },
  };
}

/** Whether a delegated run's end leaves its lead asleep. The lead is woken
 * for each ended run, and a split task ended its slices seconds apart: the
 * lead woke to say "the first part is done" and slept again, on its own
 * expensive model. So a result that needs no decision (the run succeeded,
 * its worker said done, and it asks nothing) is held while the lead's
 * thread has another run queued or running; that run's end wakes the lead
 * once, and it reads every result in its thread then. The result itself is
 * posted at once either way. A failure, a partial, blocked or too_big
 * result, open questions, or `wake: each` wake at once. Only queued and
 * running runs hold it: a run parked on quota, or paused by the owner, may
 * not end for hours. */
export function holdsLeadWake(run: Pick<Run, "status" | "result"> & { reviewState?: ReviewState }, wake: "each" | "all", othersGoing: readonly Pick<Run, "status">[]): boolean {
  if (wake === "each" || run.status !== "succeeded") return false;
  const result = run.result as DelegatedResult | null;
  if ((result?.status !== "done" && result?.status !== DONE_UNVERIFIED) || result.openQuestions.length > 0) return false;
  // A review that ended blocked or unreviewed asks for the lead's decision.
  if (run.reviewState === "blocked" || run.reviewState === "unreviewed") return false;
  return othersGoing.some((other) => other.status === "queued" || other.status === "running");
}

/** The brief a run keeps (0082): the lead's title and brief, never a
 * chain's generated text, which is rebuilt from records. */
export const briefOf = (request: Pick<DelegateRequest, "title" | "brief">) => ({ title: request.title, brief: request.brief });

/** What the selection check needs to know about the chosen engine. */
export interface EngineFacts {
  effortLevels: readonly string[] | null;
  /** Variants the catalog offers for the chosen model. */
  variants: readonly string[];
}

/** Up to five entries that can run now, the chosen account's first, by the
 * ids and letters the lead reads. */
function alternatives(pool: PoolResponse, instanceId: string | undefined): string {
  const letters = accountLetters(pool);
  const entryLine = (entry: PoolEntry) => `- ${leadLabel(entry)}, ${placeName(levelOf(pool.groups, entry))}, account ${letters.get(entry.instanceId) ?? "?"}`;
  const runnable = pool.entries.filter((entry) => whyNotUsable(entry) === null);
  const ordered = [...runnable.filter((entry) => entry.instanceId === instanceId), ...runnable.filter((entry) => entry.instanceId !== instanceId)];
  return ordered.length
    ? `Others that can run now:\n${ordered.slice(0, MAX_ALTERNATIVES).map(entryLine).join("\n")}`
    : "The pool has no entry that can run now.";
}

/** Who the run is for, before anything is created: a named teammate, or a
 * role for Hattera to pick a teammate for (P1-15). */
export function checkTarget(request: DelegateRequest): Parsed<{ botId: string } | { role: string }> {
  if (request.toBotId) return { ok: true, value: { botId: request.toBotId } };
  if (request.role) return { ok: true, value: { role: request.role } };
  return { ok: false, error: "Name the teammate with bot_id (from list_bots), or the role the run serves." };
}

const labelOf = (chosen: { instanceId: string; model: string; variant?: string }) => leadLabel({ instanceId: chosen.instanceId, model: chosen.model, variant: chosen.variant ?? "" });

type EngineFactsOf = (instanceId: string, model: string) => EngineFacts | null;

/** The frozen selection for a lead's pick outside any role, if the pool
 * allows it. `pool` is freshly synced. The lead reads a refusal, so entries
 * are named by id. */
export function checkSelection(chosen: { instanceId: string; model: string; variant?: string }, effort: string | undefined, pool: PoolResponse, facts: EngineFactsOf): Parsed<ModelSelection> {
  const entry = entryOf(pool, { instanceId: chosen.instanceId, model: chosen.model });
  const why = whyNotUsable(entry, { forLead: true }) ?? (entry?.auth?.value === "missing" ? "it needs a key or sign-in its engine does not have" : null);
  if (why !== null) return { ok: false, error: `${labelOf(chosen)} cannot be used: ${why}.\n${alternatives(pool, chosen.instanceId)}` };
  return freeze(chosen, effort, facts);
}

/** A pool key with the effort asked for, if the engine takes both. */
function freeze(chosen: { instanceId: string; model: string; variant?: string }, effort: string | undefined, facts: EngineFactsOf): Parsed<ModelSelection> {
  const engine = facts(chosen.instanceId, chosen.model);
  if (!engine) return { ok: false, error: `${labelOf(chosen)} cannot run now.` };
  if (chosen.variant && !engine.variants.includes(chosen.variant)) {
    return { ok: false, error: `${labelOf(chosen)} has no variant ${chosen.variant}${engine.variants.length ? `; it offers ${engine.variants.join(", ")}` : ""}.` };
  }
  if (effort !== undefined && (!isEffortLevel(effort) || !engine.effortLevels?.includes(effort))) {
    return { ok: false, error: `${labelOf(chosen)} does not take effort ${effort}${engine.effortLevels?.length ? `; it takes ${engine.effortLevels.join(", ")}` : ""}.` };
  }
  return {
    ok: true,
    value: {
      instanceId: chosen.instanceId,
      model: chosen.model,
      ...(chosen.variant ? { variant: chosen.variant } : {}),
      ...(effort !== undefined && isEffortLevel(effort) ? { effort } : {}),
    },
  };
}

/** What routing reads of a request: a delegate's, or a lead's room ask
 * (room-asks.ts), which has no title or brief. */
export type RouteRequest = Pick<DelegateRequest, "toBotId" | "role" | "selection" | "risk" | "difficulty" | "difficultyReason" | "effort" | "reason"> & {
  /** Something other than the model will judge the result (willBeJudged). */
  judged?: boolean;
  /** The open points its brief settles. */
  brief?: Pick<DelegateRequest["brief"], "decisions">;
};

/** How many open points count for how hard the work is. All of them, also when
 * the same work is sent again; of a follow-up that is a new piece of work only
 * those that are new. None for a first fix: the model that did the work does
 * it, and what is settled for that makes it clearer, not harder. */
function openPointsOf(request: RouteRequest, redo: Redo | undefined, checks: Pick<RouteConstraints, "fix" | "anew">): number {
  if (checks.fix) return 0;
  const settled = request.brief?.decisions;
  return (redo && (checks.anew || redo.soFar.stands) ? newlySettled(redo.run.brief?.brief.decisions, settled) : settled ?? []).length;
}

/** How a run's selection was made, with the router's decision. `roleId` is
 * null for a lead's pick outside any role, decided as the general role's. */
export interface RoutedSelection {
  selection: ModelSelection;
  source: SelectionSource;
  roleId: string | null;
  decision: RouteDecisionDraft | null;
}

/** A selection, or why there is none now. `held`: only usage limits stand in
 * the way, and this is what may run at `until` (hold.ts). */
export type RoutedOrHeld = { ok: true; value: RoutedSelection } | { ok: false; error: string; held?: RoutedSelection & { until: number } };

/** The lead asking, and the selection it runs on itself (for vendor
 * neutrality). */
export interface RouteRequesterInfo {
  botId: string;
  selection?: { instanceId: string; model: string };
  /** The accounts of the runs it handed out that have not ended, one for
   * each: the next one is shared over the others (router.ts). */
  alongside?: readonly string[];
}

/** A re-delegation of an ended run (P1-16), with what the checks of its work
 * say so far (work-so-far.ts), whatever its worker said. */
export interface Redo {
  run: Run;
  soFar: WorkSoFar;
}

/** The run a re-delegation names: a delegated run that has ended. */
export function checkRedo(previousRunId: string, runs: Pick<RunStore, "get">, soFar: (run: Run) => Redo["soFar"]): Parsed<Redo> {
  const run = runs.get(previousRunId);
  if (!run || run.kind !== "delegation") return { ok: false, error: `There is no delegated run ${previousRunId}; previous_run takes the run id from a delegated run's result.` };
  if (run.status === "queued" || run.status === "running" || run.status === "waiting") return { ok: false, error: `Run ${previousRunId} is still ${run.status}; delegate it again only after it ends.` };
  return { ok: true, value: { run, soFar: soFar(run) } };
}

/** The selection a delegated run is frozen on. A role (named, or the one
 * role the bot serves) routes through the router; otherwise the lead's
 * explicit pick is checked against the pool. Refusals are written for the
 * lead: entries by candidate id, no brand. `redo`: what the checks of
 * the same work said before. `related` is the
 * run the request's related_run names (lead-routing relatedRunOf).
 * `approvalMode` is the level the run will ask for (P2-23): the router keeps
 * it on engines that have it. */
export function routeSelection(request: RouteRequest, world: RouterWorld, roles: readonly RolePolicy[], requester: RouteRequesterInfo, facts: EngineFactsOf, redo?: Redo, related?: RelatedRun,
  approvalMode?: ApprovalMode): RoutedOrHeld {
  const policy = policyFor({ ...(request.role ? { role: request.role } : {}), ...(request.toBotId ? { botId: request.toBotId } : {}) }, roles);
  if (!policy.ok) return policy;
  let pick: PoolKey | undefined;
  if (request.selection) {
    const resolved = resolvePick(world.pool, request.selection);
    if (!resolved.ok) return resolved;
    pick = resolved.value;
  }
  // Work for a bot that serves no one role goes on as the general role's: the
  // levels and the risk hold for a model the lead names there too.
  const role = policy.value ?? roles.find((found) => found.roleId === GENERAL_ROLE);
  let named: ModelSelection | null = null;
  if (!policy.value) {
    if (!pick || !role) {
      return { ok: false, error: roleNeeded(request.toBotId ? { botId: request.toBotId } : {}, roles, "or pass a selection") };
    }
    const checked = checkSelection(pick, request.effort, world.pool, facts);
    if (!checked.ok) return checked;
    named = checked.value;
    // A variant is the engine's own; the entry stands for its model.
    const { instanceId, model, variant } = entryOf(world.pool, { instanceId: pick.instanceId, model: pick.model })!;
    pick = { instanceId, model, variant };
  }
  const { alongside } = requester;
  const { ownerLevel, said, ...checks } = redo ? asRatedNow(redo.soFar, request.difficulty) : {};
  const openPoints = openPointsOf(request, redo, checks);
  const profile = asOwnerSaid(asSaidBefore({ ...profileOf(request), ...(openPoints ? { openPoints } : {}) }, said), ownerLevel);
  const check = checkOf(related, profile.level);
  const asked: DecideRequest = {
    role: role!,
    profile,
    constraints: { ...(check ? { review: check } : {}), ...(related ? { related: [related] } : {}), ...(approvalMode ? { approvalMode } : {}), ...checks,
      ...(alongside?.length ? { alongside } : {}) },
    requestedBy: { kind: "lead", botId: requester.botId },
    requesterVendor: requesterVendorOf(world.pool, requester.selection),
    ...(pick ? { pick } : {}),
    ...(request.reason?.trim() ? { reason: request.reason.trim() } : named ? { reason: "the work names no role, so the lead named the model" } : {}),
    brandFree: leadLabel,
  };
  const selected = (decision: RouteDecisionDraft): Parsed<RoutedSelection> => {
    if (named) return { ok: true, value: { selection: named, source: "lead", roleId: null, decision } };
    const frozen = freeze(decision.chosen, request.effort, facts);
    return frozen.ok ? { ok: true, value: { selection: frozen.value, source: selectionSourceOf(decision), roleId: role!.roleId, decision } } : frozen;
  };
  const decided = decide(world, asked);
  if (!decided.ok) {
    const text = refusalText(world, decided, requesterVendorOf(world.pool, requester.selection), role!.roleId);
    const later = decided.code === "no-candidates" ? decideOnceReset(world, asked) : null;
    const held = later ? selected(later.decision) : null;
    return { ok: false, ...(held?.ok ? { held: { ...held.value, until: later!.until } } : {}), error: redo?.soFar.fix && decided.code === "evidence-required" ? `The model that did run ${redo.run.id} fixes it first; the work moves up when that fix fails a check too. Leave the selection out, or say it is harder.\n${text}` : redo && !redo.soFar.evidence && decided.code === "evidence-required" ? `Run ${redo.run.id} did not fail a check that has not moved its work yet, so the work stays at its level. Re-split the task or sharpen the brief first.\n${text}` : text };
  }
  return selected(decided.decision);
}

/** What the router is told of a request's work. */
export const profileOf = (request: Pick<RouteRequest, "risk" | "difficulty" | "difficultyReason" | "judged">): RouteProfile => ({
  ...(request.difficulty ? { level: request.difficulty } : {}), ...(request.difficultyReason ? { levelReason: request.difficultyReason } : {}),
  ...(request.risk === "high" ? { highRisk: true } : {}), ...(request.judged ? { judged: true } : {}),
});

/** A routed run's knowledge envelope for its first message (F2c, K-12):
 * "" for none. `request` is the run's brief when one is kept. */
export type RunKnowledge = (run: Run, request: DelegateRequest | null) => string;

/** What a worker does with a point nobody settled: it never picks a reading
 * in silence, since whoever checks the work may pick the other. */
const openPointRule = (canSubmit: boolean): string =>
  `If something else that changes the result can be read two ways, do not choose silently: ${canSubmit ? "name it in open_questions with the reading you took, or, when a wrong guess would waste the work, stop and submit blocked with the question" : "name it in your summary with the reading you took, or, when a wrong guess would waste the work, stop and ask it there"}.`;

/** The worker's first message: the brief, the run's knowledge section when
 * it has one (knowledge K-12, frozen with this message), and how to report
 * back when the worker's engine can mount the tool. `noTestCommand`:
 * the run works in a project workspace whose component has no test command
 * saved. `notes`: what it is told of the review notes it was given
 * (notes.ts notesText). `handover`: what it is told of the run it goes on
 * from (redoHandover). */
export function briefText(request: DelegateRequest, runId: string, canSubmit: boolean, knowledge = "", noTestCommand = false, notes = "", handover = ""): string {
  const { brief } = request;
  return [
    `[Delegated run ${runId}: ${request.title}]`,
    `Goal: ${brief.goal}`,
    ...(brief.scopeIn ? [`In scope: ${brief.scopeIn}`] : []),
    ...(brief.scopeOut ? [`Out of scope: ${brief.scopeOut}`] : []),
    ...(brief.files?.length ? [`Files: ${brief.files.join(", ")}`] : []),
    `Done when: ${brief.doneCheck}`,
    ...decisionLines(brief.decisions),
    ...(request.chain?.step === "review" ? [] : [openPointRule(canSubmit)]),
    // C8: integrate merges a slice's committed head only, the one its result
    // was stamped with; a worker that left its work uncommitted had its
    // slice refused. A review checkout is thrown away: nothing to commit.
    ...(request.workspace && !("purpose" in request.workspace && request.workspace.purpose === "review")
      ? [`You work in your own worktree, on its own branch: commit every change there before you ${canSubmit ? "call submit_result" : "finish"}, since Hattera merges committed work only. Never commit to or switch to the default branch; merging is Hattera's.`]
      : []),
    SCRIPT_NOTE,
    // Nothing tests the work in such a component; the worker that ran its
    // tests is the one who knows the command (propose_checks needs
    // the agents tools, as submit_result does).
    ...(noTestCommand && canSubmit && request.chain?.step !== "review"
      ? ["This project has no test command. If you ran a command of the project's own that should run for any change, such as its tests, and it passed, propose it with propose_checks for the owner to approve; where running all of it takes long, use the argument {changed} in place of the files. Do not propose a command that names this task's files."]
      : []),
    ...(handover ? ["", handover] : []),
    ...(request.chain ? ["", request.chain.text] : []),
    ...(notes ? ["", notes] : []),
    ...(knowledge ? ["", knowledge] : []),
    "",
    canSubmit
      ? `When you finish, call submit_result once: status (done, partial, blocked, too_big or failed), a summary of at most ${RESULT_SUMMARY_LIMIT} characters, the artifacts you produced, open questions, and a proposed split if the task is too big.${chainSubmitText(request.chain?.step)} Only that result goes back; this thread keeps your full work.`
      : `End with a short summary of what you did, at most ${RESULT_SUMMARY_LIMIT} characters: only your last message goes back.`,
  ].join("\n");
}

/** What a worker is told when it fixes its own work in the chat it did it in. */
export const OWN_CHAT = "This is a fix of the work you did above, in this same chat. Go on from what you know of it: open again only what you have to check or what may have changed since, and give a new result for this run.";

/** What the worker of a run sent again is told of the run before it, whose
 * chat its new thread does not have; "" for a first run. A review chain's own
 * step says what it needs (chain.text). */
export function redoHandover(request: Pick<DelegateRequest, "previousRun" | "chain">, runs: Pick<RunStore, "get">): string {
  const run = request.previousRun && !request.chain ? runs.get(request.previousRun) : null;
  if (!run?.brief) return "";
  const result = run.result as DelegatedResult | null;
  return handoverText({ title: run.brief.title, asked: [run.brief.brief.goal], ...(result ? { last: { status: result.status, text: result.summary } } : {}) }, "again");
}

/** What a chain step's worker adds to submit_result. */
function chainSubmitText(step: ChainStep | undefined): string {
  if (step === "review") return ` As the reviewer, also give verdict (approve or changes) and findings: each with severity (blocking or minor), the text, the evidence that shows it (a path and line, a test, a trace or a quote), and breaks: the brief line it violates, quoted, or none; repeats names an earlier finding's id that still holds, and for_lead marks a blocking one the lead has to settle. Each known break of the brief you were given needs an answer: repeat it as a finding, or list it in breaks_fixed with the evidence that the work no longer breaks that line; one left out is sent back to you, and never counts as fixed. ${QUOTE_RULE} A finding whose quote verifies is blocking whatever its severity; a quote that does not verify is sent back to you. The review passes only with no blocking finding open.`;
  if (step === "rework") return " Also give finding_responses: for each finding above, its finding_id, response fixed or disputed, and evidence. A dispute needs evidence (a test, a trace or a quote) or it is refused.";
  return "";
}

function cut(summary: string): Pick<DelegatedResult, "summary" | "truncated"> {
  return summary.length > RESULT_SUMMARY_LIMIT ? { summary: summary.slice(0, RESULT_SUMMARY_LIMIT), truncated: true } : { summary };
}

const MAX_FINDINGS = 30;
const MAX_FINDING_TEXT = 2_000;

/** A review run's verdict and findings (camelCase). */
function parseReview(raw: Record<string, unknown>): Parsed<NonNullable<DelegatedResult["review"]>> {
  if (raw.verdict !== "approve" && raw.verdict !== "changes") return { ok: false, error: "verdict is approve or changes: a review says whether the work may go on as it is" };
  const found = raw.findings ?? [];
  if (!Array.isArray(found) || found.length > MAX_FINDINGS) return { ok: false, error: `findings is a list of at most ${MAX_FINDINGS} {severity, text, evidence, breaks}` };
  const findings: SubmittedFinding[] = [];
  for (const item of found as unknown[]) {
    const finding = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const severity = finding.severity;
    if (severity !== "blocking" && severity !== "minor") return { ok: false, error: "each finding's severity is blocking or minor" };
    const words = text(finding.text);
    const evidence = text(finding.evidence);
    if (!words || !evidence) return { ok: false, error: "each finding needs its text and the evidence that shows it (a path and line, a test, a trace or a quote)" };
    if (words.length > MAX_FINDING_TEXT || evidence.length > MAX_FINDING_TEXT) return { ok: false, error: `a finding's text and evidence are at most ${MAX_FINDING_TEXT} characters each` };
    // breaks: every finding says which brief line it violates, or none,
    // so a defect against the brief can be checked whatever its label (A1).
    const breaks = text(finding.breaks);
    if (!breaks) return { ok: false, error: `each finding needs breaks: a quote of the brief line it violates (its goal, scope or done check), or ${BREAKS_NONE}` };
    if (breaks.length > MAX_FINDING_TEXT) return { ok: false, error: `a finding's breaks is at most ${MAX_FINDING_TEXT} characters` };
    const repeats = text(finding.repeats);
    const forLead = finding.forLead ?? undefined;
    if (forLead !== undefined && !FOR_LEAD.includes(forLead as ForLead)) return { ok: false, error: `a finding's for_lead is ${FOR_LEAD.join(" or ")}, or left out` };
    findings.push({ severity, text: words, evidence, breaks: breaks.toLowerCase() === BREAKS_NONE ? null : breaks, ...(repeats ? { repeats } : {}), ...(forLead !== undefined ? { forLead: forLead as ForLead } : {}) });
  }
  // An approve that carries a blocking finding is taken as it is: the
  // chain's end follows the stored findings, not the verdict word (A1), so
  // the reviewer is never pushed to relabel a finding to make the two agree.
  const fixedRaw = raw.breaksFixed ?? [];
  if (!Array.isArray(fixedRaw) || fixedRaw.length > MAX_FINDINGS) return { ok: false, error: `breaks_fixed is a list of at most ${MAX_FINDINGS} {finding_id, evidence}` };
  const breaksFixed: BreakFixed[] = [];
  for (const item of fixedRaw as unknown[]) {
    const answer = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const findingId = text(answer.findingId);
    const evidence = text(answer.evidence);
    if (!findingId || !evidence) return { ok: false, error: "each breaks_fixed entry names its finding_id and the evidence that the work no longer breaks that line (a path and line, a test, a trace or a quote)" };
    if (evidence.length > MAX_FINDING_TEXT) return { ok: false, error: `a breaks_fixed evidence is at most ${MAX_FINDING_TEXT} characters` };
    if (breaksFixed.some((earlier) => earlier.findingId === findingId)) return { ok: false, error: `breaks_fixed names finding ${findingId} twice` };
    breaksFixed.push({ findingId, evidence });
  }
  return { ok: true, value: { verdict: raw.verdict, findings, ...(breaksFixed.length ? { breaksFixed } : {}) } };
}

/** A rework run's answers to its findings (camelCase). A dispute needs
 * evidence. */
function parseResponses(value: unknown): Parsed<FindingResponse[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX_FINDINGS) return { ok: false, error: `finding_responses is a list of at most ${MAX_FINDINGS} {finding_id, response, evidence}` };
  const responses: FindingResponse[] = [];
  for (const item of value as unknown[]) {
    const answer = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const findingId = text(answer.findingId);
    if (!findingId) return { ok: false, error: "each finding response names its finding_id" };
    if (answer.response !== "fixed" && answer.response !== "disputed") return { ok: false, error: "each finding response is fixed or disputed" };
    const evidence = text(answer.evidence);
    if (answer.response === "disputed" && !evidence) {
      return { ok: false, error: `the dispute of finding ${findingId} has no evidence: a dispute shows the finding is wrong with a test, a trace or a quote` };
    }
    if (evidence.length > MAX_FINDING_TEXT) return { ok: false, error: `a response's evidence is at most ${MAX_FINDING_TEXT} characters` };
    if (responses.some((earlier) => earlier.findingId === findingId)) return { ok: false, error: `finding ${findingId} is answered twice` };
    responses.push({ findingId, response: answer.response, evidence });
  }
  return { ok: true, value: responses };
}

/** submit_result's internal body (camelCase). `step`: the run is a review
 * chain's review or rework, and only then takes that step's fields. */
export function parseSubmittedResult(body: unknown, step?: ChainStep): Parsed<DelegatedResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const status = raw.status as SubmittedStatus;
  if (!RESULT_STATUSES.includes(status)) return { ok: false, error: `status is one of ${RESULT_STATUSES.join(", ")}` };
  const summary = text(raw.summary);
  if (!summary) return { ok: false, error: "summary is required" };
  const artifacts = list(raw.artifacts, "artifacts");
  if (!artifacts.ok) return artifacts;
  const openQuestions = list(raw.openQuestions, "open_questions");
  if (!openQuestions.ok) return openQuestions;
  const split = raw.proposedSplit;
  if (split !== undefined && (!Array.isArray(split) || split.length > MAX_LIST || split.some((item) => !text(item?.title) || !text(item?.goal)))) {
    return { ok: false, error: `proposed_split is a list of at most ${MAX_LIST} {title, goal}` };
  }
  // Only a chain's review takes a verdict and findings, and only its rework
  // takes finding responses.
  if (step !== "review" && (raw.verdict !== undefined || raw.findings !== undefined || raw.breaksFixed !== undefined)) return { ok: false, error: "verdict and findings are a review run's only" };
  if (step !== "rework" && raw.findingResponses !== undefined) return { ok: false, error: "finding_responses are a rework run's only" };
  let review: DelegatedResult["review"];
  if (step === "review" && status === "done") {
    const parsed = parseReview(raw);
    if (!parsed.ok) return parsed;
    review = parsed.value;
  } else if (step === "review" && (raw.verdict !== undefined || raw.findings !== undefined)) {
    return { ok: false, error: "a review gives its verdict and findings with status done" };
  }
  const responses = step === "rework" ? parseResponses(raw.findingResponses) : null;
  if (responses && !responses.ok) return responses;
  return {
    ok: true,
    value: {
      status,
      ...cut(summary),
      artifacts: artifacts.value,
      openQuestions: openQuestions.value,
      proposedSplit: ((split ?? []) as { title: string; goal: string }[]).map((item) => ({ title: text(item.title).slice(0, MAX_LIST_ITEM), goal: text(item.goal).slice(0, MAX_BRIEF_FIELD) })),
      ...(review ? { review } : {}),
      ...(responses?.value.length ? { findingResponses: responses.value } : {}),
    },
  };
}

/** What Hattera found on the committed head of a worker that ended without
 * submit_result in a writing workspace (unstructured.ts, C12), computed
 * before settle (the checks take time) and applied in settle's
 * transaction, with the chain start that may follow. `verified`: the tests
 * passed, or the component has none (`noChecks`); `refused`: a test did not
 * pass, and `failure` is what the lead reads. */
export type UnstructuredCheck =
  | { runId: string; kind: "verified"; workspace: WorkspaceStamp; checks: NonNullable<DelegatedResult["checks"]>; noChecks: boolean; raise: RunRisk | null }
  | { runId: string; kind: "refused"; workspace: WorkspaceStamp | null; checks: NonNullable<DelegatedResult["checks"]>; failure: string;
    /** Why the tests were not run, when they were not. */
    notRun?: string };

/** A worker that ended without submit_result: its last message, cut. */
export function unstructuredResult(reply: string): DelegatedResult {
  return { status: "unstructured", ...cut(reply.trim()), artifacts: [], openQuestions: [], proposedSplit: [] };
}

/** The failure class a delegated run ends with (retry.ts's vocabulary). A
 * run whose engine is signed out failed on sign-in, whatever the words. */
export function failureClassOf(failure: string, engineSignedOut: boolean): string {
  return engineSignedOut ? "auth" : classifyError({ text: failure }).reason;
}

export interface RunFigures {
  tokens: { input: number; output: number } | null;
  durationMs: number | null;
  /** The run's project relative to the thread that asked for it
   * (run-project.ts requesterProjectLine). */
  project?: string;
  /** What people call the engine it ran on, for `nameless`. */
  engineNames?: readonly string[];
}

/** The run's model as a lead reads it: by its id, never a name (invariant
 * 16). The screen says the name in the id's place (modelMentions). */
export const leadModelLine = (run: Pick<Run, "requested" | "actualModel">): string =>
  `model: ${labelOf(run.requested)}${run.requested.effort ? `, effort ${run.requested.effort}` : ""} · its engine ${run.actualModel === null ? "did not say" : "said"} which model ran`;

/** An engine's own words about a run, for the lead: the run's id where they
 * name its model, maker, account or engine (`engineNames`). */
export function nameless(run: Pick<Run, "requested" | "actualModel" | "modelIdentity">, words: string, engineNames: readonly string[] = []): string {
  const { modelIdentity: known } = run;
  const names = [run.requested.model, run.actualModel, ...(known.known ? [known.id, known.name, known.maker] : []), run.requested.instanceId, ...engineNames]
    .flatMap((name) => (name?.trim() ? [name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")] : []));
  // Longest first, in one pass: a name inside another is not cut out of it.
  return words.replace(new RegExp(`(?<![\\w-])(?:${[...new Set(names)].sort((a, b) => b.length - a.length).join("|")})(?![\\w-])`, "gi"), labelOf(run.requested));
}

/** What a status means when the worker did not say it itself. */
export function statusNote(result: DelegatedResult): string {
  if (result.status === "unstructured") return " (the worker ended without submit_result; its last message, cut)";
  if (result.status !== DONE_UNVERIFIED) return "";
  // How they were checked is the check state's to say, on its own line.
  return " (the worker ended without submit_result and left commits, which Hattera took as done; the check state says how they were checked; the summary is its last message, cut)";
}

export const splitLine = (slices: DelegatedResult["proposedSplit"]): string =>
  `proposed split: ${slices.map((slice, index) => `${index + 1}. ${slice.title}: ${slice.goal}`).join(" ")}`;

/** What the lead reads: short, structured, and stamped by the harness. */
/** `state`: how the run's work was checked, when it writes (check-state.ts). */
export function leadReport(run: Run, outcome: { result: DelegatedResult } | { failureClass: string; failure: string }, figures: RunFigures, hint?: string, state: CheckState | null = null): string {
  const head = "result" in outcome
    ? `Delegated run finished [run id: ${run.id}] [thread id: ${run.threadId ?? "none"}]`
    : `Delegated run failed (${outcome.failureClass}) [run id: ${run.id}] [thread id: ${run.threadId ?? "none"}]`;
  const tokens = figures.tokens ? `${figures.tokens.input} in, ${figures.tokens.output} out` : "not reported";
  const duration = figures.durationMs === null ? "not started" : `${Math.round(figures.durationMs / 1000)}s`;
  const lines = [head, ...(run.previousRunId ? [`replaces run ${run.previousRunId}`] : []), ...(figures.project ? [figures.project] : []), leadModelLine(run), `tokens: ${tokens} · duration: ${duration}`, riskLine(run.risk)];
  if ("result" in outcome) {
    const { result } = outcome;
    lines.push(`status: ${result.status}${statusNote(result)}`);
    lines.push(`summary: ${result.summary}${result.truncated ? " [cut]" : ""}`);
    if (result.artifacts.length) lines.push(`artifacts: ${result.artifacts.join(", ")}`);
    if (result.openQuestions.length) lines.push(`open questions: ${result.openQuestions.join(" | ")}`);
    if (result.proposedSplit.length) lines.push(splitLine(result.proposedSplit));
    lines.push(stampLine(result.workspace, run.workspaceId));
  } else {
    lines.push(`failure: ${nameless(run, outcome.failure, figures.engineNames).slice(0, RESULT_SUMMARY_LIMIT)}`);
  }
  if (state) lines.push(checkStateLine(state));
  if (hint) lines.push(hint);
  lines.push("The full transcript stays in the run's thread.");
  return lines.join("\n");
}

/** What the lead reads when a restart interrupted its run (P2-11): why,
 * and the result the worker submitted, else its last message. */
/** `project`: the run's project as its lead reads it (run-project.ts).
 * `state`: how the run's work was checked, when it writes. */
export function interruptedReport(run: Run, reason: InterruptReason, lastText: string | null, project?: string, state: CheckState | null = null): string {
  const why = reason === "upgrade" ? "Hattera restarted" : reason === "crash" ? "Hattera stopped unexpectedly" : reason.replace(/_/g, " ");
  const lines = [`Delegated run interrupted (${why}) [run id: ${run.id}] [thread id: ${run.threadId ?? "none"}]`, ...(project ? [project] : []), leadModelLine(run)];
  const result = run.result as DelegatedResult | null;
  if (result) {
    lines.push(`status: ${result.status} (submitted before the interruption)`, `summary: ${result.summary}${result.truncated ? " [cut]" : ""}`);
    if (result.artifacts.length) lines.push(`artifacts: ${result.artifacts.join(", ")}`);
    if (result.openQuestions.length) lines.push(`open questions: ${result.openQuestions.join(" | ")}`);
  } else {
    lines.push(lastText ? `last message: ${lastText.trim().slice(0, RESULT_SUMMARY_LIMIT)}` : "last message: none");
    lines.push(`hint: the run did not finish. Check its thread for what is done, then delegate again with previous_run ${run.id} if the work is still needed.`);
  }
  if (state) lines.push(checkStateLine(state));
  lines.push("The full transcript stays in the run's thread.");
  return lines.join("\n");
}

/** The first line a worker reads when the reconciler hands its cut turn
 * back after a restart (P2-11). */
export function rerunNote(run: Pick<Run, "id">): string {
  return `[Run ${run.id} runs again: Hattera restarted during your last turn, before you made any tool call. Carry on with the brief above.]`;
}

/** How a worker's turn ended, as the runtime saw it. */
export interface WorkerOutcome {
  ok: boolean;
  reply: string;
  failure: string;
  /** The worker's last message in the run's thread, when the turn failed:
   * quoted in the next run's continuation note when the run made progress. */
  lastText?: string;
}

/** A failed run the failure table keeps going (P1-16): parked until its
 * account resets, or moving to the router's next candidate. */
export type Recovery = { kind: "wait"; runId: string; until: number } | { kind: "reroute"; runId: string };

/** What settle returns: the lead's report, or a recovery for the runtime to
 * carry out (and nothing for the lead yet). */
export type Settled = WorkerOutcome & {
  recovery?: Recovery;
  /** The lead asked to be woken by this run's end alone (`wake: each`),
   * kept with the requester's wake (P2-11). */
  wakeEach?: true;
};

/** The router's next candidate for a failed run, before its thread exists. */
export interface ReroutePlan {
  runId: string;
  botId: string;
  title: string;
  selection: ModelSelection;
  decision: RouteDecisionDraft;
}

/** What the failure table needs beyond the runs: the account's quota
 * headroom, the route each run was decided on, the ModelChange ledger and
 * the pool's per-account marks. Without it every failure goes back to the
 * lead. */
export interface RecoveryDeps {
  headroom(account: string): Headroom;
  decisions: Pick<RouteDecisionStore, "get" | "record">;
  modelChanges: Pick<ModelChangeLedger, "append">;
  markUnavailable(key: PoolKey, reason: string): void;
  /** A durable timer resumes the waiting run at `until` (P2-10); called in
   * the transaction that parks it. */
  resumeAt(runId: string, until: number): void;
  /** Whether the run is a review chain's review. Its chain picks the next
   * reviewer itself, never the work's maker, and records it; a retry made
   * here would be paid for and belong to no chain. */
  chainReview?(runId: string): boolean;
  /** The owner's own word on how hard the run's work is (work-so-far.ts). */
  ownerLevel?(run: Run): Level | null;
  /** The names of an account's engine: the owner's, and the program's own. */
  engineNames?(instanceId: string): readonly string[];
}

export interface Delegations {
  /** A queued run for a new delegated thread. `request` is kept in process
   * so a recovery can brief the next run the same way. */
  /** `audience` is the delegating turn's (knowledge K-09): the child run
   * sees only what all of them may see. */
  /** `requester` is the lead bot and the thread it delegated from, kept on
   * the run so a resume after a restart reports back there (P2-10). */
  /** `project` is the project the run works on, kept on the run (0072) so
   * its worker's knowledge session covers that project's memory. */
  /** `risk`: the run's effective task risk (risk.ts), stored with it. */
  /** `reviewGroupId`: the review group the lead put it in (0083). */
  /** `requesterTurnId`: the engine turn the delegating turn was in
   * (0087); none for a run no person's turn asked for. */
  open(input: { botId: string; roleId?: string; threadId: string; requested: RequestedSelection; selectionSource?: SelectionSource; routeDecisionId?: string; reason?: string; request?: DelegateRequest; previousRunId?: string; audience: readonly string[]; requester?: Requester; requesterTurnId?: string; onParentCancel?: OnParentCancel; workspaceId?: string; project?: string; risk?: Run["risk"]; reviewGroupId?: string }): Run;
  /** A queued run that waits in the capacity queue (P2-12) on its role, or
   * on a named bot, with no thread until a slot frees. */
  /** `parentRunId`: a review chain's review is a child of the run it
   * reviews (review-chain.ts); a lead's run has no parent. */
  openWaiting(input: { botId?: string; roleId?: string; requested: RequestedSelection; selectionSource?: SelectionSource; routeDecisionId?: string; reason?: string; request?: DelegateRequest; previousRunId?: string; audience?: readonly string[]; requester: Requester; requesterTurnId?: string; onParentCancel?: OnParentCancel; workspaceId?: string; project?: string; parentRunId?: string; risk?: Run["risk"]; reviewGroupId?: string }): Run;
  /** A waiting run's slot freed: it gets the bot and the thread its turn
   * runs in (a fresh thread is a fresh session). */
  assign(runId: string, botId: string, threadId: string, request?: DelegateRequest): Run;
  /** The handoff that will start the run, so a handoff that never starts
   * ends its run. */
  bindHandoff(runId: string, handoffId: string): void;
  /** The handoff was refused after the run was opened. */
  abandon(runId: string, why: string): void;
  /** The delegation run that owns this thread, in any status. */
  owning(threadId: string): Run | null;
  /** The worker's turn is about to start: a queued run starts, a waiting
   * one resumes (returned), and a running one opens a continuation segment
   * (null: its status does not change). */
  starting(threadId: string): Run | null;
  /** The live run of this worker in this thread, if any. */
  live(threadId: string, botId: string): Run | null;
  /** The worker's submit_result. Refused unless its run is live. */
  submit(threadId: string, botId: string, result: DelegatedResult): Parsed<Run>;
  noteTokens(threadId: string, botId: string, input: number, output: number): void;
  /** The tokens reported so far for a live run, until it is settled. */
  tokensOf(runId: string): { input: number; output: number } | null;
  /** What the engine said when the run's turn failed: its own words, and
   * whether it could not even start. Read by settle. */
  noteError(threadId: string, error: { message: string; setup: boolean; why?: typeof NEEDS_YES_CLASS | typeof OWNER_LEVEL_CLASS }): void;
  /** The worker's turn ended: finish the run and say what the lead reads in
   * place of the raw reply, or keep it going (`recovery`). Null when the
   * thread is no delegated run. `checked`: what Hattera found on the
   * committed head of a worker that gave no submit_result (C12); used only
   * for that run, when it submitted nothing. */
  settle(threadId: string, outcome: WorkerOutcome, checked?: UnstructuredCheck): Settled | null;
  /** A handoff ended without its turn running (dropped, expired, refused). */
  handoffEnded(handoffId: string, status: string, why: string | undefined): Run | null;
  /** The router's next candidate for a run settle sent to reroute, or the
   * lead's report when there is none (the run is then failed). `wait`: there
   * is none, but the run's own account resets soon enough (hold.ts): it is
   * parked in its thread until then, and nobody is told it failed. */
  planReroute(runId: string, world: RouterWorld, roles: readonly RolePolicy[]): { ok: true; plan: ReroutePlan } | { ok: false; report: string; wait?: Extract<Recovery, { kind: "wait" }> };
  /** The rerouted run's thread exists: end the failed run, open the new one
   * in that thread, record the decision and one `recovery` ModelChange of
   * scope run. Returns the new run and its worker's first message. */
  /** `knowledge`: the new run's knowledge envelope (its standing rules and
   * knowledge section, F2c and K-12), built for the new run as every routed
   * run's first message is; given the brief when one is kept.
   * `noTestCommand` and `notes` as in briefText. */
  commitReroute(plan: ReroutePlan, threadId: string, canSubmit: boolean, knowledge: RunKnowledge, noTestCommand?: boolean, notes?: string): { run: Run; message: string };
  /** A waiting run's account has reset: the line its worker reads. */
  resumeText(runId: string): string;
  /** A recovery could not be carried out: the run fails with its class and
   * the lead reads why. */
  failRecovery(runId: string, why: string): string | null;
}

/** Whether an engine instance is signed out right now (the registry's last
 * snapshot); false when nothing says so. */
export type EngineSignedOut = (instanceId: string) => boolean;

/** What settle learned about a failure that recovery still needs. */
interface PendingFailure {
  failureClass: string;
  failure: string;
  progress: boolean;
  lastText: string | null;
}

/** `projectLine`: a run's project as its lead reads it (run-project.ts
 * requesterProjectLine); the result card names it. `checkStates`: how each
 * result was checked (check-gate.ts), kept on it as it is taken. */
export function createDelegations(runs: RunStore, engineSignedOut: EngineSignedOut, now: () => number = Date.now, recovery?: RecoveryDeps,
  projectLine?: (run: Run) => string, checkStates?: RunCheckStates): Delegations {
  // In process only: figures and recovery details of the turn in flight. The
  // worker's result is on the run (P2-11), and a restart hands a cut run to
  // the reconciler, which needs nothing from here.
  const tokens = new Map<string, { input: number; output: number }>();
  const handoffs = new Map<string, string>();
  const requests = new Map<string, DelegateRequest>();
  const errors = new Map<string, { message: string; setup: boolean; why?: string }>();
  const pending = new Map<string, PendingFailure>();

  /** The worker's submit_result, kept on its run (P2-11). */
  const submittedOf = (run: Run): DelegatedResult | undefined => (run.result ?? undefined) as DelegatedResult | undefined;
  const owning = (threadId: string): Run | null => runs.list({ threadId, kind: "delegation" }).at(-1) ?? null;
  const forget = (runId: string) => {
    tokens.delete(runId);
    requests.delete(runId);
    errors.delete(runId);
    pending.delete(runId);
    for (const [handoff, run] of handoffs) if (run === runId) handoffs.delete(handoff);
  };
  const durationOf = (run: Run): number | null => {
    const started = runs.transitions(run.id).find((transition) => transition.toStatus === "running");
    return started ? now() - started.at : null;
  };
  const figuresOf = (run: Run): RunFigures => ({ tokens: tokens.get(run.id) ?? null, durationMs: durationOf(run), ...(projectLine ? { project: projectLine(run) } : {}), engineNames: recovery?.engineNames?.(run.requested.instanceId) ?? [] });
  const keyOf = (run: Run): PoolKey => ({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" });

  /** The failure table's action for a run that failed with this class. */
  function actionFor(run: Run, failureClass: string): FailureAction {
    const routed = run.roleId !== null && run.routeDecisionId !== null;
    if (!recovery) return failureAction({ failureClass, headroom: null, routed: false });
    const action = failureAction({ failureClass, headroom: recovery.headroom(run.requested.instanceId), routed });
    if (action.kind === "reroute" && recovery.chainReview?.(run.id)) return { kind: "report", reason: "review" };
    // Only a run that ran can park; one that never started moves on.
    return action.kind === "wait" && run.status !== "running" ? { kind: "reroute" } : action;
  }

  /** Parks a run until its account resets. Parked and its resume written
   * together, so a restart finds a waiting run with its timer, never one
   * without. */
  function park(run: Run, until: number): void {
    runs.atomic(() => {
      runs.transition(run.id, "waiting", { waitKind: "quota", reason: `quota: resumes at ${new Date(until).toISOString()}` });
      recovery!.resumeAt(run.id, until);
    });
  }

  /** The result as it is kept: with the server's check state, and never
   * one that came in with it. Every way a result is taken goes through
   * here; a run that ends with none has no result to keep it on, and reads
   * as "no result" (RunCheckStates.shown). */
  function stated(run: Run, taken: DelegatedResult, notRun?: string): DelegatedResult {
    const { checkState: _given, ...result } = taken;
    const state = checkStates?.stateFor(run, result, notRun) ?? null;
    return state ? { ...result, checkState: state } : result;
  }

  const reportOf = (run: Run, outcome: Parameters<typeof leadReport>[1], figures: RunFigures, hint?: string): string =>
    leadReport(run, outcome, figures, hint, checkStates?.shown(run) ?? null);

  /** End a run as failed and write what the lead reads. */
  function failWith(run: Run, failureClass: string, failure: string, reason: ReportReason | null, result?: DelegatedResult): string {
    const failed = runs.transition(run.id, "failed", { failureClass, reason: failure.slice(0, 500), ...(result ? { result } : {}) });
    return reportOf(failed, { failureClass, failure }, figuresOf(run), reason ? reportHint(reason, failed) : undefined);
  }

  return {
    open({ botId, roleId, threadId, requested, selectionSource, routeDecisionId, reason, request, previousRunId, audience, requester, requesterTurnId, onParentCancel, workspaceId, project, risk, reviewGroupId }) {
      const run = runs.create({
        kind: "delegation",
        requested,
        selectionSource: selectionSource ?? "lead",
        ...(routeDecisionId ? { routeDecisionId } : {}),
        botId,
        threadId,
        // Today's drivers key sessions by thread; a fresh thread is a fresh
        // session (P1-07 brings real session keys).
        sessionKey: threadId,
        ...(roleId ? { roleId } : {}),
        ...(reason ? { reason } : {}),
        ...(previousRunId ? { previousRunId } : {}),
        ...(requester ? { requester } : {}),
        ...(requester && requesterTurnId ? { requesterTurnId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(onParentCancel ? { onParentCancel } : {}),
        ...(project ? { project } : {}),
        ...(risk ? { risk } : {}),
        ...(request ? { brief: briefOf(request) } : {}),
        ...(reviewGroupId ? { reviewGroupId } : {}),
        ...(request?.fixesRelated && request.relatedRun ? { fixesRunId: request.relatedRun } : {}),
        audience,
      });
      if (request) requests.set(run.id, request);
      return run;
    },
    openWaiting({ botId, roleId, requested, selectionSource, routeDecisionId, reason, request, previousRunId, audience, requester, requesterTurnId, onParentCancel, workspaceId, project, parentRunId, risk, reviewGroupId }) {
      const run = runs.create({
        kind: "delegation",
        requested,
        selectionSource: selectionSource ?? "lead",
        ...(routeDecisionId ? { routeDecisionId } : {}),
        ...(botId ? { botId } : {}),
        ...(roleId ? { roleId } : {}),
        ...(reason ? { reason } : {}),
        ...(previousRunId ? { previousRunId } : {}),
        requester,
        ...(requesterTurnId && !parentRunId ? { requesterTurnId } : {}),
        ...(onParentCancel ? { onParentCancel } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(project ? { project } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(risk ? { risk } : {}),
        ...(request ? { brief: briefOf(request) } : {}),
        ...(reviewGroupId ? { reviewGroupId } : {}),
        ...(request?.fixesRelated && request.relatedRun ? { fixesRunId: request.relatedRun } : {}),
        ...(audience ? { audience } : {}),
      });
      if (request) requests.set(run.id, request);
      return run;
    },
    assign(runId, botId, threadId, request) {
      const run = runs.assign(runId, { botId, threadId, sessionKey: threadId });
      if (request) requests.set(run.id, request);
      return run;
    },
    bindHandoff(runId, handoffId) {
      handoffs.set(handoffId, runId);
    },
    abandon(runId, why) {
      const run = runs.get(runId);
      if (run?.status === "queued") runs.transition(runId, "cancelled", { reason: why });
      forget(runId);
    },
    owning,
    starting(threadId) {
      const run = owning(threadId);
      if (run?.status === "queued") return runs.transition(run.id, "running", { reason: "dispatched" });
      // A run that waited for its workspace's lease, or that the owner
      // paused and handed back, has the lease now (P2-18, P2-20).
      if (run?.status === "waiting") return runs.transition(run.id, "running", { reason: run.waitKind === "lease" ? "took its workspace's lease" : "resumed after the quota reset" });
      if (run?.status === "paused_by_human") return runs.transition(run.id, "running", { reason: "the owner handed the workspace back" });
      // Another turn of a run that is still running: its own segment, written
      // before the turn is dispatched (P2-08). A running run with no open
      // turn is one the boot reconciler hands back after a restart cut its
      // turn (P2-11): this is that rerun.
      if (run?.status === "running") {
        if (runs.segments.open(run.id)) runs.segments.next(run, "continuation");
        else runs.segments.begin(run, "rerun_after_restart");
      }
      return null;
    },
    live(threadId, botId) {
      const run = runs.liveRunFor(threadId, botId);
      return run?.kind === "delegation" ? run : null;
    },
    submit(threadId, botId, result) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run || run.kind !== "delegation") return { ok: false, error: "this thread has no live delegated run" };
      if (run.result !== null) return { ok: false, error: "this run already submitted its result" };
      // On the run before the worker hears it was taken (P2-11): a restart
      // from here on still hands the lead this result.
      return { ok: true, value: runs.recordResult(run.id, stated(run, result)) };
    },
    tokensOf: (runId) => tokens.get(runId) ?? null,
    noteTokens(threadId, botId, input, output) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run || run.kind !== "delegation") return;
      const sum = tokens.get(run.id) ?? { input: 0, output: 0 };
      tokens.set(run.id, { input: sum.input + input, output: sum.output + output });
    },
    noteError(threadId, error) {
      const run = owning(threadId);
      if (run && (run.status === "running" || run.status === "queued")) errors.set(run.id, error);
    },
    settle(threadId, outcome, checked) {
      const run = owning(threadId);
      if (!run || (run.status !== "running" && run.status !== "queued")) return null;
      let keep = false;
      try {
        if (!outcome.ok) {
          const noted = errors.get(run.id);
          // The engine's own words decide; a setup error they do not explain
          // (no sign-in, quota or model problem) is an engine that could not start.
          const said = failureClassOf(noted?.message ?? outcome.failure, engineSignedOut(run.requested.instanceId));
          const failureClass = noted?.why ?? (noted?.setup && (said === "unknown" || said === "terminal_exit") ? ENGINE_STARTUP_CLASS : said);
          const failure = noted?.message ? `${outcome.failure}\n${noted.message}` : outcome.failure;
          const partial = submittedOf(run);
          // A run asked to finish its turn and stop (P2-13) is not kept
          // going by the failure table: it ends here.
          if (run.cancelRequestedAt !== null) {
            const cancelled = runs.transition(run.id, "cancelled", { reason: PARENT_CANCELLED });
            const state = checkStates?.shown(cancelled) ?? null;
            return { ok: false, reply: "", failure: `${failure}\nThe run was cancelled with its parent's request; it is not retried.${state ? `\n${checkStateLine(state)}` : ""}` };
          }
          const action = actionFor(run, failureClass);
          if (action.kind === "report") return { ok: false, reply: "", failure: failWith(run, failureClass, failure, action.reason, partial) };
          keep = true;
          // The handoff that started this turn is over; a later one (the
          // resume, or the next run's) is bound when it is queued.
          for (const [handoff, bound] of handoffs) if (bound === run.id) handoffs.delete(handoff);
          // Progress is what the worker produced: a submitted result or
          // output tokens. An engine's own error text in the thread is not.
          const progress = Boolean(partial) || (tokens.get(run.id)?.output ?? 0) > 0;
          pending.set(run.id, { failureClass, failure, progress, lastText: partial?.summary ?? (outcome.lastText?.trim() || null) });
          if (action.kind === "wait") {
            park(run, action.until);
            return { ok: false, reply: "", failure, recovery: { kind: "wait", runId: run.id, until: action.until } };
          }
          if (failureClass === "unknown_model") recovery?.markUnavailable(keyOf(run), `the engine did not know ${run.requested.model} (run ${run.id})`);
          return { ok: false, reply: "", failure, recovery: { kind: "reroute", runId: run.id } };
        }
        const submitted = submittedOf(run);
        if (!submitted && checked?.runId === run.id) {
          const base = { ...unstructuredResult(outcome.reply), ...(checked.workspace ? { workspace: checked.workspace } : {}), ...(checked.checks.length ? { checks: checked.checks } : {}) };
          // A test failed on the committed head: what a refused "done" is
          // for a worker that cannot call submit_result.
          if (checked.kind === "refused") return { ok: false, reply: "", failure: failWith(run, CHECKS_FAILED_CLASS, checked.failure, "worker", stated(run, base, checked.notRun)) };
          if (checked.raise) runs.raiseRisk(run.id, checked.raise);
          const result = stated(run, { ...base, workspace: checked.workspace, status: DONE_UNVERIFIED, ...(checked.noChecks ? { noChecks: true as const } : {}) });
          const finished = runs.transition(run.id, "succeeded", { result });
          return { ok: true, reply: reportOf(finished, { result }, figuresOf(run)), failure: outcome.failure,
            ...(requests.get(run.id)?.wake === "each" ? { wakeEach: true as const } : {}) };
        }
        const result = submitted ?? stated(run, unstructuredResult(outcome.reply));
        const workerClass = result.status === "failed" || result.status === "too_big" || result.status === "blocked" ? WORKER_FAILURE_CLASSES[result.status] : null;
        if (workerClass) {
          const failed = runs.transition(run.id, "failed", { failureClass: workerClass, reason: `the worker reported ${result.status}`, result });
          return { ok: true, reply: reportOf(failed, { result }, figuresOf(run), reportHint("worker", failed)), failure: outcome.failure };
        }
        const finished = runs.transition(run.id, "succeeded", { result });
        return { ok: true, reply: reportOf(finished, { result }, figuresOf(run)), failure: outcome.failure,
          ...(requests.get(run.id)?.wake === "each" ? { wakeEach: true as const } : {}) };
      } finally {
        if (!keep) forget(run.id);
      }
    },
    handoffEnded(handoffId, status, why) {
      const runId = handoffs.get(handoffId);
      if (!runId) return null;
      const run = runs.get(runId);
      // A handoff that resumes a waiting run ends that run too, and so does
      // one that reruns a turn a restart cut (running, with no open turn).
      const pendingRerun = run?.status === "running" && runs.segments.open(run.id) === null;
      if (run?.status !== "queued" && run?.status !== "waiting" && !pendingRerun) {
        handoffs.delete(handoffId);
        return null;
      }
      forget(runId);
      if (status === "error") {
        const failure = why ?? "the handoff could not start";
        return runs.transition(runId, "failed", { failureClass: failureClassOf(failure, engineSignedOut(run.requested.instanceId)), reason: failure.slice(0, 500) });
      }
      return runs.transition(runId, "cancelled", { reason: `handoff ${status}${why ? `: ${why.slice(0, 400)}` : ""}` });
    },
    planReroute(runId, world, roles) {
      const run = runs.get(runId);
      const failed = pending.get(runId);
      if (!run || !failed || (run.status !== "running" && run.status !== "queued")) return { ok: false, report: `run ${runId} has nothing to recover` };
      const decision: RouteDecision | null = run.routeDecisionId ? recovery?.decisions.get(run.routeDecisionId) ?? null : null;
      // A pick outside any role goes on as general work when its account may
      // not be used any more.
      const again = failed.failureClass === NEEDS_YES_CLASS;
      const ownerLevel = recovery?.ownerLevel?.(run) ?? null;
      const role = roles.find((candidate) => candidate.roleId === (run.roleId ?? (again ? GENERAL_ROLE : null)));
      if ((!decision && !again) || !role) {
        const report = failWith(run, failed.failureClass, failed.failure, "no-role", submittedOf(run));
        forget(runId);
        return { ok: false, report };
      }
      const chain = runs.list({ rootRunId: run.rootRunId }).filter((candidate) => candidate.id !== run.id);
      const avoid = avoidedBy([...chain, { failureClass: failed.failureClass, requested: run.requested }]);
      const constraints: RouteConstraints = decision?.constraints ?? {};
      const rerouted = rerouteDecision(world, { failed: run, failureClass: failed.failureClass, role, profile: asOwnerSaid(decision?.profile ?? {}, ownerLevel), constraints: {
        ...(constraints.related ? { related: constraints.related } : {}),
        // The level the run was routed for still holds for its retry (P2-23).
        ...(constraints.approvalMode ? { approvalMode: constraints.approvalMode } : {}),
        // So does what the checks of the work said, and the level that led to.
        ...(constraints.evidence?.failed && failed.failureClass !== OWNER_LEVEL_CLASS ? { evidence: constraints.evidence } : {}),
        ...(constraints.fix && failed.failureClass !== OWNER_LEVEL_CLASS ? { fix: constraints.fix } : {}),
        ...(constraints.failed ? { failed: constraints.failed } : {}),
        ...(decision?.level && ownerLevel === null && (constraints.evidence?.failed || constraints.reached) ? { reached: decision.level } : {}),
      }, avoid });
      if (!rerouted.ok) {
        // Nothing else can take it: its own thread goes on at the reset,
        // which costs less than the same work from the start.
        const limit = failed.failureClass === "quota" && run.status === "running" ? recovery?.headroom(run.requested.instanceId) : null;
        if (limit?.status === "limited" && holdable(limit.until, world.now)) {
          park(run, limit.until);
          return { ok: false, report: `run ${runId} waits until ${new Date(limit.until).toISOString()}`, wait: { kind: "wait", runId, until: limit.until } };
        }
        const report = failWith(run, NO_CANDIDATE_CLASS, `${failed.failure}\n${failed.failureClass}, then ${rerouted.text}`, null, submittedOf(run));
        forget(runId);
        return { ok: false, report };
      }
      const chosen = rerouted.decision.chosen;
      return {
        ok: true,
        plan: {
          runId,
          botId: run.botId ?? "",
          title: requests.get(runId)?.title ?? `Run ${runId}`,
          selection: { instanceId: chosen.instanceId, model: chosen.model, ...(chosen.variant ? { variant: chosen.variant } : {}) },
          decision: rerouted.decision,
        },
      };
    },
    commitReroute(plan, threadId, canSubmit, knowledge, noTestCommand = false, notes = "") {
      const run = runs.get(plan.runId);
      const failed = pending.get(plan.runId);
      if (!run || !failed) throw new Error(`Run ${plan.runId} has no recovery in progress.`);
      const request = requests.get(run.id);
      const reason = rerouteReason(run.id, failed.failureClass);
      // The failure and its retry land together: nothing reads the run as
      // ended with no successor (a review checkout is discarded when its
      // last run ends, review-checkouts.ts).
      const next = runs.atomic(() => {
        runs.transition(run.id, "failed", { failureClass: failed.failureClass, reason: failed.failure.slice(0, 500), ...(submittedOf(run) ? { result: submittedOf(run) } : {}) });
        const recorded = recovery?.decisions.record(plan.decision) ?? null;
        const retry = runs.retryWith(run.id, {
          requested: plan.selection,
          selectionSource: "recovery",
          threadId,
          sessionKey: threadId,
          ...(recorded ? { routeDecisionId: recorded.id } : {}),
          reason,
        });
        const { frozen: _frozen, effort, ...was } = run.requested;
        const from = { ...was, ...(effort !== undefined && isEffortLevel(effort) ? { effort } : {}) };
        recovery?.modelChanges.append([{ scope: "run", scopeId: run.rootRunId, from, to: plan.selection, source: "recovery", actor: "failure-table", reason, runId: retry.id }]);
        return retry;
      });
      if (request) requests.set(next.id, request);
      // A new thread: the run's first message carries its envelope again.
      const envelope = knowledge(next, request ?? null);
      const brief = request ? briefText(request, next.id, canSubmit, envelope, noTestCommand, notes)
        : [`[Delegated run ${next.id}: ${plan.title}] Carry on with the work of run ${run.id}; its thread holds the brief.`, ...(envelope ? ["", envelope] : [])].join("\n");
      const message = failed.progress ? `${brief}\n\n${continuationNote(run, failed.failureClass, failed.lastText)}` : brief;
      forget(run.id);
      return { run: next, message };
    },
    resumeText(runId) {
      return resumeNote({ id: runId });
    },
    failRecovery(runId, why) {
      const run = runs.get(runId);
      if (!run || (run.status !== "running" && run.status !== "queued" && run.status !== "waiting")) return null;
      const failed = pending.get(runId);
      const failureClass = failed?.failureClass ?? (run.status === "waiting" ? "quota" : "unknown");
      const report = failWith(run, failureClass, `${failed?.failure ?? ""}\n${why}`.trim(), null, submittedOf(run));
      forget(runId);
      return report;
    },
  };
}
