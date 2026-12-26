// The lead reads its runs from records (P2-11): `list_runs` and `get_run`.
//
// Tool contract (plan section 5, tools): concise by default, detailed on
// request; paginated; every answer capped. A lead sees the runs it asked
// for, and every run in the trees of those runs (reruns and recoveries keep
// the requester; a worker's own delegations are in its root's tree).
//
// Every run names its project relative to the asking thread (run-project.ts):
// work counts as done only in the project it was done in. list_runs opens
// with the asker's runs per registered project and takes a project filter.
import { RESULT_SUMMARY_LIMIT, type DelegatedResult } from "./delegate.ts";
import type { CheckState } from "../../shared/check-state.ts";
import { checkStateLine, checkStateShort } from "../workspaces/check-state.ts";
import { NOT_KNOWN_INDEPENDENT } from "./independence.ts";
import { riskLine } from "./risk.ts";
import type { Run, RunStatus } from "./runs.ts";
import type { Segment } from "./segments.ts";

const STATUSES: readonly RunStatus[] = ["queued", "running", "waiting", "suspended", "paused_by_human", "succeeded", "completed_with_held", "failed", "cancelled", "interrupted"];
export const CONCISE_PAGE = 20;
export const DETAILED_PAGE = 5;
/** No answer is longer than this. */
export const RUN_TOOL_CAP = 6_000;

