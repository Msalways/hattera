// Who made the commits of a piece of work: the one derivation behind who may
// review it and who is credited for it (server/routing/makers.ts reads it).
//
// The makers of work are whoever made the commits it is, and no others: not
// everybody who ever worked on its branch. Two things are written down, both
// from what Hattera itself saw, never from an author's name or a commit
// message, which a worker writes:
//
// - Who made a commit (`commit_makers`). Whoever may write in a work copy
//   holds its lease. Each time that changes, the work copy is read before
//   the next one starts (`readWriter`): the commits that came onto its line
//   (first parents) since the last reading are the holder's then.
//   - A commit that came in from another line, by a merge, is not theirs. It
//     has the maker it was recorded with where it was made, or none.
//   - One recorded before they began is not theirs either (a fast-forward).
//   - One that stands in another work copy too may have been made there.
//   - New commits in the place of ones they took out (an amended or rebased
//     one) are also the makers' of those, and commits made over what an
//     earlier holder had left uncommitted are also that holder's.
//   - Nobody held it: nobody is known to have made it. A commit the owner
//     makes while they hold the lease is theirs; without it, it cannot be
//     told from one a program left behind made.
// - Which commits a piece of work is (`work_ranges`): for a run's result,
//   from where the work is measured (work-base.ts) to its head (noteWork);
//   for a review group, from the integration as it was before the first
//   covered slice came in, to the reviewed head (groupBase).
//
// What is on the default branch is not under review. A worker can move that
// branch: engines write the project's refs, and Hattera asks no remote. So
// only a head Hattera read before the commits came into the work copy says
// they are from there. A merge from another line that adds nothing to its two
// sides has no maker of its own; what it brought in has.
//
// A copy of a commit (a cherry-pick, a rebase elsewhere) has its original's
// makers too, found by git's patch id.
//
// What this cannot tell, and what it then says:
// - Commits nobody is recorded for that reached the default branch while the
//   worker that merged them was at work: could not tell, also later. Work
//   that recorded runs made and that landed there meanwhile has its makers.
// - Commits made by hand while nobody holds the work copy: could not tell.
// - A worker's own side branch, merged back: seen only once it is merged,
//   when nothing sets it apart from work brought in: could not tell.
// - A copy that was also changed, or several commits of another work copy put
//   into one: only who made the copy is known.
import { createHash } from "node:crypto";

import type { CommitMaker, CommitStore, Reading } from "./commit-store.ts";
import { GitError, GitOutputError, runGit, type RunGitOptions } from "./git.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { canonicalPath } from "./real-path.ts";
import type { WorkspaceStore } from "./workspaces.ts";

const lines = (text: string) => text.split("\n").filter(Boolean);

/** git's answer, or null for its "no" (exit 1). */
export async function askGit(gitDir: string, args: string[], options: RunGitOptions): Promise<string | null> {
  try {
    return (await runGit(gitDir, args, options)).trim();
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return null;
    throw error;
  }
}
export const isBehind = async (git: Pick<WorkCopyGit, "gitDir" | "options">, older: string, newer: string): Promise<boolean> =>
  older === newer || (await askGit(git.gitDir, ["merge-base", "--is-ancestor", older, newer], git.options())) !== null;

/** The most the changes of the commits read at once may print. */
const PATCH_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The patch id of each commit that changes something; null when they are too
 * large to compare. Only the changes are read, no message. */
