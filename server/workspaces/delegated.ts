// Delegated runs in workspaces (P2-20): which workspace a `delegate` call's
// `workspace` argument names, found or made, and the rules on who may work
// where.
//
// - slice: one workspace per (project, component, slice key), outliving its
//   runs. A writer-class run only. Made on a new branch (the lead's, or
//   `hattera/<slice key>`) from the component's default branch.
// - review: a read-only checkout at an exact commit (the lead's `sha`, else
//   the head the related run's result was stamped with). A reader-class run
//   only; it takes no lease.
// - integration: the component's one integration workspace, whose lease is
//   the merge lock. A writer-class run only.
// - workspace_id: an existing workspace, by the same class rules.
// The lease itself is taken when the run's turn is about to start
// (spine.ts delegatedRunLeaseGate), so a second writer waits in line.
import type { WriterClass } from "../../shared/routing.ts";
import type { GitKind } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import { WorkspaceError, type Workspace, type WorkspacePurpose, type WorkspaceStore } from "./workspaces.ts";

export type WorkspaceAsk =
  | { workspaceId: string }
  | { project: string; component?: string; purpose: "slice" | "review" | "integration"; sliceKey?: string; branch?: string; sha?: string };

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const KEY = /^[A-Za-z0-9][\w.-]{0,79}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[\w./-]{1,120}(?<![./])$/;
const SHA = /^[0-9a-f]{7,64}$/;
/** Workspaces a run can be given. */
const USABLE = new Set(["ready", "active", "idle", "queued-for-merge", "merging", "merged"]);

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The `workspace` argument of `delegate` (camelCase body). */
export function parseWorkspaceAsk(value: unknown): Parsed<WorkspaceAsk | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "workspace is an object: {workspace_id} or {project, purpose, slice_key}" };
  const raw = value as Record<string, unknown>;
  const workspaceId = text(raw.workspaceId);
  if (workspaceId) {
    if (Object.keys(raw).some((key) => key !== "workspaceId")) return { ok: false, error: "workspace_id names an existing workspace on its own" };
    return { ok: true, value: { workspaceId } };
  }
  const project = text(raw.project);
  const purpose = text(raw.purpose);
  if (!project) return { ok: false, error: "workspace needs a project (or a workspace_id)" };
  if (purpose !== "slice" && purpose !== "review" && purpose !== "integration") return { ok: false, error: "workspace purpose is slice, review or integration" };
  const sliceKey = text(raw.sliceKey);
  const branch = text(raw.branch);
  const sha = text(raw.sha).toLowerCase();
  const component = text(raw.component);
  if (purpose === "slice" && !sliceKey) return { ok: false, error: "a slice workspace needs a slice_key: the same key finds the same workspace again" };
  if (sliceKey && !KEY.test(sliceKey)) return { ok: false, error: "slice_key is letters, digits, dot, dash and underscore, at most 80" };
  if (branch && (purpose !== "slice" || !BRANCH.test(branch))) return { ok: false, error: purpose === "slice" ? "branch is a plain branch name" : "only a slice names its branch" };
  if (sha && (purpose !== "review" || !SHA.test(sha))) return { ok: false, error: purpose === "review" ? "sha is a commit id" : "only a review names a commit" };
  return { ok: true, value: { project, purpose, ...(component ? { component } : {}), ...(sliceKey ? { sliceKey } : {}), ...(branch ? { branch } : {}), ...(sha ? { sha } : {}) } };
}

export interface ResolveDeps {
  projects: Pick<ProjectStore, "list" | "get">;
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  gitKind: Pick<GitKind, "create" | "createReview" | "integration">;
}

/** What the run is: its role's writer class (a run with no role writes), and
 * the head its related run's result was stamped with. */
export interface RunFacts {
  writerClass: WriterClass;
  relatedHeadSha: string | null;
}

function needsClass(purpose: WorkspacePurpose, writerClass: WriterClass): string | null {
  if (purpose === "review") return writerClass === "reader" ? null : `a ${writerClass}-class run does not review; a review checkout is for a reader-class run (a verifier)`;
  return writerClass === "writer" ? null : `a ${writerClass}-class run does not write; give it a review checkout instead (purpose review)`;
}

