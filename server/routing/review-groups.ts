// `request_review` (assurance-routing plan section 5.4 "Split work", C3;
// 0083): the lead asks Hattera for one review of a review group's
// integration. review-chain.ts holds the group records and the chain.
//
// The lead names the group (its own label, per conversation) and the
// integration workspace, or the project and component, whose current head
// the review reads. For that component:
// - every slice of the group there must have ended (a slice still going
//   would be left out of the review);
// - the slices that delivered work (done, done_unverified, or a lasting
//   partial) are the ones covered, each merged into the integration head:
//   one that is not is named, to integrate first;
// - the chain covers those slices (and, for a high-risk slice reviewed on
//   its own, the run its own chain reviewed last); its risk is the highest
//   of theirs, its rounds and diversity the policy frozen on that slice's
//   root at that risk; its anchor is the covered slice that ended last.
// One request per component: a multi-component group has one review per
// component's integration workspace. A request for a head already reviewed,
// or while that workspace's review goes, returns that chain: a replayed
// call never starts a second review.
import { GIT_WORKTREE_KIND, type GitKind } from "../workspaces/git-kind.ts";
import { integrationBranchFor } from "../workspaces/integrate.ts";
import type { ProjectStore } from "../workspaces/projects.ts";
import type { Workspace, WorkspaceState, WorkspaceStore } from "../workspaces/workspaces.ts";
import { deliveredWork } from "./assurance.ts";
import { REVIEW_GROUP, type DelegatedResult } from "./delegate.ts";
import type { ReviewChain, ReviewChains, ReviewGroup } from "./review-chain.ts";
import { riskAbove } from "./risk.ts";
import type { Run, RunStore } from "./runs.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RequestReviewAsk {
  group: string;
  workspaceId?: string;
  project?: string;
  component?: string;
}

/** request_review's internal body (camelCase): the group, and the
 * integration workspace or the project and component, nothing else. */
/** request_review with a run_id alone: the lead's word on work it was given to
 * read (assurance.ts testsToRead). Null when the call is about a group. */
export function readRunOf(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { runId, ...rest } = body as Record<string, unknown>;
  return typeof runId === "string" && runId.trim() && Object.values(rest).every((value) => value === undefined) ? runId.trim() : null;
}

export function parseRequestReview(body: unknown): Parsed<RequestReviewAsk> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => !["group", "workspaceId", "project", "component"].includes(key));
  if (unknown.length) return { ok: false, error: `request_review takes group, workspace_id, project and component only (not ${unknown.join(", ")})` };
  const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
  const group = text("group");
  if (!REVIEW_GROUP.test(group)) return { ok: false, error: "group is the review_group label you gave your delegations" };
  const workspaceId = text("workspaceId");
  const project = text("project");
  const component = text("component");
  if (!workspaceId && !project) return { ok: false, error: "name the integration: workspace_id from your integrate result, or project (and component when it has several)" };
  if (workspaceId && (project || component)) return { ok: false, error: "give workspace_id, or project and component, not both" };
  if (component && !project) return { ok: false, error: "component goes with project" };
  return { ok: true, value: { group, ...(workspaceId ? { workspaceId } : {}), ...(project ? { project } : {}), ...(component ? { component } : {}) } };
}

export interface RequestReviewDeps {
  runs: Pick<RunStore, "get" | "askedBy">;
  chains: Pick<ReviewChains, "groupByLabel" | "groupMembers" | "chainOfWork" | "startGroup">;
  workspaces: Pick<WorkspaceStore, "get" | "list" | "lease">;
  gitKind: Pick<GitKind, "head" | "contains">;
  projects: Pick<ProjectStore, "get" | "list">;
}

export type RequestReviewOutcome =
  | { ok: true; chain: ReviewChain; created: boolean; group: ReviewGroup; workspace: Workspace; covered: Run[] }
  | { ok: false; status: number; error: string };

