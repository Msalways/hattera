// The commit a run's work is measured from: one for each result, for the
// change it reports (delegated.ts WorkspaceStamp), the changed files its
// checks take and what it did to its own checks (checks.ts, check-own.ts).
//
// - In a slice, the commit the work copy was made at; in an integration work
//   copy, which many runs share, the commit this run began at.
// - Work of others merged in since is not this run's: when the head holds a
//   newer commit of the default branch, or of an integration branch as
//   Hattera last recorded it, the work starts there. Which commits those are
//   is never read from the work's own history.
// - `start`: where this run began in a slice an earlier run worked in, when
//   that is another commit. A test an earlier run left is there for this one
//   to pass, not to change.
import { runGit, GitError } from "./git.ts";
import type { GitKind } from "./git-kind.ts";
import type { WorkCopyGit } from "./own-git.ts";
import type { ProjectStore } from "./projects.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";

export interface WorkBaseDeps {
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  projects: Pick<ProjectStore, "get">;
  gitKind: Pick<GitKind, "withGit" | "settled" | "runStartHead">;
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
    // Exit 1 is git's "no": no such ref, no common commit, no ancestor.
    if (error instanceof GitError && error.exitCode === 1) return null;
    throw error;
  }
}

export const isAncestor = async (git: WorkCopyGit, older: string, newer: string): Promise<boolean> =>
  older === newer || (await ask(git, ["merge-base", "--is-ancestor", older, newer])) !== null;

/** Null when the commit the work started at is not known. */
export async function workBase(deps: WorkBaseDeps, workspace: Workspace, runId: string | null, head: string): Promise<WorkBase | null> {
  await deps.gitKind.settled(workspace.id);
  const began = runId === null ? null : await deps.gitKind.runStartHead(workspace.id, runId);
  const from = workspace.purpose === "integration" ? began ?? workspace.baseSha : workspace.baseSha;
  if (from === null) return null;
  const branch = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId)?.defaultBranch;
  const integrated = deps.workspaces.list({ projectId: workspace.projectId, componentId: workspace.componentId })
    .filter((other) => other.id !== workspace.id && other.purpose === "integration" && other.headSha !== null).map((other) => other.headSha!);
  return deps.gitKind.withGit(workspace.id, async (git) => {
    const main = branch ? await ask(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]) : null;
    const held = new Set<string>();
    for (const tip of new Set([...(main ? [main] : []), ...integrated])) {
      const shared = await ask(git, ["merge-base", head, tip]);
      if (shared && shared !== from && await isAncestor(git, from, shared)) held.add(shared);
    }
    const newest: string[] = [];
    for (const one of held) {
      let older = false;
      for (const other of held) if (other !== one && await isAncestor(git, one, other)) older = true;
      if (!older) newest.push(one);
    }
    const [base = from, ...merged] = newest;
    const start = workspace.purpose !== "integration" && began !== null && !(await isAncestor(git, began, base)) ? began : null;
    return { base, merged, start };
  });
}