/** The workspace the run works in: found, or made. */
export async function resolveWorkspace(deps: ResolveDeps, ask: WorkspaceAsk, run: RunFacts): Promise<Workspace> {
  if ("workspaceId" in ask) {
    const workspace = deps.workspaces.get(ask.workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${ask.workspaceId}`);
    if (!USABLE.has(workspace.state)) throw new WorkspaceError(409, `workspace ${ask.workspaceId} is ${workspace.state}${workspace.stateReason ? ` (${workspace.stateReason})` : ""}`);
    const refused = needsClass(workspace.purpose, run.writerClass);
    if (refused) throw new WorkspaceError(409, refused);
    return workspace;
  }
  const refused = needsClass(ask.purpose, run.writerClass);
  if (refused) throw new WorkspaceError(409, refused);
  const project = deps.projects.get(ask.project) ?? deps.projects.list().find((found) => found.name === ask.project) ?? null;
  if (!project) throw new WorkspaceError(404, `there is no project ${ask.project}; the owner registers projects in Settings, Projects`);
  const component = ask.component
    ? project.components.find((found) => found.componentId === ask.component)
    : project.components.length === 1 ? project.components[0] : undefined;
  if (!component) {
    throw new WorkspaceError(400, ask.component ? `project ${project.name} has no component ${ask.component}` : `project ${project.name} has several components; name one (${project.components.map((found) => found.componentId).join(", ")})`);
  }
  if (ask.purpose === "integration") return deps.gitKind.integration(project.id, component.componentId);
  if (ask.purpose === "review") {
    const sha = ask.sha ?? run.relatedHeadSha;
    if (!sha) throw new WorkspaceError(400, "a review needs the commit to review: a sha, or a related_run whose result carries its head");
    return deps.gitKind.createReview({ projectId: project.id, componentId: component.componentId, sha, ...(ask.sliceKey ? { sliceKey: ask.sliceKey } : {}) });
  }
  const sliceKey = ask.sliceKey!;
  const existing = deps.workspaces.list({ projectId: project.id, componentId: component.componentId })
    .find((found) => found.purpose === "slice" && found.sliceKey === sliceKey && USABLE.has(found.state));
  if (existing) return existing;
  const made = await deps.gitKind.create({ projectId: project.id, componentId: component.componentId, purpose: "slice", branch: ask.branch ?? `hattera/${sliceKey}`, sliceKey });
  if (made.state !== "ready") throw new WorkspaceError(409, `the slice workspace was made but its setup did not finish: ${made.stateReason ?? made.state}`);
  return made;
}

/** What the harness stamps on a workspace run's result: where it worked,
 * the commit it left, and the change against the merge base. */
/** The project a delegated run works on, kept with the run (0072) for its
 * knowledge: the lead's `project`, which must be the workspace's when the
 * run has one, else the workspace's; none when neither names one. */
export function runProject(asked: string | undefined, workspace: Pick<Workspace, "projectId"> | null): Parsed<string | undefined> {
  if (asked && workspace && workspace.projectId !== asked) {
    return { ok: false, error: `project ${asked} is not the project of the workspace the run works in (${workspace.projectId})` };
  }
  return { ok: true, value: asked ?? workspace?.projectId };
}

export interface WorkspaceStamp {
  workspaceId: string;
  purpose: WorkspacePurpose;
  branch: string | null;
  headSha: string;
  diff: { files: number; added: number; removed: number };
}

export function stampLine(stamp: WorkspaceStamp | undefined, workspaceId: string | null): string {
  if (!workspaceId) return "workspace: none (not isolated)";
  if (!stamp) return `workspace: ${workspaceId} (no result was submitted, so nothing was stamped)`;
  const where = stamp.branch ? `${stamp.branch}` : `${stamp.purpose} checkout`;
  return `workspace: ${where} [${stamp.workspaceId}] head ${stamp.headSha.slice(0, 12)} · ${stamp.diff.files} file(s) +${stamp.diff.added} -${stamp.diff.removed}`;
}