export interface ListRunsQuery {
  root?: string;
  /** Only runs in this project: an id or a name, resolved by the caller. */
  project?: string;
  status?: RunStatus;
  /** Created at or after, ms since the epoch. */
  since?: number;
  page: number;
  detailed: boolean;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function parseListRuns(body: unknown): Parsed<ListRunsQuery> {
  const raw = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const status = text(raw.status);
  if (status && !STATUSES.includes(status as RunStatus)) return { ok: false, error: `status is one of ${STATUSES.join(", ")}` };
  let since: number | undefined;
  if (raw.since !== undefined) {
    since = typeof raw.since === "number" ? raw.since : Date.parse(text(raw.since));
    if (!Number.isFinite(since)) return { ok: false, error: "since is a date and time, such as 2026-12-17T09:00:00Z" };
  }
  const page = raw.page === undefined ? 1 : Number(raw.page);
  if (!Number.isInteger(page) || page < 1) return { ok: false, error: "page is 1 or more" };
  const format = text(raw.responseFormat) || "concise";
  if (format !== "concise" && format !== "detailed") return { ok: false, error: "response_format is concise or detailed" };
  const root = text(raw.root);
  const project = text(raw.project);
  if (project.length > 200 || /[\r\n]/.test(project)) return { ok: false, error: "project is one project's id or name" };
  return { ok: true, value: { ...(root ? { root } : {}), ...(project ? { project } : {}), ...(status ? { status: status as RunStatus } : {}), ...(since !== undefined ? { since } : {}), page, detailed: format === "detailed" } };
}

/** Whether `botId` may read this run: it asked for it, or for its root. */
export function readableBy(run: Run, botId: string, rootOf: (id: string) => Run | null): boolean {
  if (run.requester?.botId === botId) return true;
  return run.rootRunId !== run.id && rootOf(run.rootRunId)?.requester?.botId === botId;
}

const cap = (value: string) => (value.length > RUN_TOOL_CAP ? `${value.slice(0, RUN_TOOL_CAP - 20)}\n[cut at ${RUN_TOOL_CAP} characters]` : value);
const oneLine = (value: string, max: number) => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What a status line adds after the status: the wait, the reason it was
 * interrupted, or the failure class. */
function statusDetail(run: Run): string {
  const detail = run.waitKind ?? run.interruptReason ?? run.failureClass;
  return detail ? `${run.status} (${detail})` : run.status;
}

const who = (run: Run) => run.roleId ?? (run.botId ? `bot ${run.botId}` : run.kind);
const resultOf = (run: Run) => (run.result ?? null) as DelegatedResult | null;

/** Where a run's review stands: a run whose own status ended but whose
 * review chain still goes reads "in review", not done (0082). */
const reviewText = (run: Run, view: RunsView) => (run.reviewState === "none" ? ""
  : run.reviewState === "pending" ? " · in review"
    : run.reviewState === "grouped" ? " · unreviewed: deferred to its review group (awaits request_review)"
      : ` · review ${run.reviewState}${run.reviewState === "passed" && view.independentlyReviewed?.(run) === false ? `, ${NOT_KNOWN_INDEPENDENT}` : ""}`);

/** A result Hattera took without the worker's word (C12): the lead sees
 * it was checked by Hattera, not reported done. */
const unverifiedText = (run: Run) => (resultOf(run)?.status === "done_unverified" ? " · done_unverified (no submit_result; Hattera took its commits as done)" : "");

/** What the views add to each run, read once per answer by the caller. */
export interface RunsView {
  /** Each run's project relative to the asking thread (run-project.ts
   * projectLabels). */
  projects?: ReadonlyMap<string, string>;
  /** Detailed: a run's component and branch, read only for the runs a
   * page shows. */
  place?: (run: Run) => string;
  /** How a run's work was checked (check-gate.ts), or null. A list
   * line names the state alone; a detailed answer, all of it. */
  checkState?: (run: Run) => CheckState | null;
  /** Whether a passed review of the run's work is stored as independent. */
  independentlyReviewed?: (run: Run) => boolean;
  /** list_runs' first line: the asker's runs per project. */
  counts?: string;
}

const projectPart = (run: Run, view: RunsView) => (view.projects?.has(run.id) ? ` · ${view.projects.get(run.id)!}` : "");

function conciseLine(run: Run, view: RunsView): string {
  const state = view.checkState?.(run) ?? null;
  return `- ${run.id} · ${statusDetail(run)}${unverifiedText(run)}${state ? ` · ${checkStateShort(state)}` : ""}${reviewText(run, view)} · ${who(run)} · risk ${run.risk.level} (${run.risk.source})${projectPart(run, view)}`;
}

/** Where a run worked: its component and branch, from its workspace and
 * the stamp on its result. */
export function placeText(run: Pick<Run, "result">, workspace: { componentId: string; branch: string | null } | null): string {
  const branch = (run.result as DelegatedResult | null)?.workspace?.branch ?? workspace?.branch ?? null;
  return workspace ? `component: ${workspace.componentId} · branch: ${branch ?? "none"}` : "component: none · branch: none (it worked in no workspace)";
}

function detailedBlock(run: Run, segments: readonly Segment[] | null, chain: readonly string[] = [], view: RunsView = {}): string {
  const result = resultOf(run);
  const state = view.checkState?.(run) ?? null;
  const lines = [
    `run ${run.id} · ${statusDetail(run)}${reviewText(run, view)} · ${who(run)}${run.botId && run.roleId ? ` on bot ${run.botId}` : ""}`,
    ...(view.projects?.has(run.id) ? [`${view.projects.get(run.id)!}${view.place ? ` · ${view.place(run)}` : ""}`] : []),
    `requested: ${run.requested.instanceId} · ${run.requested.model}${run.requested.variant ? ` (${run.requested.variant})` : ""} · actual: ${run.actualModel ?? "unknown"}`,
    `thread: ${run.threadId ?? "none"} · created ${new Date(run.createdAt).toISOString()} · updated ${new Date(run.updatedAt).toISOString()}`,
    ...(run.previousRunId ? [`replaces run ${run.previousRunId}`] : []),
    ...(run.rootRunId !== run.id ? [`root run ${run.rootRunId}`] : []),
    riskLine(run.risk),
    ...(result ? [`result: ${result.status} · ${oneLine(result.summary, segments ? RESULT_SUMMARY_LIMIT : 300)}`] : []),
    ...(state ? [checkStateLine(state)] : []),
    ...(segments ? [`turns: ${segments.length}${segments.length ? ` (${segments.map((segment) => `${segment.seq} ${segment.reason}, ${segment.status}${segment.toolCalls ? `, ${segment.toolCalls} tool call(s)` : ""}`).join("; ")})` : ""}`] : []),
    ...chain,
  ];
  return lines.join("\n");
}

/** One page of runs, newest first, after the count line. */
export function listRunsText(runs: readonly Run[], query: ListRunsQuery, view: RunsView = {}): string {
  const counts = view.counts ? `${view.counts}\n` : "";
  if (!runs.length) return `${counts}No runs match.`;
  const size = query.detailed ? DETAILED_PAGE : CONCISE_PAGE;
  const pages = Math.ceil(runs.length / size);
  if (query.page > pages) return `${counts}There are ${runs.length} matching runs on ${pages} page(s); page ${query.page} is past the end.`;
  const newestFirst = [...runs].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  const shown = newestFirst.slice((query.page - 1) * size, query.page * size);
  const body = query.detailed ? shown.map((run) => detailedBlock(run, null, [], view)).join("\n\n") : shown.map((run) => conciseLine(run, view)).join("\n");
  const more = query.page < pages ? `\nPage ${query.page} of ${pages}; page ${query.page + 1} has the next ${Math.min(size, runs.length - query.page * size)}.` : "";
  return cap(`${counts}${runs.length} run(s), newest first:\n${body}${more}`);
}

/** `chain`: what the run's review chain says (review-chain.ts chainLines). */
export function getRunText(run: Run, segments: readonly Segment[], chain: readonly string[] = [], view: RunsView = {}): string {
  return cap(detailedBlock(run, segments, chain, view));
}
