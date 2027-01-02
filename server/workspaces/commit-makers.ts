// Who made the commits of a piece of work: the one derivation behind who may
// review it and who is credited for it (server/routing/makers.ts reads it).
//
// The makers of work are whoever made the commits it is, and no others: not
// everybody who ever worked on its branch. Two things are written down, both
// from what Hattera itself saw, never from an author's name or a commit
// message, which a worker writes:
//
// - Who made a commit (`commit_makers`). In a work copy write the runs whose
//   turn is on there, whether they still hold its lease or not, and the owner
//   or Hattera's merge while they hold it. Each change is written down in the
//   transaction that makes it (`writer_changes`), and the work copy is then
//   read, before the next one starts (`readWriters`): the commits that came
//   onto its line (first parents) since the last reading are the writers'
//   then, of all of them when there were several. A reading a stop or a crash
//   cut short is owed, and done first when Hattera starts again.
//   - A commit that came in from another line, by a merge, is not theirs. It
//     has the maker it was recorded with where it was made, or none.
//   - Nor is one that stood at any ref or work copy of the project before
//     they began (a fast-forward, a reset to it).
//   - One that stands in another work copy too may have been made there.
//   - New commits in the place of ones they took out (an amended or rebased
//     one) are also the makers' of those, and commits made over what an
//     earlier holder had left uncommitted are also that holder's.
//   - One dated in a time when nobody wrote there is nobody's known, also when
//     it is read only later.
//   - Nobody wrote there: nobody is known to have made it. A commit the owner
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
// makers too, found by git's patch id over its changed lines alone.
//
// What this cannot tell, and what it then says:
// - Commits nobody is recorded for that reached the default branch while the
//   worker that merged them was at work: could not tell, also later. Work
//   that recorded runs made and that landed there meanwhile has its makers.
// - Commits made by hand while nobody holds the work copy: could not tell. In
//   the second a turn ends, or between a crash in the middle of one and the
//   next start, they count as that run's.
// - A worker's own side branch, merged back: seen only once it is merged,
//   when nothing sets it apart from work brought in: could not tell.
//   The same for one it made before its turn began and later went on from.
// - A copy that was also changed, or several commits of another work copy put
//   into one: only who made the copy is known. Where the two runs are linked
//   (one asked for the other, or redoes it), both are kept from reviewing
//   (server/routing/makers.ts); for work not linked, nothing says so.
import { createHash } from "node:crypto";

import type { CommitMaker, CommitStore, Reading } from "./commit-store.ts";
import { GitError, GitOutputError, runGit, type RunGitOptions } from "./git.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { canonicalPath } from "./real-path.ts";
import type { Workspace } from "./workspaces.ts";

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

/** The commits' changes without those that change no line and no binary file:
 * two of them would compare as one. */
function withContent(changes: string): string {
  const kept: string[][] = [];
  let commit: string[] = [];
  let content = false;
  let inHunk = false;
  const close = () => { if (content) kept.push(commit); };
  for (const line of changes.split("\n")) {
    if (/^[0-9a-f]{40,64}$/.test(line)) {
      close();
      [commit, content, inHunk] = [[], false, false];
    } else if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk ? /^[+-].*\S/.test(line) : line.startsWith("Binary files ")) content = true;
    commit.push(line);
  }
  close();
  return kept.map((one) => `${one.join("\n")}\n`).join("");
}

/** The patch id of each commit that changes something, from its changed lines
 * alone: what stands beside them, and where, differs from copy to copy. Null
 * when they are too large to compare. No message is read. */
