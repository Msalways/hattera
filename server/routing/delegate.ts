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
// named bot serves) is routed by the router: the top candidate when the lead
// gives no selection, its tier when it gives one, or its pick with a reason.
// A run for a bot that serves no role needs an explicit in-pool selection,
// as in P1-08. A run for a role alone goes to a bot Hattera picks
// (role-target.ts, P1-15).
import { classifyError } from "../drivers/retry.ts";
import type { PoolEntry, PoolKey, PoolResponse, RolePolicy } from "../../shared/routing.ts";
import { isEffortLevel, type ModelSelection } from "../../shared/wire.ts";
import { leadLabel, policyFor, refusalText, requesterVendorOf, resolvePick, selectionSourceOf, type PickInput } from "./lead-routing.ts";
import { decide, type RouteDecisionDraft, type RouterWorld } from "./router.ts";
import type { RequestedSelection, Run, RunStore, SelectionSource } from "./runs.ts";

/** The harness enforces this; the model is told, not trusted. */
export const RESULT_SUMMARY_LIMIT = 1_500;
const MAX_ALTERNATIVES = 5;
const MAX_TITLE = 80;
const MAX_BRIEF_FIELD = 8_000;
const MAX_LIST = 20;
const MAX_LIST_ITEM = 300;

export const RESULT_STATUSES = ["done", "partial", "blocked", "too_big", "failed"] as const;
export type SubmittedStatus = (typeof RESULT_STATUSES)[number];

export interface DelegateBrief {
  goal: string;
  scopeIn?: string;
  scopeOut?: string;
  files?: string[];
  doneCheck: string;
}

export interface DelegateRequest {
  toBotId?: string;
  role?: string;
  title: string;
  brief: DelegateBrief;
  /** A candidate id from route_preview, or an instance and model. */
  selection?: PickInput;
  tier?: string;
  /** The brief is marked high-risk: the role's high-risk tiers open up. */
  highRisk?: boolean;
  effort?: string;
  reason?: string;
}

export interface DelegatedResult {
  /** `unstructured`: the worker ended without submit_result. */
  status: SubmittedStatus | "unstructured";
  summary: string;
  /** The summary was longer than RESULT_SUMMARY_LIMIT and was cut. */
  truncated?: true;
  artifacts: string[];
  openQuestions: string[];
  proposedSplit: { title: string; goal: string }[];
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
  if (raw.highRisk !== undefined && typeof raw.highRisk !== "boolean") return { ok: false, error: "high_risk is true or false" };
  const optional = (key: string) => (text(raw[key]) ? { [key]: text(raw[key]) } : {});
  return {
    ok: true,
    value: {
      title,
      brief: { goal, doneCheck, ...(scopeIn ? { scopeIn } : {}), ...(scopeOut ? { scopeOut } : {}), ...(files.value.length ? { files: files.value } : {}) },
      ...(selection ? { selection } : {}),
      ...(text(raw.toBotId) ? { toBotId: text(raw.toBotId) } : {}),
      ...optional("role"),
      ...optional("tier"),
      ...(raw.highRisk === true ? { highRisk: true } : {}),
      ...optional("effort"),
      ...optional("reason"),
    },
  };
}

/** What the selection check needs to know about the chosen engine. */
export interface EngineFacts {
  effortLevels: readonly string[] | null;
  /** Variants the catalog offers for the chosen model. */
  variants: readonly string[];
}

const entryLine = (entry: PoolEntry) => `- ${entry.instanceId} · ${entry.model} (${entry.tier})`;

/** Up to five in-pool entries that can run now, the chosen engine's first. */
function alternatives(pool: PoolResponse, instanceId: string | undefined): string {
  const runnable = pool.entries.filter((entry) => entry.status === "in_pool" && entry.available);
  const ordered = [...runnable.filter((entry) => entry.instanceId === instanceId), ...runnable.filter((entry) => entry.instanceId !== instanceId)];
  return ordered.length
    ? `In-pool alternatives:\n${ordered.slice(0, MAX_ALTERNATIVES).map(entryLine).join("\n")}`
    : "The pool has no entry that can run now.";
}

/** Who the run is for, before anything is created: a named teammate, or a
 * role for Hattera to pick a teammate for (P1-15). */
export function checkTarget(request: DelegateRequest): Parsed<{ botId: string } | { role: string }> {
  if (request.toBotId) return { ok: true, value: { botId: request.toBotId } };
  if (request.role) return { ok: true, value: { role: request.role } };
  return { ok: false, error: "Name the teammate with bot_id (from list_bots), or the role the run serves." };
}

type EngineFactsOf = (instanceId: string, model: string) => EngineFacts | null;