async function patchIds(gitDir: string, options: RunGitOptions, shas: readonly string[]): Promise<Map<string, string> | null> {
  if (!shas.length) return new Map();
  try {
    const changes = await runGit(gitDir, ["diff-tree", "--stdin", "--root", "-p", "--unified=3", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"],
      { ...options, input: `${shas.join("\n")}\n`, maxOutputBytes: PATCH_OUTPUT_BYTES });
    const ids = lines(await runGit(gitDir, ["patch-id", "--stable"], { ...options, input: changes }));
    return new Map(ids.map((line) => line.split(" ") as [string, string]).map(([patch, sha]) => [sha, patch]));
  } catch (error) {
    if (error instanceof GitOutputError) return null;
    throw error;
  }
}

/** The commits at the head of the project's other work copies. */
async function otherHeads(gitDir: string, options: RunGitOptions, path: string, passing: string): Promise<string[]> {
  const own = canonicalPath(path);
  return (await runGit(gitDir, ["worktree", "list", "--porcelain"], options)).split("\n\n").flatMap((entry) => {
    const said = (key: string) => lines(entry).find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    const [folder, head, branch] = [said("worktree"), said("HEAD"), said("branch")];
    // A copy Hattera made of this very work, to run its checks on.
    if (!folder || !head || /^0+$/.test(head) || branch?.startsWith(`refs/heads/${passing}`) || canonicalPath(folder) === own) return [];
    return [head];
  });
}

export interface NotedWork {
  /** The run whose result it is, or the review chain of a group. */
  id: string;
  head: string;
  base: string;
  merged?: readonly string[];
  /** The work copies whose own work it is. */
  copies: readonly string[];
}

/** The commits that are the holders' since `before`, each with its makers. */
async function newCommits(commits: CommitStore, gitDir: string, options: RunGitOptions, before: Reading, head: string, path: string, passing: string) {
  const without = ["--not", before.head, ...before.defaults];
  const list = async (args: string[]) => lines(await runGit(gitDir, ["rev-list", ...args], options));
  const fresh = (await list(["--first-parent", head, ...without])).filter((sha) => !commits.seenBy(sha, before.id));
  if (!fresh.length) return [];
  if (before.writers.every((writer) => writer === "merge")) return fresh.map((sha) => ({ sha, patch: null, makers: ["merge" as const] }));
  const makers = new Set<CommitMaker>([...before.writers.filter((writer) => writer !== "merge"), ...before.leftBy]);
  if (!(await isBehind({ gitDir, options: () => options }, before.head, head))) {
    for (const sha of await list([before.head, "--not", head, ...before.defaults])) {
      const made = commits.makersOf(sha);
      for (const maker of made.length ? made : ["unknown" as const]) if (maker !== "merge") makers.add(maker);
    }
  }
  const others = await otherHeads(gitDir, options, path, passing);
  const here = others.length ? new Set(await list([head, ...without, ...others])) : null;
  const patches = await patchIds(gitDir, options, fresh);
  return fresh.map((sha) => ({ sha, patch: patches?.get(sha) ?? null, makers: [...makers, ...(patches === null || (here && !here.has(sha)) ? ["unknown" as const] : [])] }));
}

/** Reads the work copy if who may write there changed since it was last read,
 * and records who made what came in. `read` runs git there with an index of
 * every file (untracked ones too). A reading that fails is recorded with who
 * writes next, so the next one knows of everybody who did since. `passing`: branches of
 * copies Hattera made to run checks on. */
export async function readWriter(workspaces: Pick<WorkspaceStore, "writer" | "commits">, { workspaceId, defaultBranch, path, passing }: { workspaceId: string; defaultBranch: string; path: string; passing: string },
  read: (work: (gitDir: string, options: RunGitOptions) => Promise<void>) => Promise<void>): Promise<void> {
  const { commits } = workspaces;
  const next = workspaces.writer(workspaceId);
  const before = commits.last(workspaceId);
  if (before !== null && !before.stale && before.writer === next) return;
  try {
    await read(async (gitDir, options) => {
      const head = (await runGit(gitDir, ["rev-parse", "HEAD"], options)).trim();
      const defaults = await defaultHeads(gitDir, options, defaultBranch);
      const differs = await runGit(gitDir, ["diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", "HEAD"], options);
      const uncommitted = differs === "" ? null : createHash("sha256").update(differs).digest("hex");
      const held = before !== null && before.writers.length > 0;
      const made = held && head !== before.head ? await newCommits(commits, gitDir, options, before, head, path, passing) : [];
      // What is uncommitted and was not there before is the holders'.
      const theirs = held && uncommitted !== before.uncommitted ? before.writers : [];
      const leftBy = uncommitted === null ? [] : [...new Set([...theirs, ...before?.leftBy ?? []])];
      commits.put(workspaceId, next, { head, defaults, uncommitted, leftBy }, before === null ? undefined : { began: before.id, made });
    });
  } catch (error) {
    commits.put(workspaceId, next, null);
    throw error;
  }
}

/** Records which commits a piece of work is: those of `head` that `base` and
 * `merged` do not hold, without what came from the default branch, and
 * without the merges on it that hold nothing of their own. */
export async function noteWork(commits: CommitStore, git: WorkCopyGit, { id, head, base, merged = [], copies }: NotedWork): Promise<void> {
  const list = async (args: readonly string[]) => lines(await runGit(git.gitDir, ["rev-list", ...args], git.options()));
  const range = [head, "--not", base, ...merged];
  let found = await list(range);
  const all = new Set(found);
  for (const { sha, held } of commits.defaultHeads(copies)) {
    if (held === null || !all.has(sha)) continue;
    const from = new Set(await list([sha, "--not", base, ...merged, ...held]));
    found = found.filter((commit) => !from.has(commit));
  }
  const own = new Set(await list(["--first-parent", ...range]));
  const empty = new Set<string>();
  for (const sha of found) if (!own.has(sha) && !commits.makersOf(sha).length && await addsNothing(git, sha)) empty.add(sha);
  commits.setWork(id, { base, head, commits: found.filter((sha) => !empty.has(sha)) });
}

/** Whether a commit is a merge that holds what git makes of its two sides and
 * nothing else: its content is its parents', whose makers are asked for. */
async function addsNothing(git: WorkCopyGit, sha: string): Promise<boolean> {
  const [tree, ...parents] = (await runGit(git.gitDir, ["show", "-s", "--format=%T %P", sha], git.options())).trim().split(" ");
  if (parents.length !== 2) return false;
  try {
    return (await runGit(git.gitDir, ["merge-tree", "--write-tree", "--no-messages", parents[0]!, parents[1]!], git.options())).trim() === tree;
  } catch (error) {
    // A conflict somebody settled, or a git that cannot tell.
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** Where the default branch is now, and the branch it follows elsewhere. */
async function defaultHeads(gitDir: string, options: RunGitOptions, defaultBranch: string): Promise<string[]> {
  const ref = `refs/heads/${defaultBranch}`;
  const upstream = (await runGit(gitDir, ["for-each-ref", "--format=%(upstream)", ref], options)).trim();
  const heads = await Promise.all([ref, ...(upstream ? [upstream] : [])].map((name) => askGit(gitDir, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], options)));
  return [...new Set(heads.filter((sha): sha is string => sha !== null))];
}

/** Where a review group's work begins in the integration branch at `head`:
 * the commit its line was at before the first covered slice came in. A slice
 * that is on that line itself (work done there, a fast-forward) begins where
 * its own work is measured from. */
export async function groupBase(git: WorkCopyGit, head: string, covered: readonly { head: string; base: string }[]): Promise<string> {
  let from = head;
  for (const slice of covered) {
    // It left no commit: nothing of it came in.
    if (slice.head === slice.base) continue;
    const line = lines(await runGit(git.gitDir, ["rev-list", "--first-parent", head, "--not", slice.head], git.options()));
    // Newest first, and each one after the first that holds it does too.
    let [holds, not] = [-1, line.length];
    while (not - holds > 1) {
      const middle = (holds + not) >> 1;
      if (await isBehind(git, slice.head, line[middle]!)) holds = middle;
      else not = middle;
    }
    const before = holds === -1 ? null : await askGit(git.gitDir, ["rev-parse", "--verify", "--quiet", `${line[holds]!}^1`], git.options());
    const begins = before === null || before === slice.head ? slice.base : before;
    from = (await askGit(git.gitDir, ["merge-base", from, begins], git.options())) ?? begins;
  }
  return from;
}