const LIVE_WORKSPACE: ReadonlySet<WorkspaceState> = new Set(["ready", "active", "idle", "queued-for-merge", "merging", "merged"]);
const UNFINISHED: readonly Run["status"][] = ["queued", "running", "waiting", "suspended", "paused_by_human"];
const stampOf = (run: Run) => (run.result as DelegatedResult | null)?.workspace ?? null;
const short = (sha: string) => sha.slice(0, 12);
const refuse = (status: number, error: string): RequestReviewOutcome => ({ ok: false, status, error });

/** Whether the workspace is an integration workspace of the lead's: the
 * component's own integration branch, Hattera's branch of one of its tasks,
 * or one its runs worked in (integrate's rule). */
function yours(deps: RequestReviewDeps, workspace: Workspace, mine: readonly Run[]): boolean {
  const ownerSet = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId)?.integrationBranch ?? null;
  return workspace.branch === ownerSet || mine.some((run) => run.workspaceId === workspace.id || workspace.branch === integrationBranchFor(run.rootRunId));
}

/** The integration workspace the ask names, or why not. */
async function targetOf(deps: RequestReviewDeps, ask: RequestReviewAsk, mine: readonly Run[], members: readonly { run: Run; head: string }[]): Promise<Workspace | string> {
  const usable = (workspace: Workspace | null): workspace is Workspace =>
    workspace !== null && workspace.purpose === "integration" && workspace.kind === GIT_WORKTREE_KIND && LIVE_WORKSPACE.has(workspace.state);
  if (ask.workspaceId) {
    const workspace = deps.workspaces.get(ask.workspaceId);
    if (!usable(workspace) || !yours(deps, workspace, mine)) return `there is no integration workspace ${ask.workspaceId} among your tasks'`;
    return workspace;
  }
  const project = deps.projects.get(ask.project!) ?? deps.projects.list().find((found) => found.name === ask.project) ?? null;
  if (!project) return `there is no project ${ask.project}`;
  const component = ask.component ? project.components.find((found) => found.componentId === ask.component)
    : project.components.length === 1 ? project.components[0] : undefined;
  if (!component) return ask.component ? `project ${project.name} has no component ${ask.component}` : `project ${project.name} has several components (${project.components.map((found) => found.componentId).join(", ")}): name one`;
  // The lead's integration workspaces there that hold every slice of the
  // group in that component.
  const inComponent = members.filter(({ run }) => {
    const slice = run.workspaceId ? deps.workspaces.get(run.workspaceId) : null;
    return slice?.projectId === project.id && slice.componentId === component.componentId;
  });
  const found: Workspace[] = [];
  for (const workspace of deps.workspaces.list({ projectId: project.id, componentId: component.componentId })) {
    if (!usable(workspace) || !yours(deps, workspace, mine)) continue;
    let all = true;
    for (const member of inComponent) all = all && await deps.gitKind.contains(workspace.id, member.head);
    if (all) found.push(workspace);
  }
  if (found.length === 1) return found[0]!;
  if (!found.length) return `no integration workspace of yours in ${project.name} (${component.componentId}) holds the group's slices yet: integrate them first`;
  return `several integration workspaces in ${project.name} (${component.componentId}) hold the group's slices (${found.map((workspace) => `${workspace.id} on ${workspace.branch}`).join(", ")}): give workspace_id`;
}

