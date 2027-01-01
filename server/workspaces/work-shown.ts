// What a report says about a run's work beyond its counts, read from git by
// Hattera when the result is taken, so that nobody has to go and look:
//
// - `patch`: the change itself, when it is small. A lead that is told "1 file,
//   +1 -1" opens the work to see what it was, and that look costs a step.
// - `holdsNewest`: the default branch, when the work began at its newest
//   commit or has it merged in. One piece of work then has nothing to be
//   combined with.
import { defaultHeads, isBehind } from "./commit-makers.ts";
import type { GitKind } from "./git-kind.ts";
import { redactSecretsInText } from "../redact.ts";
import type { ProjectStore } from "./projects.ts";
import type { Workspace } from "./workspaces.ts";

/** The longest change a report carries. It is the whole change or nothing:
 * half a change reads as all of it. */
export const SHOWN_PATCH_BYTES = 3_000;
/** More lines than fit in SHOWN_PATCH_BYTES: git is not asked for them. */
const SHOWN_PATCH_LINES = 150;

export interface WorkShownDeps {
  projects: Pick<ProjectStore, "get">;
  gitKind: Pick<GitKind, "diff" | "withGit">;
}

export interface WorkShown {
  patch?: string;
  holdsNewest?: string;
}

/** `totals`: the run's change, as its stamp counts it from `base`. */
export async function workShown(deps: WorkShownDeps, workspace: Workspace, work: { base: string; head: string; totals: { files: number; added: number; removed: number } }): Promise<WorkShown> {
  const { base, head, totals } = work;
  const shown: WorkShown = {};
  if (totals.files > 0 && totals.added + totals.removed <= SHOWN_PATCH_LINES) {
    const { files, hunks } = await deps.gitKind.diff(workspace.id, { base, hunks: true, maxHunkBytes: SHOWN_PATCH_BYTES });
    const text = hunks?.text.trimEnd() ?? "";
    // A file git shows no lines of, or a line that looks like a key: what
    // could be shown is not the whole change, so it is not shown.
    if (text && !hunks!.truncated && !files.some((file) => file.binary) && redactSecretsInText(text) === text) shown.patch = text;
  }
  const component = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId);
  // Work for a project with an integration branch of its own still goes there.
  if (workspace.purpose === "slice" && workspace.branch && component && !component.integrationBranch && head !== base) {
    const newest = await deps.gitKind.withGit(workspace.id, async (git) => {
      const heads = await defaultHeads(git.gitDir, git.options(), component.defaultBranch);
      for (const sha of heads) if (!(await isBehind(git, sha, head))) return false;
      return heads.length > 0;
    });
    if (newest) shown.holdsNewest = component.defaultBranch;
  }
  return shown;
}