async function patchIds(gitDir: string, options: RunGitOptions, shas: readonly string[]): Promise<Map<string, string> | null> {
  if (!shas.length) return new Map();
  try {
    const changes = withContent(await runGit(gitDir, ["diff-tree", "--stdin", "--root", "-p", "--unified=0", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"],
      { ...options, input: `${shas.join("\n")}\n`, maxOutputBytes: PATCH_OUTPUT_BYTES }));
    const ids = lines(await runGit(gitDir, ["patch-id", "--stable"], { ...options, input: changes }));
    return new Map(ids.map((line) => line.split(" ") as [string, string]).map(([patch, sha]) => [sha, patch]));
  } catch (error) {
    if (error instanceof GitOutputError) return null;
    throw error;
  }
}

/** The commits at the head of the project's other work copies. */
async function otherHeads(gitDir: string, options: RunGitOptions, path: string | null, passing: string): Promise<string[]> {
  const own = path === null ? null : canonicalPath(path);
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

interface WorkCopyAt {
  place: Pick<Workspace, "id" | "projectId" | "componentId">;
  path: string;
  /** Branches of copies Hattera made to run checks on. */
  passing: string;
}

/** The commits that are the writers' since `before`, each with its makers. */
async function newCommits(commits: CommitStore, gitDir: string, options: RunGitOptions, before: Reading, head: string, { place, path, passing }: WorkCopyAt) {
  const without = ["--not", before.head, ...before.defaults];
  const list = async (args: string[]) => lines(await runGit(gitDir, ["rev-list", ...args], options));
  const dated = new Map((await list(["--first-parent", "--format=%H %ct", head, ...without])).filter((line) => !line.startsWith("commit ")).map((line) => line.split(" ")).map(([sha, at]) => [sha!, Number(at) * 1000]));
  const found = [...dated.keys()].filter((sha) => !commits.seenBy(sha, before.id));
  // Made while nobody wrote there: after the last one stopped, and before this
  // was read. A date is in whole seconds, so it must be so for all of them.
  const isQuiet = (sha: string) => before.quiet.some(({ from, to }) => dated.get(sha)! > from && (to === null || dated.get(sha)! + 999 < to));
  const nobodys = found.filter(isQuiet).map((sha) => ({ sha, patch: null, makers: ["unknown" as const, ...before.leftBy] as CommitMaker[] }));
  const onLine = found.filter((sha) => !isQuiet(sha));
  return [...nobodys, ...await writersCommits(commits, gitDir, options, before, head, { place, path, passing }, onLine)];
}

/** Those of the commits on the work copy's line that the writers made. */
async function writersCommits(commits: CommitStore, gitDir: string, options: RunGitOptions, before: Reading, head: string, { place, path, passing }: WorkCopyAt, onLine: readonly string[]): Promise<{ sha: string; patch: string | null; makers: CommitMaker[] }[]> {
  const without = ["--not", before.head, ...before.defaults];
  const list = async (args: string[]) => lines(await runGit(gitDir, ["rev-list", ...args], options));
  if (!onLine.length) return [];
  if (before.writers.every((writer) => writer === "merge")) return onLine.map((sha) => ({ sha, patch: null, makers: ["merge" as const] }));
  // What stood anywhere before they began came from there, however it got in.
  const input = [head, `^${before.head}`, ...commits.stoodBy(place, before.id).map((sha) => `^${sha}`)].join("\n");
  const since = new Set(lines(await runGit(gitDir, ["rev-list", "--ignore-missing", "--stdin"], { ...options, input: `${input}\n` })));
  const fresh = onLine.filter((sha) => since.has(sha));
  if (!fresh.length) return [];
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

/** Reads the work copy if who writes there changed since it was last read, and
 * records who made what came in. Who that was is not asked now: it was written
 * down when it changed, so a reading that comes late, or only after Hattera
 * was started again, says the same. `read` runs git there with an index of
 * every file (untracked ones too). One that fails stays owed. */
export async function readWriters(commits: CommitStore, at: WorkCopyAt & { defaultBranch: string },
  read: (work: (gitDir: string, options: RunGitOptions) => Promise<void>) => Promise<void>): Promise<void> {
  const before = commits.last(at.place.id);
  if (before !== null && !before.owed) return;
  const next = before?.now ?? [];
  const newest = commits.newest(at.place.id);
  await read(async (gitDir, options) => {
    const head = (await runGit(gitDir, ["rev-parse", "HEAD"], options)).trim();
    const defaults = await defaultHeads(gitDir, options, at.defaultBranch);
    const refs = lines(await runGit(gitDir, ["for-each-ref", "--format=%(objectname) %(objecttype) %(*objectname) %(*objecttype)"], options)).flatMap((line) => {
      const [sha, type, tagged, taggedType] = line.split(" ");
      return type === "commit" ? [sha!] : taggedType === "commit" ? [tagged!] : [];
    });
    const heads = [...new Set([head, ...refs, ...await otherHeads(gitDir, options, null, at.passing)])];
    const differs = await runGit(gitDir, ["diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", "HEAD"], options);
    const uncommitted = differs === "" ? null : createHash("sha256").update(differs).digest("hex");
    const written = before !== null && before.writers.length > 0;
    const made = written && head !== before.head ? await newCommits(commits, gitDir, options, before, head, at) : [];
    // What is uncommitted and was not there before is the writers'.
    const theirs = written && uncommitted !== before.uncommitted ? before.writers.filter((writer) => writer !== "merge") : [];
    const leftBy = uncommitted === null ? [] : [...new Set([...theirs, ...before?.leftBy ?? []])];
    // Somebody began before this was read: it no longer says what was there.
    if (commits.newest(at.place.id) !== newest) return;
    commits.put(at.place, next, { head, defaults, uncommitted, leftBy, heads, covers: before?.covers ?? 0 }, before === null ? undefined : { began: before.id, made });
  });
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
  const unknown = new Set(found.filter((sha) => !own.has(sha) && !commits.makersOf(sha).length));
  const empty = unknown.size ? await emptyMerges(git, range, unknown) : new Set<string>();
  commits.setWork(id, { base, head, commits: found.filter((sha) => !empty.has(sha)) });
}

/** Who made a piece of work, asked while its writer is still at it: what is
 * recorded, and for a commit that came in since the last reading what the
 * next one will say. Nothing is recorded: a reading in the middle of a turn
 * would count what its worker did to the default branch as having been there
 * before. What cannot be told is "unknown". */
export async function workMakers(commits: CommitStore, git: WorkCopyGit, at: WorkCopyAt, workId: string): Promise<CommitMaker[]> {
  const work = commits.workOf(workId);
  if (!work) return ["unknown"];
  const known = new Map(work.commits.map((sha) => [sha, commits.recordedFor(sha)]));
  const before = commits.last(at.place.id);
  if (before && !before.owed && before.writers.length && [...known.values()].some((makers) => !makers.length)) {
    for (const { sha, patch, makers } of await newCommits(commits, git.gitDir, git.options(), before, work.head, at)) {
      if (known.get(sha)?.length === 0) known.set(sha, [...makers, ...commits.copiesOf(sha, patch)]);
    }
  }
  return [...new Set([...known.values()].flatMap((makers) => (makers.length ? makers : ["unknown" as const])))];
}

/** Those of the commits that are merges holding what git makes of their two
 * sides and nothing else: their content is their parents', whose makers are
 * asked for. A git that cannot say so in one call names none. */
async function emptyMerges(git: WorkCopyGit, range: readonly string[], among: ReadonlySet<string>): Promise<Set<string>> {
  const merges = lines(await runGit(git.gitDir, ["rev-list", "--merges", "--format=%H %T %P", ...range], git.options()))
    .filter((line) => !line.startsWith("commit ")).map((line) => line.split(" ")).filter(([sha, , ...parents]) => among.has(sha!) && parents.length === 2);
  if (!merges.length) return new Set();
  let made: string[];
  try {
    const input = merges.map(([, , one, other]) => `${one} ${other}\n`).join("");
    made = (await runGit(git.gitDir, ["merge-tree", "--write-tree", "-z", "--no-messages", "--stdin"], git.options({ input }))).split("\0\0").filter(Boolean);
  } catch (error) {
    if (error instanceof GitError) return new Set();
    throw error;
  }
  // One answer for each, in order: 1 and the tree when it merges cleanly.
  if (made.length !== merges.length) return new Set();
  return new Set(merges.filter(([, tree], index) => made[index] === `1\0${tree}`).map(([sha]) => sha!));
}

/** Where the default branch is now, and the branch it follows elsewhere. */
export async function defaultHeads(gitDir: string, options: RunGitOptions, defaultBranch: string): Promise<string[]> {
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
