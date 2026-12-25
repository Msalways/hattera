// The commit a run's work is measured from: one for each result, for the
// change it reports (delegated.ts WorkspaceStamp), the changed files its
// checks take and what it did to its own checks (checks.ts, check-own.ts).
//
// - In a slice, the commit the work copy was made at; in an integration work
//   copy, which many runs share, the commit this run began at.
// - Work of others merged in since is not this run's: when the head holds a
//   newer commit of the default branch or of an integration branch, the work
//   starts there.
// - `start`: where this run began in a slice an earlier run worked in, when
//   that is another commit. A test an earlier run left is there for this one
//   to pass, not to change.
//
// Every commit here is one Hattera wrote down in its database: where a run
// began (`run_starts`), where it made a work copy from the default branch
// before the run began, and the integration heads it checked. No branch or
// other ref is read, since those say what whoever wrote them last wanted.
// With nothing written down, the work starts where its copy was made.
import { runGit, GitError } from "./git.ts";
import type { GitKind } from "./git-kind.ts";
import type { WorkCopyGit } from "./own-git.ts";
import type { ProjectStore } from "./projects.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";

export interface WorkBaseDeps {
  workspaces: Pick<WorkspaceStore, "get" | "list" | "runStarts">;
  projects: Pick<ProjectStore, "get">;
  gitKind: Pick<GitKind, "withGit" | "settled">;
}

export interface WorkBase {
  base: string;
  /** Other merged-in commits, when more than one line of others' work was:
   * a file that is as it is in one of them is not this work's either. */
  merged: string[];
  start: string | null;
}

async function ask(git: WorkCopyGit, args: string[]): Promise<string | null> {
  try {
    return (await runGit(git.gitDir, args, git.options())).trim();
  } catch (error) {
    // Exit 1 is git's "no": no common commit, no ancestor.
    if (error instanceof GitError && error.exitCode === 1) return null;
    throw error;
  }
}

const isAncestor = async (git: WorkCopyGit, older: string, newer: string): Promise<boolean> =>
  older === newer || (await ask(git, ["merge-base", "--is-ancestor", older, newer])) !== null;

/** Null when the commit the work started at is not known. */
export async function workBase(deps: WorkBaseDeps, workspace: Workspace, runId: string | null, head: string): Promise<WorkBase | null> {
  await deps.gitKind.settled(workspace.id);
  const starts = deps.workspaces.runStarts(workspace.id);
  // Asked for no run, it is about the last that worked here.
  const began = (runId === null ? starts.at(-1) : starts.find((start) => start.runId === runId)) ?? null;
  const from = workspace.purpose === "integration" ? began?.sha ?? workspace.baseSha : workspace.baseSha;
  if (from === null) return null;
  const branch = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId)?.defaultBranch;
  const others = deps.workspaces.list({ projectId: workspace.projectId, componentId: workspace.componentId }).filter((other) => other.id !== workspace.id);
  const integrated = others.flatMap((other) => (other.purpose === "integration" && other.headSha !== null ? [other.headSha] : []));
  const main = began === null ? [] : others.flatMap((other) => (other.purpose !== "review" && other.baseRef === branch && other.baseSha !== null && other.createdAt <= began.at ? [other.baseSha] : []));
  // Where earlier runs left this work copy: its own work, wherever it went.
  const earlier = [...new Set(starts.map((start) => start.sha))].filter((sha) => sha !== workspace.baseSha);
  return deps.gitKind.withGit(workspace.id, async (git) => {
    const held = new Set<string>();
    const consider = async (tip: string, mayHoldOwn: boolean) => {
      const shared = await ask(git, ["merge-base", head, tip]);
      if (!shared || shared === from || held.has(shared) || !(await isAncestor(git, from, shared))) return;
      if (!mayHoldOwn) for (const sha of earlier) if (await isAncestor(git, sha, shared)) return;
      held.add(shared);
    };
    for (const tip of new Set(integrated)) await consider(tip, true);
    for (const tip of new Set(main)) await consider(tip, false);
    const newest: string[] = [];
    for (const one of held) {
      let older = false;
      for (const other of held) if (other !== one && await isAncestor(git, one, other)) older = true;
      if (!older) newest.push(one);
    }
    const [base = from, ...merged] = newest;
    const start = workspace.purpose !== "integration" && began !== null && !(await isAncestor(git, began.sha, base)) ? began.sha : null;
    return { base, merged, start };
  });
}