/** The frozen selection for an explicit pick, if the pool allows it. `pool`
 * is freshly synced. */
export function checkSelection(chosen: { instanceId: string; model: string; variant?: string }, effort: string | undefined, pool: PoolResponse, facts: EngineFactsOf): Parsed<ModelSelection> {
  const entry = pool.entries.find((candidate) => candidate.instanceId === chosen.instanceId && candidate.model === chosen.model && candidate.variant === "");
  const refuse = (why: string): Parsed<ModelSelection> => ({ ok: false, error: `${chosen.instanceId} · ${chosen.model} ${why}.\n${alternatives(pool, chosen.instanceId)}` });
  if (!entry) return refuse("is not in the model pool");
  if (entry.status !== "in_pool") return refuse("is not in the model pool: the owner removed it");
  if (!entry.available) return refuse(`cannot run now (${entry.unavailableReason ?? "unavailable"})`);
  return freeze(chosen, effort, facts);
}

/** A pool key with the effort asked for, if the engine takes both. */
function freeze(chosen: { instanceId: string; model: string; variant?: string }, effort: string | undefined, facts: EngineFactsOf): Parsed<ModelSelection> {
  const engine = facts(chosen.instanceId, chosen.model);
  if (!engine) return { ok: false, error: `${chosen.instanceId} · ${chosen.model} cannot run now.` };
  if (chosen.variant && !engine.variants.includes(chosen.variant)) {
    return { ok: false, error: `${chosen.model} has no variant ${chosen.variant}${engine.variants.length ? `; it offers ${engine.variants.join(", ")}` : ""}.` };
  }
  if (effort !== undefined && (!isEffortLevel(effort) || !engine.effortLevels?.includes(effort))) {
    return { ok: false, error: `${chosen.instanceId} does not take effort ${effort}${engine.effortLevels?.length ? `; it takes ${engine.effortLevels.join(", ")}` : ""}.` };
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

/** How a run's selection was made: the router's decision when a role
 * routed it, null for a bot's explicit pick outside any role. */
export interface RoutedSelection {
  selection: ModelSelection;
  source: SelectionSource;
  roleId: string | null;
  decision: RouteDecisionDraft | null;
}

/** The lead asking, and the selection it runs on itself (for vendor
 * neutrality). */
export interface RouteRequesterInfo {
  botId: string;
  selection?: { instanceId: string; model: string };
}

/** The selection a delegated run is frozen on. A role (named, or the one
 * role the bot serves) routes through the router; otherwise the lead's
 * explicit pick is checked against the pool. Refusals are written for the
 * lead: entries by candidate id, no brand. */
export function routeSelection(request: DelegateRequest, world: RouterWorld, roles: readonly RolePolicy[], requester: RouteRequesterInfo, facts: EngineFactsOf): Parsed<RoutedSelection> {
  const policy = policyFor({ ...(request.role ? { role: request.role } : {}), ...(request.toBotId ? { botId: request.toBotId } : {}) }, roles);
  if (!policy.ok) return policy;
  let pick: PoolKey | undefined;
  if (request.selection) {
    const resolved = resolvePick(world.pool, request.selection);
    if (!resolved.ok) return resolved;
    pick = resolved.value;
  }
  if (!policy.value) {
    if (!pick) {
      return { ok: false, error: `Name the role this run serves (role: ${roles.map((role) => role.roleId).join(", ")}) so Hattera can route it${request.toBotId ? "; this teammate serves no role, or more than one" : ""}. Or pass a selection.` };
    }
    if (request.tier) return { ok: false, error: `A tier routes within a role: name the role this run serves (role: ${roles.map((role) => role.roleId).join(", ")}).` };
    const checked = checkSelection(pick, request.effort, world.pool, facts);
    return checked.ok ? { ok: true, value: { selection: checked.value, source: "lead", roleId: null, decision: null } } : checked;
  }
  const decided = decide(world, {
    role: policy.value,
    profile: { ...(request.highRisk ? { highRisk: true } : {}), ...(request.tier ? { tier: request.tier } : {}) },
    requestedBy: { kind: "lead", botId: requester.botId },
    requesterVendor: requesterVendorOf(world.pool, requester.selection),
    ...(pick ? { pick } : {}),
    ...(request.reason ? { reason: request.reason } : {}),
    brandFree: leadLabel,
  });
  if (!decided.ok) return { ok: false, error: refusalText(world, decided, requesterVendorOf(world.pool, requester.selection)) };
  const frozen = freeze(decided.decision.chosen, request.effort, facts);
  if (!frozen.ok) return frozen;
  return { ok: true, value: { selection: frozen.value, source: selectionSourceOf(decided.decision), roleId: policy.value.roleId, decision: decided.decision } };
}

/** The worker's first message: the brief, and how to report back when the
 * worker's engine can mount the tool. */
export function briefText(request: DelegateRequest, runId: string, canSubmit: boolean): string {
  const { brief } = request;
  return [
    `[Delegated run ${runId}: ${request.title}]`,
    `Goal: ${brief.goal}`,
    ...(brief.scopeIn ? [`In scope: ${brief.scopeIn}`] : []),
    ...(brief.scopeOut ? [`Out of scope: ${brief.scopeOut}`] : []),
    ...(brief.files?.length ? [`Files: ${brief.files.join(", ")}`] : []),
    `Done when: ${brief.doneCheck}`,
    "",
    canSubmit
      ? `When you finish, call submit_result once: status (done, partial, blocked, too_big or failed), a summary of at most ${RESULT_SUMMARY_LIMIT} characters, the artifacts you produced, open questions, and a proposed split if the task is too big. Only that result goes back; this thread keeps your full work.`
      : `End with a short summary of what you did, at most ${RESULT_SUMMARY_LIMIT} characters: only your last message goes back.`,
  ].join("\n");
}

function cut(summary: string): Pick<DelegatedResult, "summary" | "truncated"> {
  return summary.length > RESULT_SUMMARY_LIMIT ? { summary: summary.slice(0, RESULT_SUMMARY_LIMIT), truncated: true } : { summary };
}

/** submit_result's internal body (camelCase). */
export function parseSubmittedResult(body: unknown): Parsed<DelegatedResult> {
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
  return {
    ok: true,
    value: {
      status,
      ...cut(summary),
      artifacts: artifacts.value,
      openQuestions: openQuestions.value,
      proposedSplit: ((split ?? []) as { title: string; goal: string }[]).map((item) => ({ title: text(item.title).slice(0, MAX_LIST_ITEM), goal: text(item.goal).slice(0, MAX_BRIEF_FIELD) })),
    },
  };
}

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
}

const selectionText = (run: Run) => `${run.requested.instanceId} · ${run.requested.model}${run.requested.variant ? ` (${run.requested.variant})` : ""}${run.requested.effort ? `, effort ${run.requested.effort}` : ""}`;
const actualText = (run: Run) => run.actualModel === null ? "unknown" : `${run.actualModel} (${run.actualSource === "engine_reported" ? "engine reported" : "switch acknowledged"})`;

/** What the lead reads: short, structured, and stamped by the harness. */
export function leadReport(run: Run, outcome: { result: DelegatedResult } | { failureClass: string; failure: string }, figures: RunFigures): string {
  const head = "result" in outcome
    ? `Delegated run finished [run id: ${run.id}] [thread id: ${run.threadId ?? "none"}]`
    : `Delegated run failed (${outcome.failureClass}) [run id: ${run.id}] [thread id: ${run.threadId ?? "none"}]`;
  const tokens = figures.tokens ? `${figures.tokens.input} in, ${figures.tokens.output} out` : "not reported";
  const duration = figures.durationMs === null ? "not started" : `${Math.round(figures.durationMs / 1000)}s`;
  const lines = [head, `requested: ${selectionText(run)} · actual: ${actualText(run)}`, `tokens: ${tokens} · duration: ${duration}`];
  if ("result" in outcome) {
    const { result } = outcome;
    lines.push(`status: ${result.status}${result.status === "unstructured" ? " (the worker ended without submit_result; its last message, cut)" : ""}`);
    lines.push(`summary: ${result.summary}${result.truncated ? " [cut]" : ""}`);
    if (result.artifacts.length) lines.push(`artifacts: ${result.artifacts.join(", ")}`);
    if (result.openQuestions.length) lines.push(`open questions: ${result.openQuestions.join(" | ")}`);
    if (result.proposedSplit.length) lines.push(`proposed split: ${result.proposedSplit.map((slice, index) => `${index + 1}. ${slice.title}: ${slice.goal}`).join(" ")}`);
  } else {
    lines.push(`failure: ${outcome.failure.slice(0, RESULT_SUMMARY_LIMIT)}`);
  }
  lines.push("The full transcript stays in the run's thread.");
  return lines.join("\n");
}

/** How a worker's turn ended, as the runtime saw it. */
export interface WorkerOutcome {
  ok: boolean;
  reply: string;
  failure: string;
}

export interface Delegations {
  /** A queued run for a new delegated thread. */
  open(input: { botId: string; roleId?: string; threadId: string; requested: RequestedSelection; selectionSource?: SelectionSource; routeDecisionId?: string; reason?: string }): Run;
  /** The handoff that will start the run, so a handoff that never starts
   * ends its run. */
  bindHandoff(runId: string, handoffId: string): void;
  /** The handoff was refused after the run was opened. */
  abandon(runId: string, why: string): void;
  /** The delegation run that owns this thread, in any status. */
  owning(threadId: string): Run | null;
  /** The worker's turn is about to start. */
  starting(threadId: string): Run | null;
  /** The live run of this worker in this thread, if any. */
  live(threadId: string, botId: string): Run | null;
  /** The worker's submit_result. Refused unless its run is live. */
  submit(threadId: string, botId: string, result: DelegatedResult): Parsed<Run>;
  noteTokens(threadId: string, botId: string, input: number, output: number): void;
  /** The worker's turn ended: finish the run, and what the lead reads in
   * place of the raw reply. Null when the thread is no delegated run. */
  settle(threadId: string, outcome: WorkerOutcome): WorkerOutcome | null;
  /** A handoff ended without its turn running (dropped, expired, refused). */
  handoffEnded(handoffId: string, status: string, why: string | undefined): Run | null;
}

/** Whether an engine instance is signed out right now (the registry's last
 * snapshot); false when nothing says so. */
export type EngineSignedOut = (instanceId: string) => boolean;

export function createDelegations(runs: RunStore, engineSignedOut: EngineSignedOut, now: () => number = Date.now): Delegations {
  // In process only: a restart marks every unfinished run interrupted (the
  // runs boot pass), so nothing here has to outlive the process.
  const submitted = new Map<string, DelegatedResult>();
  const tokens = new Map<string, { input: number; output: number }>();
  const handoffs = new Map<string, string>();

  const owning = (threadId: string): Run | null => runs.list({ threadId, kind: "delegation" }).at(-1) ?? null;
  const forget = (runId: string) => {
    submitted.delete(runId);
    tokens.delete(runId);
    for (const [handoff, run] of handoffs) if (run === runId) handoffs.delete(handoff);
  };
  const durationOf = (run: Run): number | null => {
    const started = runs.transitions(run.id).find((transition) => transition.toStatus === "running");
    return started ? now() - started.at : null;
  };

  return {
    open({ botId, roleId, threadId, requested, selectionSource, routeDecisionId, reason }) {
      return runs.create({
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
      });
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
      return run?.status === "queued" ? runs.transition(run.id, "running", { reason: "dispatched" }) : null;
    },
    live(threadId, botId) {
      const run = runs.liveRunFor(threadId, botId);
      return run?.kind === "delegation" ? run : null;
    },
    submit(threadId, botId, result) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run || run.kind !== "delegation") return { ok: false, error: "this thread has no live delegated run" };
      if (submitted.has(run.id)) return { ok: false, error: "this run already submitted its result" };
      submitted.set(run.id, result);
      return { ok: true, value: run };
    },
    noteTokens(threadId, botId, input, output) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run || run.kind !== "delegation") return;
      const sum = tokens.get(run.id) ?? { input: 0, output: 0 };
      tokens.set(run.id, { input: sum.input + input, output: sum.output + output });
    },
    settle(threadId, outcome) {
      const run = owning(threadId);
      if (!run || (run.status !== "running" && run.status !== "queued")) return null;
      const figures: RunFigures = { tokens: tokens.get(run.id) ?? null, durationMs: durationOf(run) };
      try {
        if (!outcome.ok) {
          const failureClass = failureClassOf(outcome.failure, engineSignedOut(run.requested.instanceId));
          const partial = submitted.get(run.id);
          const failed = runs.transition(run.id, "failed", { failureClass, reason: outcome.failure.slice(0, 500), ...(partial ? { result: partial } : {}) });
          return { ok: false, reply: "", failure: leadReport(failed, { failureClass, failure: outcome.failure }, figures) };
        }
        const result = submitted.get(run.id) ?? unstructuredResult(outcome.reply);
        const finished = result.status === "failed"
          ? runs.transition(run.id, "failed", { failureClass: "worker_reported", reason: "the worker reported failed", result })
          : runs.transition(run.id, "succeeded", { result });
        return { ok: true, reply: leadReport(finished, { result }, figures), failure: outcome.failure };
      } finally {
        forget(run.id);
      }
    },
    handoffEnded(handoffId, status, why) {
      const runId = handoffs.get(handoffId);
      if (!runId) return null;
      const run = runs.get(runId);
      forget(runId);
      if (run?.status !== "queued") return null;
      if (status === "error") {
        const failure = why ?? "the handoff could not start";
        return runs.transition(runId, "failed", { failureClass: failureClassOf(failure, engineSignedOut(run.requested.instanceId)), reason: failure.slice(0, 500) });
      }
      return runs.transition(runId, "cancelled", { reason: `handoff ${status}${why ? `: ${why.slice(0, 400)}` : ""}` });
    },
  };
}