/** request_review: see the file comment. */
export async function requestReview(deps: RequestReviewDeps, lead: { botId: string; threadId: string }, ask: RequestReviewAsk): Promise<RequestReviewOutcome> {
  const group = deps.chains.groupByLabel(lead, ask.group);
  if (!group) return refuse(404, `there is no review group "${ask.group}" among the runs you delegated from this conversation`);
  const members = deps.chains.groupMembers(group.id);
  // The run whose work stands for each slice: its own chain's last rework,
  // when it was reviewed on its own (high risk), else the slice itself.
  const delivered = members.filter((run) => run.status === "succeeded" && deliveredWork((run.result ?? null) as DelegatedResult | null)).map((run) => {
    const own = deps.chains.chainOfWork(run.id);
    const work = own && !own.groupId && own.id === run.id ? deps.runs.get(own.workRunId) ?? run : run;
    return { run, work, head: stampOf(work)?.headSha ?? null };
  });
  const placed = delivered.filter((entry): entry is typeof entry & { head: string } => entry.head !== null);
  const mine = deps.runs.askedBy(lead.botId, {});
  const target = await targetOf(deps, ask, mine, placed.map(({ work, head }) => ({ run: work, head })));
  if (typeof target === "string") return refuse(404, target);
  const where = `${target.id} (${target.branch ?? "integration"})`;
  const inTarget = (run: Run) => {
    const slice = run.workspaceId ? deps.workspaces.get(run.workspaceId) : null;
    return slice?.projectId === target.projectId && slice.componentId === target.componentId;
  };
  const going = members.filter((run) => inTarget(run) && UNFINISHED.includes(run.status));
  if (going.length) return refuse(409, `run ${going.map((run) => run.id).join(", ")} of review group "${group.label}" is still ${going[0]!.status}; request the review once every slice of the group in this component has ended`);
  const covered = placed.filter(({ work }) => inTarget(work));
  if (!covered.length) return refuse(409, `review group "${group.label}" has no slice in ${target.projectId} (${target.componentId}) that delivered work to review`);
  const holder = deps.workspaces.lease(target.id)?.holder ?? null;
  if (holder?.startsWith("merge:")) return refuse(409, `integration workspace ${where} is being merged into; request the review once that integrate is done`);
  const head = await deps.gitKind.head(target.id);
  for (const { work, head: sliceHead } of covered) {
    if (!(await deps.gitKind.contains(target.id, sliceHead))) {
      return refuse(409, `run ${work.id}'s slice (at ${short(sliceHead)}) is not merged into integration workspace ${where} yet; integrate it first, then request the review`);
    }
  }
  // The highest risk among the covered slices sets the chain's level; the
  // policy frozen on that slice's root sets its rounds and diversity.
  const highest = covered.reduce((top, entry) => (riskAbove(entry.work.risk.level, top.work.risk.level) ? entry : top));
  const root = highest.run.rootRunId === highest.run.id ? highest.run : deps.runs.get(highest.run.rootRunId);
  const step = root?.assurance?.[highest.work.risk.level] ?? null;
  if (!step || step.review === "off") {
    return refuse(409, `review group "${group.label}" is ${highest.work.risk.level} risk in ${target.projectId} (${target.componentId}), and its checking policy reviews nothing at that risk`);
  }
  // The anchor: the covered slice that ended last; its root holds the
  // chain's review and rework runs.
  const anchor = covered.reduce((last, entry) => (entry.work.updatedAt >= last.work.updatedAt ? entry : last)).work;
  const { chain, created } = deps.chains.startGroup({
    group, workspaceId: target.id, headSha: head, anchor, risk: highest.work.risk.level, rounds: step.rounds, diversity: step.diversity,
    covered: covered.flatMap(({ run, work }) => (run.id === work.id ? [run.id] : [run.id, work.id])),
  });
  return { ok: true, chain, created, group, workspace: target, covered: covered.map(({ work }) => work) };
}

/** What the lead reads back. */
export function requestReviewText(outcome: Extract<RequestReviewOutcome, { ok: true }>): string {
  const { chain, created, group, workspace, covered } = outcome;
  const at = `the integration at ${short(chain.headSha ?? "")} in workspace ${workspace.id} (${workspace.branch ?? "integration"})`;
  if (!created) {
    return chain.state === "pending"
      ? `Review group "${group.label}": its review of ${at} is already under way [review chain ${chain.id}]; Hattera wakes you once when it ends.`
      : `Review group "${group.label}": ${at} was already reviewed [review chain ${chain.id}]: ${chain.state}. Request it again after a new merge or fix moves that head.`;
  }
  return `Review group "${group.label}": Hattera reviews ${at}, covering run ${covered.map((run) => run.id).join(", ")} [review chain ${chain.id}, risk ${chain.risk}, up to ${chain.rounds} rework round(s), in that workspace]. It wakes you once when the review ends; do not check or wait for it in this turn.`;
}
