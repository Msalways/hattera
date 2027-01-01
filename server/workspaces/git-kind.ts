// The git workspace kind, `git_worktree` (P2-19, the coding pack's kind on
// the P2-18 core). Decided by spike SP-6 (rnd/spikes/SP-6-workspaces.md):
// one worktree per workspace, made with an explicit git dir, so the owner's
// `.pgit` repositories work and the branch and refs land in the one shared
// object store.
//
// Rules:
// - Every git call goes through ./git.ts (explicit git dir, argument lists,
//   no shell; no force, hard reset or mirror; no push).
// - A writer workspace needs the component's commit identity. Hattera's own
//   commits carry it with `-c`; engines and the terminal get it as
//   GIT_CONFIG_* variables (`processEnv`). With none set, creating one is
//   refused: the global identity on the owner's machine is a work address.
// - A work copy is read and changed through a git folder of Hattera's own
//   (./own-git.ts), never through the `.git` in it: a worker can write that,
//   and git starts the programs its settings name.
// - Hooks never run from Hattera's calls (core.hooksPath points at an empty
//   folder Hattera owns), and LFS smudge is skipped at checkout.
// - Run refs `refs/hattera/runs/<runId>/start` and `/end` record the
//   worktree's whole state (untracked files included) through a temporary
//   index; they are on no branch, and git.ts refuses any push of them.
// - Diffs come from git against the merge base, through a temporary index,
//   so untracked and binary files are listed and the worktree's own index
//   is never touched.
// - Review checkouts (P2-20, A4) are clones of their own, not linked
//   worktrees: `clone --shared --no-checkout` (the repository's objects
//   borrowed through alternates, so it is cheap), no remote, detached at
//   the reviewed commit, no lease. Their refs, config and index are their
//   own, so nothing a reviewer runs there moves the repository's branches,
//   changes its config or touches a worktree's git admin. Tools may write
//   there (pnpm writes `_tmp_*` files next to package.json, tests write
//   snapshots and caches). `reviewCheck` says whether HEAD left the
//   reviewed commit and which files changed, and submit_result refuses a
//   verdict on that ground (delegate-internal.ts). The checkout is
//   discarded once no run works there and its engine has exited (`remove`,
//   review-checkouts.ts).
// - An integration workspace is one per integration branch: the
//   component's owner-set branch, or one Hattera makes under
//   `hattera/integration/` from the default branch for a task's slices
//   (C8, `integrate`). Its lease is the merge lock.
// - Remove only a clean workspace with nothing unmerged, after writing
//   `refs/hattera/archive/<workspaceId>`, with `worktree remove` (no
//   force) and `branch -d` (never -D). Anything else is kept, with the reason.
//   Two throwaway kinds are the exception, and Hattera deletes the folder
//   it made (checked against its recorded real path) whatever tools left
//   there: a review checkout, and the work copy a try ran in (`discardTry`,
//   try-commands.ts), whose branch goes only while it has no commit of its
//   own.
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { chmod, cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { ProjectComponentView } from "../../shared/projects.ts";
import { cloneShared, GitError, GitOutputError, hasBranch, headBranch, identityEnv, MissingIdentityError, runGit, type GitIdentity, type RunGitOptions } from "./git.ts";
import { filesChanged, INDEX_OUTPUT_BYTES, readIndex, stageWorkCopy, together } from "./fresh-index.ts";
import { headData, innerGitDir, inTheWay, lstatOrNull, readPlain, SUBMODULE_MODE } from "./nested-repos.ts";
import { createOwnGit, LFS_POINTERS, projectSettings, worktreeAdmin, type OwnSource, type WorkCopyGit } from "./own-git.ts";
import { noteWork, readWriters, type NotedWork, workMakers } from "./commit-makers.ts";
import type { CommitMaker } from "./commit-store.ts";
import type { ProjectStore } from "./projects.ts";
import type { LeaseObserver } from "./run-leases.ts";
import { comparablePath, realPath } from "./real-path.ts";
import { retryOnWindowsFileLock } from "../windows-file-lock.ts";
import { workspaceFolder } from "./root.ts";
import type { OwnerSetup } from "./owner-setup.ts";
import type { SandboxedSetup } from "./sandboxed-setup.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

export const GIT_WORKTREE_KIND = "git_worktree";
/** Where Hattera's own integration branches live (C8, `integrate`). */
export const HATTERA_INTEGRATION_PREFIX = "hattera/integration/";
/** The slice key of a work copy made to try a component's commands. */
export const TRY_KEY = "try-commands";
/** The same for one made to run work with the checks it started with
 * (check-rerun.ts). */
export const RERUN_KEY = "start-checks";
export const TRY_BRANCH_PREFIX = "hattera/try/";
/** Whether Hattera made the workspace for a try, or a second run. The key alone does not say
 * so: a lead may name a slice the same. */
export const isTryCopy = (workspace: Pick<Workspace, "purpose" | "sliceKey" | "branch">): boolean =>
  workspace.purpose === "scratch" && (workspace.sliceKey === TRY_KEY || workspace.sliceKey === RERUN_KEY) && (workspace.branch?.startsWith(TRY_BRANCH_PREFIX) ?? false);
/** The repository's own setup file, read from the new worktree. */
export const SETUP_FILE = "hattera.workspace.json";
/** Ignored files to bring into new worktrees, one git pattern per line, read
 * from the main checkout. */
export const INCLUDE_FILE = ".worktreeinclude";
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_HUNK_BYTES = 64 * 1024;

export interface NewGitWorkspace {
  projectId: string;
  componentId: string;
  /** Slices and scratch work get a new branch here; review checkouts and
   * the integration workspace have their own calls (P2-20). */
  purpose: "slice" | "scratch";
  branch: string;
  /** Take the first free name of `branch`, `branch-2`, `branch-3`, ...
   * instead of refusing a branch that exists: for a name Hattera chose
   * (a slice key), not one the lead named. */
  freeBranch?: boolean;
  /** Where the branch starts; the component's default branch when left out. */
  baseRef?: string;
  sliceKey?: string;
}

export interface DiffFile {
  path: string;
  /** git's name-status letter: A, M, D, T. */
  status: string;
  /** Null for a binary file. */
  added: number | null;
  removed: number | null;
  binary: boolean;
}

export interface WorkspaceDiff {
  mergeBase: string;
  files: DiffFile[];
  totals: { files: number; added: number; removed: number };
  /** Only when asked for, cut at the byte bound. */
  hunks?: { text: string; truncated: boolean };
  /** Files with changes of line endings that were left out as asked; one with
   * no other change is in no list above. */
  lineEndings?: string[];
}

export interface NewReviewCheckout {
  projectId: string;
  componentId: string;
  /** The exact commit to review. */
  sha: string;
  sliceKey?: string;
}

/** A review checkout against the commit it was made for (A4). */
export interface ReviewCheck {
  /** The commit the review was given. */
  reviewed: string;
  /** The checkout's HEAD commit now. */
  head: string;
  /** HEAD is on a branch (a symbolic ref), not detached. */
  onBranch: boolean;
  /** HEAD is not the reviewed commit, detached: another commit, or a
   * branch. */
  moved: boolean;
  /** Tracked paths whose state on disk differs from the manifest Hattera
   * recorded right after its checkout (changed, deleted, another kind of
   * entry, a submodule at another commit), and files added to the index
   * since. Sorted. */
  tracked: string[];
  /** New files git does not track, by the repository's own .gitignore
   * files and the owner's global excludes file only, as in `uncommitted`
   * (and any new .gitignore that hides itself). Files those ignore are not
   * checked. Sorted. */
  untracked: string[];
}

export interface GitKindDeps {
  projects: Pick<ProjectStore, "get" | "resolve">;
  workspaces: WorkspaceStore;
  /** The place's workspace root for new workspaces (root.ts). */
  root: string;
  /** Where a workspace stored without its own root lives (made before
   * 0089: root.ts legacyWorkspaceRoot). Defaults to `root`. */
  legacyRoot?: string;
  /** An empty folder inside Hattera's data folder, as git's core.hooksPath
   * for Hattera's own git calls. Not under a worktree root: a run can reach
   * its root through a link, and a hook planted there would run inside the
   * Hattera server on the next merge. The lead review protects the data
   * folder (server/lead-review/data-folder.ts). */
  hooksFolder: string;
  platform?: NodeJS.Platform;
  /** What every work copy waits for first: the engines of an earlier start,
   * which may still write there, are stopped. */
  after?: Promise<unknown> | null;
  /** Why a review checkout may not be discarded yet (a run works there,
   * or its engine process has not exited), or null. `remove` asks it for
   * every caller (review-checkouts.ts reviewCheckoutUse). Without it, a
   * review checkout is discarded whenever asked. */
  reviewInUse?: (workspaceId: string, path: string) => string | null;
  /** Ends the apps' programs that work in a folder which is deleted next, and
   * the engines that rest in it (spine.ts endProgramsAnd). One left running would write into it, and
   * on Windows keep it from going. */
  endProgramsIn?: (folder: string) => Promise<{ ended: number; left: number }>;
  /** Where Hattera's own git folders for its calls on work copies are made
   * (own-git.ts), in the data folder for the same reason. */
  ownGitFolder: string;
  /** Where review checkout manifests are kept, one file per workspace id,
   * outside every checkout: a folder in Hattera's data folder, which the
   * data-folder rule keeps reviewers out of. */
  manifestDir: string;
  /** This Hattera's stable id (the data folder's environment-id): review
   * pins are `refs/hattera/review/<instance>/<workspace id>`, so a
   * repository shared by two Hattera instances keeps each one's pins. */
  instanceId: string;
  /** The most a listing of files no commit holds may print; git.ts's limit
   * when left out. Tests set a small one. */
  untrackedOutputBytes?: number;
  /** Moves a file, link or folder that is set aside; `moveEntry` when left
   * out. Tests set one that fails. */
  moveAside?: (from: string, to: string) => Promise<void>;
  /** Runs the setup command of a component that wants the sandbox: why it
   * failed, or null (sandboxed-setup.ts). With null in its place such a
   * setup is refused. Never left out: a forgotten one would look like a
   * setup that failed. */
  sandboxedSetup: SandboxedSetup | null;
  /** The same for a component that wants none (owner-setup.ts). With null
   * such a setup is refused too. */
  ownerSetup: OwnerSetup | null;
}

export interface GitKind {
  create(input: NewGitWorkspace): Promise<Workspace>;
  /** The workspace's folder on this machine. */
  pathOf(workspaceId: string): string;
  /** The environment for an engine or the terminal in the workspace: the
   * component's identity as GIT_CONFIG_* entries. Refused without one. */
  processEnv(workspaceId: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Writes `refs/hattera/runs/<runId>/<edge>` from the worktree's state.
   * `start` is written once; `end` moves to the latest release. */
  markRun(workspaceId: string, runId: string, edge: "start" | "end"): Promise<string>;
  /** Reads who made what came into the work copy, if who writes there
   * changed since it was last read (commit-makers.ts). Nothing for a review
   * checkout, or a work copy that is gone. */
  noteWriter(workspaceId: string): Promise<void>;
  /** Somebody begins there without waiting longer for the reading: what it
   * would have told is recorded as not known, and it counts no more when it
   * comes. */
  giveUpReading(workspaceId: string): void;
  /** Records which commits a piece of work is (commit-makers.ts), read in
   * the work copy that holds them. */
  noteWork(workspaceId: string, work: NotedWork): Promise<void>;
  /** Who made a run's noted work, while that run still holds the work copy
   * (commit-makers.ts). */
  workMakers(workspaceId: string, workId: string): Promise<CommitMaker[]>;
  /** Resolves when the workspace's queued ref writes are done (the
   * dispatcher awaits this before an engine starts). */
  settled(workspaceId: string): Promise<void>;
  /** Resolves when no ref write or reading of any workspace is under way. */
  idle(): Promise<void>;
  /** Against the merge base with the default branch, the worktree as it is
   * now (uncommitted and untracked files too). `path` limits the hunks to
   * one file (the Changes tab's branch diff, UI-40). `base`: against that
   * commit instead (work-base.ts). `leaveOutLineEndings`: a line whose ending
   * alone changed is no change, and `lineEndings` names the files. */
  diff(workspaceId: string, options?: { hunks?: boolean; maxHunkBytes?: number; path?: string; base?: string; leaveOutLineEndings?: boolean }): Promise<WorkspaceDiff>;
  /** A throwaway review checkout, detached at `sha` (P2-20, A4): a clone
   * of its own that borrows the repository's objects, so tools may write
   * there and nothing they do reaches the repository's branches, config
   * or worktrees. It is discarded when its review ends. No lease. */
  createReview(input: NewReviewCheckout): Promise<Workspace>;
  /** A review checkout now against the commit it was made for (A4). */
  reviewCheck(workspaceId: string): Promise<ReviewCheck>;
  /** An integration workspace: the live one on the branch, or a new one
   * (P2-20). Without `branch`, the component's owner-set integration branch
   * (refused when none is set). A `branch` under `hattera/integration/` is
   * made from the default branch when it does not exist yet (C8). Its
   * lease is the merge lock. */
  integration(projectId: string, componentId: string, options?: { branch?: string }): Promise<Workspace>;
  /** The worktree's HEAD commit now. */
  head(workspaceId: string): Promise<string>;
  /** The HEAD the run's work started from, as it was written down when the run
   * took the workspace's lease; null when it was not. Never read from its
   * `start` ref. */
  runStartHead(workspaceId: string, runId: string): Promise<string | null>;
  /** What the worktree holds that its HEAD commit does not, and whether a
   * merge is stopped half way (MERGE_HEAD). Index flags, a private exclude
   * and a stale file-watcher answer hide nothing here; only .gitignore
   * files and the owner's global excludes file ignore. Two settings are still taken at their word: a content
   * filter (git compares what the filter makes of a file) and the files a
   * sparse checkout leaves out.
   * With `everyFile`, git reads every file, and nothing Hattera knows of them
   * from an earlier call counts: for a reading that ties what tests showed to
   * the commit. Without it, a file changed through a memory map its program
   * still holds may be missed. */
  uncommitted(workspaceId: string, options?: { everyFile?: boolean }): Promise<Uncommitted>;
  /** The files in folders that `uncommitted` names as one entry, by the same
   * ignore rules. A repository of its own in there stays one entry (`x/`). */
  filesInside(workspaceId: string, folders: readonly string[]): Promise<string[]>;
  /** What is uncommitted, as one list of paths. */
  status(workspaceId: string): Promise<{ paths: string[]; merging: boolean }>;
  /** Whether `sha` is HEAD or an ancestor of it. */
  contains(workspaceId: string, sha: string): Promise<boolean>;
  /** Merges `sha` into the worktree's branch with --no-ff and the
   * component's identity (C8). On a conflict or any refusal the merge is
   * aborted and the worktree is back at its previous head, unchanged;
   * `conflicts` lists the paths git could not merge. */
  merge(workspaceId: string, sha: string, message: string, aside: Aside): Promise<{ merged: true; head: string } | { merged: false; conflicts: string[]; reason: string }>;
  /** Moves the branch back to `sha`, an ancestor of HEAD, without force;
   * refused unless HEAD is on the workspace's own branch
   * (`reset --keep`: git refuses rather than lose an uncommitted change). */
  moveBack(workspaceId: string, sha: string, aside: Aside): Promise<void>;
  /** Why the worktree is not on the branch it was made for, with what was
   * found, or null: HEAD must name the branch, not only be at its commit. */
  offBranch(workspaceId: string): Promise<string | null>;
  /** The commit the workspace's branch is at, wherever its HEAD is. */
  branchHead(workspaceId: string): Promise<string>;
  /** Puts an integration worktree back to its HEAD commit after Hattera's
   * own checks, under the merge lock; any other workspace is refused.
   * Nothing is deleted: who wrote a file there cannot be known. The content
   * of changed tracked files is copied to the job's leftovers folder before
   * they are restored, and only then are the files no commit holds read
   * again and moved there, so the ignore rules are the commit's own. Ignored
   * files are not touched. A commit made since `expected` is kept on a ref. */
  setLeftAside(workspaceId: string, expected: string, aside: Aside): Promise<void>;
  /** Aborts a merge stopped half way (MERGE_HEAD present); false when none
   * was. Refused unless HEAD is on the workspace's own branch. */
  abortMerge(workspaceId: string, aside: Aside): Promise<boolean>;
  /** A commit of the worktree's whole state now (untracked files too),
   * through a temporary index, on no ref (SV-04b keeps it under a turn ref). */
  snapshot(workspaceId: string, message: string): Promise<string>;
  /** Those of the files at `paths` (in the work copy, relative) that
   * `uncommitted` leaves out whatever is in them: what the same rules ignore,
   * and what Hattera brought from the main checkout. */
  unseen(workspaceId: string, paths: readonly string[]): Promise<string[]>;
  /** Tracked files and those git does not ignore, each once. */
  listFiles(workspaceId: string): Promise<string[]>;
  /** Runs `work` with Hattera's git on the work copy (own-git.ts), the one
   * way to read it with git from outside this file. A work copy whose git
   * files are not as Hattera made them is refused. */
  withGit<T>(workspaceId: string, work: (git: WorkCopyGit) => Promise<T>): Promise<T>;
  /** Removes a clean, merged workspace; otherwise marks it kept with the
   * reason. Never forces. With `keepBranch` (the owner's OK for a stale,
   * unmerged workspace, P2-21) only the worktree goes: the branch and an
   * archive ref keep its commits, and the workspace is `archived`. */
  remove(workspaceId: string, options?: { keepBranch?: boolean }): Promise<Workspace>;
  /** Deletes a work copy made with TRY_KEY and its branch, whatever the
   * setup and the commands left there. Answers what is still there and why,
   * or null: a folder that could not go (the workspace is `kept`), or a
   * branch with a commit of its own. Any other workspace is refused. */
  discardTry(workspaceId: string): Promise<string | null>;
}

/** What a merge job set aside, filled in as it happens, so it is known also
 * when a later step fails. One per job, given to every step. */
export interface Aside {
  /** Where the files are now; null while there are none. */
  folder: string | null;
  /** What was put there, as it was named in the worktree. */
  files: string[];
  /** Refs that keep commits the checks made. */
  refs: string[];
  /** What the last `setLeftAside` could not clear: still in the worktree. */
  rest: string[];
}
export const newAside = (): Aside => ({ folder: null, files: [], refs: [], rest: [] });

/** What a worktree holds beside its commit. */
export interface Uncommitted {
  /** The commit, read with the changed files. */
  head: string;
  /** Tracked files that differ from the commit, staged or not. */
  tracked: string[];
  /** Files no commit holds (a wholly untracked folder as `folder/`) and neither a .gitignore file nor the owner's
   * global excludes file ignores. */
  untracked: string[];
  merging: boolean;
}

interface Located {
  workspace: Workspace;
  component: ProjectComponentView;
  /** The component's git dir in the main checkout. */
  gitDir: string;
  /** The main checkout. */
  repoRoot: string;
  /** The worktree's folder. */
  path: string;
}

/** The setup command for this platform from the repository's
 * hattera.workspace.json: `{ "setup": { "darwin" | "linux" | "win32" |
 * "default": ["cmd", "arg", ...] } }`. An argument list, never a shell
 * string. */
export function setupCommand(text: string, platform: NodeJS.Platform): string[] | null {
  const parsed = JSON.parse(text) as { setup?: Record<string, unknown> };
  const setup = parsed.setup;
  if (setup === undefined) return null;
  if (typeof setup !== "object" || setup === null) throw new Error(`${SETUP_FILE}: "setup" maps a platform to an argument list`);
  const command = setup[platform] ?? setup.default;
  if (command === undefined) return null;
  if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string" || part === "")) {
    throw new Error(`${SETUP_FILE}: the setup command is a non-empty list of arguments, such as ["pnpm", "install"]; a shell string is not run`);
  }
  return command as string[];
}

function lines(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** States in which a workspace has a worktree to use. */
const USABLE_STATES = new Set(["ready", "active", "idle", "queued-for-merge", "merging", "merged"]);

/** Makes every file and folder under `path` read-only (`writable` false),
 * or gives the owner write access back. The worktree's `.git` pointer is
 * left as it is. Links are not followed. Review checkouts made before A4
 * were read-only; `remove` gives them write access back to delete them. */
export function setTreeWritable(path: string, writable: boolean): void {
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (dir === path && entry === ".git") continue;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (writable) chmodSync(full, stat.mode | 0o200);
        walk(full);
        if (!writable) chmodSync(full, stat.mode & ~0o222);
      } else {
        chmodSync(full, writable ? stat.mode | 0o200 : stat.mode & ~0o222);
      }
    }
  };
  if (writable) chmodSync(path, lstatSync(path).mode | 0o200);
  walk(path);
  if (!writable) chmodSync(path, lstatSync(path).mode & ~0o222);
}


/** The ref that pins a review checkout's commit in its repository (A4). */
/** How `remove` begins its refusal of a review checkout still in use. */
export const REVIEW_IN_USE = "the review checkout is still in use";

export const REVIEW_PIN_PREFIX = "refs/hattera/review/";
/** The pins of one Hattera instance. */
export const reviewPinPrefix = (instanceId: string) => `${REVIEW_PIN_PREFIX}${instanceId}/`;
export const reviewPinRef = (instanceId: string, workspaceId: string) => `${reviewPinPrefix(instanceId)}${workspaceId}`;
/** Why a review checkout made before manifests can give no done. */
export const NO_MANIFEST = "this checkout predates the manifest; ask for a new review";

/** One tracked path of a review checkout as Hattera's own checkout left
 * it on disk (A4): a file's raw bytes and executable bit, a link's target,
 * a submodule's commit, or nothing on disk. Raw, after every conversion the
 * repository asks for (eol, ident, encodings, filter drivers, LFS
 * pointers), so an untouched checkout always matches. */
export type ManifestEntry =
  | { path: string; kind: "file"; hash: string; exec: boolean }
  | { path: string; kind: "link"; target: string }
  | { path: string; kind: "submodule"; commit: string; folder: "empty" | "absent" }
  | { path: string; kind: "missing" };

/** The manifest of a review checkout, written once by createReview. */
export interface ReviewManifest {
  version: 1;
  workspaceId: string;
  sha: string;
  entries: ManifestEntry[];
}

/** Files read at once while hashing a checkout. */
const HASH_CONCURRENCY = 16;

async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await work(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

/** A file's sha256, read as a stream: the server's loop never waits on it. */
function hashFile(file: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    createReadStream(file).on("error", rejectPromise).on("data", (chunk) => hash.update(chunk)).on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/** What is on disk at a path now that is neither a submodule nor a folder. */
export async function diskEntry(root: string, file: string): Promise<ManifestEntry> {
  const full = join(root, file);
  let stat;
  try {
    stat = await lstat(full);
  } catch {
    return { path: file, kind: "missing" };
  }
  if (stat.isSymbolicLink()) return { path: file, kind: "link", target: await readlink(full) };
  if (!stat.isFile()) return { path: file, kind: "missing" };
  return { path: file, kind: "file", hash: await hashFile(full), exec: process.platform !== "win32" && (stat.mode & 0o111) !== 0 };
}

const sameEntry = (a: ManifestEntry, b: ManifestEntry) => JSON.stringify(a) === JSON.stringify(b);

/** The index of a checkout: path, mode and object id of each entry. */
function indexEntries(output: string): { path: string; mode: string; oid: string }[] {
  return lines(output).map((entry) => {
    const tab = entry.indexOf("\t");
    const [mode, oid] = entry.slice(0, tab).split(" ");
    return { path: entry.slice(tab + 1), mode: mode!, oid: oid! };
  });
}

/** Folders a refusal names when a listing is too long. */
const NAMED_FOLDERS = 5;

/** What to say when a listing of files no commit holds is too long to read:
 * which top-level folders hold most of what was read, and what to do. */
function tooMany(what: "untracked" | "ignored", partial: string): WorkspaceError {
  // The last entry may be cut.
  const read = partial.split("\0").slice(0, -1);
  const counts = new Map<string, number>();
  for (const file of read) {
    const top = file.includes("/") ? file.slice(0, file.indexOf("/") + 1) : "the top folder itself";
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const most = [...counts].sort((a, b) => b[1] - a[1]).slice(0, NAMED_FOLDERS).map(([folder, count]) => `${folder} (${count})`);
  return new WorkspaceError(409, `the work copy holds too many ${what} files to list. Of the first ${read.length}, most are in: ${most.join(", ")}. `
    + (what === "untracked" ? "Remove them, or ignore their folder in a committed .gitignore if they are generated" : "Remove them, or ignore their folder as a whole in a committed .gitignore instead of file by file"));
}

/** What `ls-files --others` is told to ignore. */
const ignoreRules = (ownerExcludes: string | null) => ["--exclude-per-directory=.gitignore", ...(ownerExcludes ? [`--exclude-from=${ownerExcludes}`] : [])];

/** Untracked files, a wholly untracked folder as one entry (`folder/`),
 * honouring .gitignore files and, when given, the `ownerExcludes` file.
 * Never `info/exclude` or the checkout's own core.excludesFile: both can be
 * set from inside a checkout, and a file only they ignore is missing from
 * the commit without anyone being told. A new .gitignore that hides itself
 * is listed too. A listing too long to read is refused, never cut. */
async function untrackedFiles(admin: string, git: RunGitOptions, ownerExcludes: string | null = null): Promise<string[]> {
  const rules = ["--directory", ...ignoreRules(ownerExcludes)];
  const list = async (what: "untracked" | "ignored", args: string[]) => {
    try {
      return lines(await runGit(admin, ["ls-files", "--others", ...args, ...rules, "-z"], git));
    } catch (error) {
      if (error instanceof GitOutputError) throw tooMany(what, error.partial);
      throw error;
    }
  };
  const [listed, ignored] = await Promise.all([list("untracked", ["--no-empty-directory"]), list("ignored", ["--ignored"])]);
  return [...new Set([...listed, ...ignored.filter((file) => file === ".gitignore" || file.endsWith("/.gitignore"))])].sort();
}

/** The owner's global excludes file, or null when there is none: the one
 * their global git config names, else git's default place. What only that
 * list ignores (`.DS_Store`, an editor's files) the owner has said is never
 * part of any project, so it is no work a commit misses. Only the value set
 * at global scope counts, so nothing in a checkout's config can name
 * another file; a relative path is not followed, since it would be read
 * from the checkout. Asked of the project's git folder, for what the global
 * config includes by where that is. */
async function ownerExcludesFile(projectGitDir: string, git: RunGitOptions): Promise<string | null> {
  // Every scope is read and the global values picked out: `config --global`
  // reads one global file only, while git itself reads both (~/.gitconfig
  // over ~/.config/git/config). The default place goes along as a setting of
  // its own, so git expands "~" with the home it uses: on Windows that is
  // HOME when set, which os.homedir() does not read.
  const xdg = process.env.XDG_CONFIG_HOME;
  const usual = { "hattera.usualexcludes": xdg ? join(xdg, "git", "ignore") : "~/.config/git/ignore" };
  const fields = (await runGit(projectGitDir, ["config", "--includes", "--show-scope", "-z", "--type=path", "--get-regexp", "^(core\\.excludesfile|hattera\\.usualexcludes)$"],
    { ...git, config: { ...git.config, ...usual } })).split("\0");
  let chosen: string | null = null;
  let fallback = "";
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [key, ...value] = fields[at + 1]!.split("\n");
    // Read in git's order: a later global value wins.
    if (fields[at] === "global" && key === "core.excludesfile") chosen = value.join("\n");
    if (fields[at] === "command" && key === "hattera.usualexcludes") fallback = value.join("\n");
  }
  const file = chosen ?? fallback;
  return isAbsolute(file) && existsSync(file) ? file : null;
}

/** Rounds `setLeftAside` makes: what is not cleared by then (a moved
 * submodule) stays, and is named. */
const ASIDE_PASSES = 3;
/** Under the workspace root: what checks left in integration worktrees, in
 * `<workspace id>/<job id>/`. Hattera never deletes from it. */
export const LEFTOVERS_FOLDER = "leftovers";
/** A commit checks made on an integration branch, kept per job. */
const LEFTOVERS_REF = "refs/hattera/leftovers/";
/** Paths given to one git call. */
const PATHS_PER_CALL = 200;

/** Whether `path` is a symbolic link (a dangling one included). */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Moves a file, a link (as a link) or a folder, also to another disk. */
export async function moveEntry(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true });
  }
}

/** Removes the folder and those in it that hold nothing at all. */
async function removeEmptyFolders(folder: string): Promise<void> {
  if (!(await lstatOrNull(folder))?.isDirectory()) return;
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await removeEmptyFolders(join(folder, entry.name));
  // One that still holds something stays: rmdir refuses it.
  await rmdir(folder).catch(() => undefined);
}

/** What the owner of a folder needs to list it and delete from it. */
const FOLDER_ACCESS = 0o700;

/** Gives access back to the folder and every folder in it, `.git` too. A
 * file's own mode does not matter: deleting it is a write to its folder.
 * Links are not followed; what is gone meanwhile needs nothing. */
async function openFolders(folder: string): Promise<void> {
  try {
    const stat = await lstat(folder);
    // A folder swapped for a link since it was listed is not walked.
    if (!stat.isDirectory()) return;
    const { mode } = stat;
    if ((mode & FOLDER_ACCESS) !== FOLDER_ACCESS) await chmod(folder, mode | FOLDER_ACCESS);
    for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await openFolders(join(folder, entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Deletes a folder Hattera made, whatever its tools left, read-only folders
 * included. Access comes first, never after a delete that failed: `rm`
 * rejects at its first refusal while its other deletions still run, and
 * those then succeed under whoever walks the tree to open it. On Windows a
 * program that has just ended may hold it for a moment more. A held folder
 * cannot be renamed, so it is gone whole or not at all: one with half of its
 * files would pass for work somebody did. */
async function deleteTree(path: string): Promise<void> {
  await openFolders(path);
  if (process.platform !== "win32" || !existsSync(path)) return rm(path, { recursive: true, force: true });
  const gone = `${path}.gone`;
  await retryOnWindowsFileLock(() => rename(path, gone));
  // Moved aside, the copy is gone. What cannot be deleted yet is deleted at the
  // next start (clearMovedAside).
  await retryOnWindowsFileLock(() => rm(gone, { recursive: true, force: true })).catch((error: unknown) =>
    console.error(`[workspaces] ${gone} is left to delete at the next start: ${error instanceof Error ? error.message : String(error)}`));
}

/** Deletes what an earlier process moved aside (deleteTree) and did not get to
 * delete; the folders deleted. */
export async function clearMovedAside(workspaces: Pick<WorkspaceStore, "list">, legacyRoot: string): Promise<string[]> {
  const cleared: string[] = [];
  for (const workspace of workspaces.list()) {
    const gone = `${workspaceFolder(workspace, legacyRoot)}.gone`;
    if (!existsSync(gone)) continue;
    try {
      await rm(gone, { recursive: true, force: true });
      cleared.push(gone);
    } catch (error) {
      console.error(`[workspaces] ${gone} could not be deleted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return cleared;
}

/** Most names `newBranchName` tries before it refuses. */
const FREE_BRANCH_TRIES = 100;

/** The branch a new workspace starts: `wanted`, refused when it exists; or
 * with `free`, the first of `wanted`, `wanted-2`, `wanted-3`, ... that does
 * not exist yet. */
async function newBranchName(gitDir: string, wanted: string, free: boolean): Promise<string> {
  if (!(await hasBranch(gitDir, wanted))) return wanted;
  if (!free) throw new WorkspaceError(409, `branch ${wanted} already exists; a new workspace starts a new branch`);
  for (let suffix = 2; suffix <= FREE_BRANCH_TRIES; suffix += 1) {
    const candidate = `${wanted}-${suffix}`;
    if (!(await hasBranch(gitDir, candidate))) return candidate;
  }
  throw new WorkspaceError(409, `branches ${wanted} to ${wanted}-${FREE_BRANCH_TRIES} all exist; name the slice's branch`);
}

export function createGitKind(deps: GitKindDeps): GitKind {
  const { projects, workspaces, root } = deps;
  const legacyRoot = deps.legacyRoot ?? root;
  const folderOf = (workspace: Workspace) => workspaceFolder(workspace, legacyRoot);
  const platform = deps.platform ?? process.platform;
  const pending = new Map<string, Promise<unknown>>();
  const { manifestDir, instanceId } = deps;
  const own = createOwnGit(deps.ownGitFolder, (id) => ["removed", "archived"].includes(workspaces.get(id)?.state ?? "removed"));
  const pinRef = (workspaceId: string) => reviewPinRef(instanceId, workspaceId);
  const manifestPath = (workspaceId: string) => join(manifestDir, `${workspaceId}.json`);

  /** The manifest of a review checkout as Hattera's checkout left it, from
   * the clone's own index: a submodule by its commit, everything else by
   * what is on disk. Written once, beside no checkout. */
  async function writeManifest(workspaceId: string, sha: string, path: string, admin: string): Promise<void> {
    const index = indexEntries(await runGit(admin, ["ls-files", "-s", "-z"], quiet({ cwd: path, workTree: path })));
    const entries = await mapLimit(index, HASH_CONCURRENCY, async (entry): Promise<ManifestEntry> => {
      if (entry.mode !== "160000") return diskEntry(path, entry.path);
      // Hattera leaves a submodule unpopulated: an empty folder, or none.
      const folder = await lstat(join(path, entry.path)).then((stat) => stat, () => null);
      if (folder && (!folder.isDirectory() || (await readdir(join(path, entry.path))).length > 0)) {
        throw new WorkspaceError(409, `submodule ${entry.path} is not an empty folder after Hattera's checkout`);
      }
      return { path: entry.path, kind: "submodule", commit: entry.oid, folder: folder ? "empty" : "absent" };
    });
    const manifest: ReviewManifest = { version: 1, workspaceId, sha, entries };
    const text = JSON.stringify(manifest);
    await mkdir(manifestDir, { recursive: true });
    const temporary = `${manifestPath(workspaceId)}.${process.pid}.tmp`;
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, manifestPath(workspaceId));
    // Its hash goes to the database: a forged manifest needs a write there too.
    workspaces.setReviewManifest(workspaceId, createHash("sha256").update(text).digest("hex"));
  }

  async function readManifest(workspaceId: string, sha: string): Promise<ReviewManifest> {
    const recorded = workspaces.reviewManifest(workspaceId);
    if (!recorded) throw new WorkspaceError(409, NO_MANIFEST);
    let text: string;
    try {
      text = await readFile(manifestPath(workspaceId), "utf8");
    } catch {
      throw new WorkspaceError(409, `the manifest of review checkout ${workspaceId} is missing; ask for a new review`);
    }
    if (createHash("sha256").update(text).digest("hex") !== recorded) {
      throw new WorkspaceError(409, `the manifest of review checkout ${workspaceId} does not match the hash Hattera recorded; ask for a new review`);
    }
    const manifest = JSON.parse(text) as ReviewManifest;
    if (manifest.version !== 1 || manifest.workspaceId !== workspaceId || manifest.sha !== sha || !Array.isArray(manifest.entries)) {
      throw new WorkspaceError(409, `the manifest of review checkout ${workspaceId} does not match it`);
    }
    return manifest;
  }

  /** Whether a submodule folder is as Hattera's checkout left it, or was
   * populated at the recorded commit with nothing changed. The folder must
   * be a real folder; empty when unpopulated; populated, its `.git` must be
   * a real folder inside it or a pointer to the clone's own
   * `.git/modules/...`, its HEAD the recorded commit, and its status clean
   * by the same ignore rules as the parent's check. */
  async function submoduleSame(gitDir: string, clone: string, entry: Extract<ManifestEntry, { kind: "submodule" }>): Promise<boolean> {
    const sub = join(clone, entry.path);
    const stat = await lstatOrNull(sub);
    if (!stat) return entry.folder === "absent";
    if (!stat.isDirectory()) return false;
    if ((await readdir(sub)).length === 0) return true;
    const dotGit = join(sub, ".git");
    const dotStat = await lstatOrNull(dotGit);
    let admin: string;
    if (dotStat?.isDirectory()) admin = dotGit;
    else if (dotStat?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"));
      if (!pointer) return false;
      const target = isAbsolute(pointer[1]!.trim()) ? pointer[1]!.trim() : resolve(sub, pointer[1]!.trim());
      const modules = join(clone, ".git", "modules");
      let real: string;
      try {
        real = realPath(target);
        const inside = relative(realPath(modules), real);
        if (!inside || inside.startsWith("..") || isAbsolute(inside)) return false;
      } catch (error) {
        // A pointer to nothing is not how the checkout left it.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw new WorkspaceError(409, `submodule ${entry.path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      admin = real;
    } else return false;
    try {
      if ((await headData(admin)).sha !== entry.commit) return false;
      return !(await changedInside(gitDir, sub, admin, true));
    } catch (error) {
      // Not a change: the reviewer would be told to restore what is as it was.
      throw new WorkspaceError(409, `submodule ${entry.path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Whether a repository nested in a work copy (a submodule, or one a
   * worker made and committed as one) holds anything its commit does not.
   * Git asks that by a `git status` inside it, under its own settings, so
   * Hattera never lets git ask (`--ignore-submodules=dirty`) and looks with
   * a git folder of its own: `inner`, the nested one's, is read as data.
   * `flags`: an index flag that hides a file counts as a change. */
  const changedInside = (gitDir: string, folder: string, inner: string, flags = false): Promise<boolean> => inNested(gitDir, folder, inner, async (git) => {
    const { tracked, flagged } = await trackedChanges(gitDir, git);
    if (tracked.length || (flags && flagged)) return true;
    return (await untrackedFiles(git.gitDir, await git.theirs(), await ownerExcludesFile(gitDir, quiet()))).length > 0;
  });

  /** Runs `work` with Hattera's git on a repository nested in a work copy. */
  async function inNested<T>(gitDir: string, folder: string, inner: string, work: (git: WorkCopyGit) => Promise<T>): Promise<T> {
    const { given } = await projectSettings(gitDir, quiet());
    return own.read(null, folder, { project: gitDir, data: inner, clone: true }, { ...quiet(), config: { ...given, ...quiet().config } }, work);
  }

  /** The way every call of Hattera's reaches a work copy: git run with a
   * folder of Hattera's own, never with the `.git` in the work copy. */
  async function sourceOf({ workspace, path, gitDir }: Located, files = true): Promise<{ source: OwnSource; base: RunGitOptions }> {
    const dotGit = join(path, ".git");
    // A review checkout is a clone of its own (A4); one from before A4 is a worktree.
    // They decide how files are read and merged; a call that only asks about
    // commits does without.
    const settings = files ? await projectSettings(gitDir, quiet()) : { given: {}, worktreeConfig: false };
    // The worktree's own settings after the project's, as git reads them; and
    // none of either may bring hooks back.
    const base = (more: Record<string, string> = {}) => ({ ...quiet(), config: { ...settings.given, ...more, ...quiet().config } });
    if (workspace.purpose === "review" && lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) return { source: { project: gitDir, data: dotGit, clone: true }, base: base() };
    const worktree = await worktreeAdmin(gitDir, path, settings.worktreeConfig);
    return { source: { project: gitDir, data: worktree.dir, clone: false }, base: base(worktree.settings) };
  }
  async function inCopy<T>(located: Located, work: (git: WorkCopyGit) => Promise<T>): Promise<T> {
    const { source, base } = await sourceOf(located);
    return own.read(located.workspace.id, located.path, source, base, work);
  }
  /** For a question about commits only: HEAD, what it holds, what is behind it. */
  async function ofCommits<T>(located: Located, work: (git: WorkCopyGit) => Promise<T>): Promise<T> {
    const { source, base } = await sourceOf(located, false);
    return own.read(located.workspace.id, located.path, source, base, work);
  }
  /** For a step that changes the index or a merge's state. */
  async function changing<T>(located: Located, work: (git: WorkCopyGit) => Promise<T>): Promise<T> {
    const { source, base } = await sourceOf(located);
    return own.write(located.workspace.id, located.path, source, base, work);
  }
  /** A step a stopped Hattera left is finished first, by the operations that
   * change a work copy, before they read what is there. */
  const recover = async (located: Located) => own.recover(located.workspace.id, (await sourceOf(located, false)).source.data);
  const headOf = async (git: WorkCopyGit) => (await runGit(git.gitDir, ["rev-parse", "HEAD"], git.options())).trim();

  /** Why the folder cannot go because of what runs there, or null: nothing
   * did, or it has ended. */
  async function endPrograms(path: string): Promise<{ why: string | null; ended: number }> {
    const { ended, left } = await deps.endProgramsIn?.(path) ?? { ended: 0, left: 0 };
    return { ended, why: left ? "an engine at work, a program of an app, or something one of them started, may still run there" : null };
  }

  /** Takes a worktree's folder away and has git forget it, or says why not.
   * `worktree remove` on a folder that is there runs a `git status` in it,
   * through its own `.git`; so what that looks for is asked here first, and
   * git finds the folder gone. The caller knows it is clean. */
  async function dropWorktree(located: Located): Promise<string | null> {
    const { workspace, path, gitDir } = located;
    if (existsSync(join((await sourceOf(located, false)).source.data, "locked"))) return "it is locked";
    if ((await inCopy(located, async (git) => readIndex(git, await git.theirs()))).some((entry) => entry.mode === SUBMODULE_MODE)) return "it holds a submodule";
    const refused = madePathRefusal(path, workspace);
    if (refused) return refused;
    const programs = await endPrograms(path);
    if (programs.why) return programs.why;
    if (programs.ended) {
      // What one wrote as it ended cannot be had back either.
      const held = await uncommitted(workspace.id, { everyFile: true });
      if (held.tracked.length || held.untracked.length) return "uncommitted changes";
    }
    await deleteTree(path);
    await runGit(gitDir, ["worktree", "remove", path], quiet());
    await own.forget(workspace.id);
    return null;
  }

  /** An empty folder Hattera owns, as core.hooksPath: no repository hook
   * runs from Hattera's own git calls. */
  function quiet(extra: RunGitOptions = {}): RunGitOptions {
    const hooks = deps.hooksFolder;
    mkdirSync(hooks, { recursive: true });
    return { ...extra, config: { "core.hooksPath": hooks, ...extra.config }, env: { GIT_LFS_SKIP_SMUDGE: "1", ...extra.env } };
  }

  function locate(workspaceId: string): Located {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
    if (workspace.kind !== GIT_WORKTREE_KIND) throw new WorkspaceError(409, `workspace ${workspaceId} is of kind ${workspace.kind}, not ${GIT_WORKTREE_KIND}`);
    return { workspace, ...componentAt(workspace.projectId, workspace.componentId, workspace.placeId), path: folderOf(workspace) };
  }

  function componentAt(projectId: string, componentId: string, placeId = "host"): Omit<Located, "workspace" | "path"> {
    const component = projects.get(projectId)?.components.find((found) => found.componentId === componentId);
    if (!component) throw new WorkspaceError(404, `project ${projectId} has no component ${componentId}`);
    const repoRoot = projects.resolve(projectId, componentId, placeId);
    if (!repoRoot) throw new WorkspaceError(409, `this machine has no path registered for ${projectId}/${componentId}`);
    return { component, repoRoot, gitDir: join(repoRoot, component.gitDirName) };
  }

  /** The folder a throwaway workspace must be, and why it is not, or null: a
   * folder Hattera made, at the root's real path plus its recorded
   * `pathRel`, not a symbolic link, and under the workspace root. The real
   * path is checked when the checkout is made and again before it is
   * deleted, so a folder swapped for a link is never followed. */
  function madePathRefusal(path: string, workspace: Pick<Workspace, "root" | "pathRel">): string | null {
    // The root it was made under (A3: stored per workspace since 0089).
    const rootReal = realPath(workspace.root ?? legacyRoot);
    const expected = join(rootReal, workspace.pathRel);
    const inside = relative(rootReal, expected);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return `${path} is not under the workspace root ${rootReal}`;
    if (lstatSync(path).isSymbolicLink()) return `${path} is a symbolic link`;
    const real = realPath(path);
    if (real !== expected) return `${path} resolves to ${real}, not the recorded ${expected}`;
    return null;
  }

  /** A review checkout's end (A4): the folder Hattera made is deleted,
   * whatever its tools wrote. A clone holds nothing else: it is on no
   * branch of the repository, and its objects are the repository's. Any
   * failure keeps it, with the reason. A linked worktree made before A4
   * (read-only) is given write access and removed by git, unforced. */
  async function discardReview(workspace: Workspace, path: string): Promise<Workspace> {
    const keep = (reason: string) => workspaces.setState(workspace.id, "kept", reason);
    let gitDir: string | null = null;
    try {
      gitDir = componentAt(workspace.projectId, workspace.componentId, workspace.placeId).gitDir;
    } catch {
      // The project no longer resolves here: the clone still goes.
    }
    try {
      if (existsSync(path) || isLink(path)) {
        const refused = madePathRefusal(path, workspace);
        if (refused) return keep(`not discarded: ${refused}`);
        const dotGit = join(path, ".git");
        if (existsSync(dotGit) && !lstatSync(dotGit).isDirectory()) {
          if (!gitDir) return keep("not discarded: a linked review worktree from before A4, and its repository is not registered here");
          const held = await uncommitted(workspace.id);
          if (held.tracked.length || held.untracked.length) return keep("not discarded: uncommitted changes");
          setTreeWritable(path, true);
          const why = await dropWorktree(locate(workspace.id));
          if (why !== null) return keep(`not discarded: ${why}`);
        } else {
          const { why } = await endPrograms(path);
          if (why !== null) return keep(`not discarded: ${why}`);
          await deleteTree(path);
          await own.forget(workspace.id);
        }
      }
    } catch (error) {
      return keep(`not discarded: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The pin goes with the checkout; one that cannot go is said, and is
    // harmless (it keeps one commit).
    let pin = "";
    if (!gitDir) pin = `; ${pinRef(workspace.id)} was left: the repository is not registered here`;
    else {
      try {
        await runGit(gitDir, ["update-ref", "-d", pinRef(workspace.id)]);
      } catch (error) {
        pin = `; ${pinRef(workspace.id)} was left: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    await rm(manifestPath(workspace.id), { force: true }).catch(() => undefined);
    return workspaces.setState(workspace.id, "removed", `review checkout discarded${pin}`);
  }

  /** One discard at a time per review checkout: an engine's exit asks for it
   * by its run and by its folder at once. Two deletions of one tree get in
   * each other's way, and on Windows both fail and the checkout stays. A
   * second one finds it gone, or tries again what the first could not do. */
  const discards = new Map<string, Promise<unknown>>();
  function oneDiscardAtATime(workspaceId: string, work: () => Promise<Workspace>): Promise<Workspace> {
    const next = (discards.get(workspaceId) ?? Promise.resolve()).then(work, work);
    discards.set(workspaceId, next);
    const over = () => { if (discards.get(workspaceId) === next) discards.delete(workspaceId); };
    next.then(over, over);
    return next;
  }

  function identityOf(component: ProjectComponentView, what: string): GitIdentity {
    if (!component.commitIdentity) throw new WorkspaceError(409, new MissingIdentityError(what).message);
    return component.commitIdentity;
  }

  /** One ref write at a time per workspace, in order, the first after
   * `after`. */
  function queue<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const previous = pending.get(workspaceId) ?? deps.after ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    pending.set(workspaceId, next);
    return next;
  }

  /** New branches of a component, made one at a time: a branch name is
   * chosen free and the worktree added on it before the next is chosen, so
   * two slices named alike at the same moment get two branches. */
  const branchMaking = new Map<string, Promise<unknown>>();
  function oneBranchAtATime<T>(componentKey: string, work: () => Promise<T>): Promise<T> {
    const previous = branchMaking.get(componentKey) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    branchMaking.set(componentKey, next);
    return next;
  }

  /** Runs `work` with an index of Hattera's own holding every file in the
   * worktree, untracked ones included. The worktree's own index is not
   * touched. */
  function withFullIndex<T>(located: Located, work: (options: RunGitOptions, gitDir: string) => Promise<T>): Promise<T> {
    return inCopy(located, async (git) => {
      const keep = await stageWorkCopy(git);
      const result = await work(git.options(), git.gitDir);
      await keep();
      return result;
    });
  }

  /** Tracked files that differ from HEAD: on disk, by an index only Hattera
   * writes and never by the work copy's own, or as staged there. `flagged`:
   * that index hides one from git. */
  async function trackedChanges(gitDir: string, git: WorkCopyGit, everyFile = false): Promise<{ head: string; tracked: string[]; flagged: boolean }> {
    const { head, changed, theirs, staged } = await filesChanged(git, everyFile);
    const tracked = new Set([...changed, ...staged]);
    for (const link of theirs) {
      if (link.mode !== SUBMODULE_MODE || tracked.has(link.path) || (await inTheWay(git.path, link.path)) !== null) continue;
      const folder = join(git.path, link.path);
      let inside: boolean;
      try {
        const inner = await innerGitDir(folder);
        inside = inner !== null && await changedInside(gitDir, folder, inner);
      } catch {
        // What Hattera cannot read in it is not known to be as committed.
        inside = true;
      }
      if (inside) tracked.add(link.path);
    }
    return { head, tracked: [...tracked].sort(), flagged: theirs.some((entry) => entry.flagged) };
  }

  /** Ignored files of the main checkout that its .worktreeinclude names:
   * what `copyIncludes` brings into a new worktree. */
  async function includedFiles(located: Pick<Located, "repoRoot" | "gitDir">): Promise<string[]> {
    const list = join(located.repoRoot, INCLUDE_FILE);
    if (!existsSync(list)) return [];
    const options = quiet({ cwd: located.repoRoot, workTree: located.repoRoot });
    const listed = lines(await runGit(located.gitDir, ["ls-files", "-z", "--others", "--ignored", `--exclude-from=${list}`], options));
    if (listed.length === 0) return [];
    // Only files git ignores: tracked files come with the checkout, and an
    // untracked file the repository does not ignore is the owner's work.
    return lines(await runGit(located.gitDir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...listed.map((path) => `:(literal)${path}`)], options));
  }

  async function copyIncludes(located: Omit<Located, "workspace">): Promise<void> {
    for (const relative of await includedFiles(located)) {
      const target = join(located.path, relative);
      if (existsSync(target)) continue; // never overwrite
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(located.repoRoot, relative), target, constants.COPYFILE_EXCL);
    }
  }

  async function uncommitted(workspaceId: string, options: { everyFile?: boolean } = {}): Promise<Uncommitted> {
    const located = locate(workspaceId);
    return inCopy(located, (own) => uncommittedIn(located, own, options.everyFile ?? false));
  }

  async function uncommittedIn(located: Located, own: WorkCopyGit, everyFile: boolean): Promise<Uncommitted> {
    const admin = own.gitDir;
    // What its index names is no untracked file; one the commit does not
    // have is among the staged ones.
    const git = await own.theirs(deps.untrackedOutputBytes !== undefined ? { maxOutputBytes: deps.untrackedOutputBytes } : {});
    const others = async () => {
      const excludes = await ownerExcludesFile(located.gitDir, quiet());
      return { excludes, found: await untrackedFiles(admin, git, excludes) };
    };
    const [{ head, tracked }, { excludes, found }] = await together<[Awaited<ReturnType<typeof trackedChanges>>, Awaited<ReturnType<typeof others>>]>([trackedChanges(located.gitDir, own, everyFile), others()]);
    // What Hattera itself brought from the main checkout, where the owner
    // ignores it (perhaps not in a .gitignore), is no work of a run.
    const brought = new Set(found.length ? await includedFiles(located) : []);
    const untracked: string[] = [];
    for (const entry of found) {
      if (brought.has(entry)) continue;
      // A folder that holds a brought file may hold no other: look inside.
      if (entry.endsWith("/") && [...brought].some((file) => file.startsWith(entry))) {
        const inside = lines(await runGit(admin, ["ls-files", "--others", ...ignoreRules(excludes), "-z", "--", `:(literal)${entry}`], git));
        if (inside.every((file) => brought.has(file))) continue;
      }
      untracked.push(entry);
    }
    return { head, tracked, untracked, merging: existsSync(join(admin, "MERGE_HEAD")) };
  }

  const branchHead = async ({ gitDir, workspace }: Located) => (await runGit(gitDir, ["rev-parse", "--verify", `refs/heads/${workspace.branch!}^{commit}`])).trim();

  async function offBranch(workspaceId: string): Promise<string | null> {
    const located = locate(workspaceId);
    const { workspace } = located;
    if (workspace.branch === null) return null;
    const { on, head } = await ofCommits(located, async (git) => {
      let named: string | null = null;
      try {
        named = (await runGit(git.gitDir, ["symbolic-ref", "-q", "HEAD"], git.options())).trim();
      } catch (error) {
        // Exit 1 is git's "detached".
        if (!(error instanceof GitError) || error.exitCode !== 1) throw error;
      }
      return { on: named, head: named === `refs/heads/${workspace.branch}` ? "" : await headOf(git) };
    });
    if (on === `refs/heads/${workspace.branch}`) return null;
    const own = await branchHead(located).catch(() => null);
    return `the worktree is on ${on === null ? "no branch" : on.replace("refs/heads/", "")} at ${head.slice(0, 12)}, not on its branch ${workspace.branch}, which is ${own === null ? "gone" : `at ${own.slice(0, 12)}`}`;
  }

  /** Paths that `to` tracks and `from` does not, as committed. */
  const addedPaths = (located: Located, from: string, to: string): Promise<string[]> => ofCommits(located, async (git) =>
    lines(await runGit(git.gitDir, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=A", from, to], git.options({ maxOutputBytes: INDEX_OUTPUT_BYTES }))));

  /** Moves or copies files of an integration worktree to its merge job's
   * leftovers folder. The folder is made when there is a first file. */
  function asideOf(located: Located, aside: Aside) {
    const { workspace, path } = located;
    const placeFor = async (file: string): Promise<string> => {
      if (aside.folder === null) {
        const holder = workspaces.lease(workspace.id)?.holder ?? "";
        if (workspace.purpose !== "integration" || !holder.startsWith("merge:")) {
          throw new WorkspaceError(409, `workspace ${workspace.id} is not an integration workspace in a merge; what is uncommitted there is left as it is`);
        }
        const wanted = join(realPath(workspace.root ?? legacyRoot), LEFTOVERS_FOLDER, workspace.id, holder.slice("merge:".length));
        await mkdir(wanted, { recursive: true });
        if (realPath(wanted) !== wanted) throw new WorkspaceError(409, `${wanted} leads elsewhere through a link; nothing is put there`);
        aside.folder = wanted;
      }
      // An earlier step may have put a link or a file where this one needs a
      // folder. Nothing is written through it: this one goes to a numbered
      // folder beside it.
      let inside = file;
      for (let round = 2; (await inTheWay(aside.folder, inside)) !== null; round += 1) inside = `${round}/${file}`;
      const place = join(aside.folder, inside);
      await mkdir(dirname(place), { recursive: true });
      // Another of the same name from an earlier step is never written over.
      for (let copy = 2, free = place; ; copy += 1) {
        if (!(await lstatOrNull(free))) return free;
        free = `${place}.${copy}`;
      }
    };
    const move = async (file: string) => {
      await (deps.moveAside ?? moveEntry)(join(path, file), await placeFor(file));
      aside.files.push(file);
    };
    const copy = async (file: string) => {
      await cp(join(path, file), await placeFor(file), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      aside.files.push(file);
    };
    return { move, copy };
  }

  /** The one rule for every git step in an integration worktree that writes
   * or removes files: git replaces an ignored file without a word, so what is
   * on disk at `paths`, the ones the step is about to touch, is copied aside
   * first unless HEAD holds it. A path is also touched by what stands in for
   * a folder on the way to it, and by what is in a folder at its place; what
   * is beyond a link is not in the worktree. `tracked`: also what HEAD
   * tracks, for paths known to differ from it or to go. `clear`: what git
   * cannot write through is moved instead of copied. */
  async function saveBefore(located: Located, aside: Aside, paths: readonly string[], options: { tracked?: boolean; clear?: boolean } = {}): Promise<void> {
    if (paths.length) await inCopy(located, (own) => saveIn(own, located, aside, paths, options));
  }
  async function saveIn(own: WorkCopyGit, located: Located, aside: Aside, paths: readonly string[], options: { tracked?: boolean; clear?: boolean }): Promise<void> {
    const { path } = located;
    const admin = own.gitDir;
    const git = await own.theirs();
    const { move, copy } = asideOf(located, aside);
    const modesAtHead = async (some: readonly string[]) => new Map(lines(await runGit(admin, ["ls-tree", "-z", "HEAD", "--", ...some], git))
      .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.split(" ")[0]!]));
    const blockers = new Set<string>();
    for (let at = 0; at < paths.length; at += PATHS_PER_CALL) {
      const some = paths.slice(at, at + PATHS_PER_CALL);
      const modes = await modesAtHead(some);
      for (const file of some) {
        const blocker = await inTheWay(path, file);
        if (blocker !== null) {
          if (blockers.has(blocker)) continue;
          blockers.add(blocker);
          if (options.clear) await move(blocker);
          else if (options.tracked || !(await modesAtHead([blocker])).has(blocker)) await copy(blocker);
          continue;
        }
        const stat = await lstatOrNull(join(path, file));
        if (!stat) continue;
        if (stat.isDirectory()) {
          if (modes.get(file) === SUBMODULE_MODE) continue;
          if (options.clear) await move(file);
          else for (const inside of lines(await runGit(admin, ["ls-files", "--others", "-z", "--", `:(literal)${file}`], git))) await copy(inside.replace(/\/$/, ""));
        } else if (options.tracked || !modes.has(file)) await copy(file);
      }
    }
  }

  /** `reset --keep`: refused by git over an uncommitted change. */
  async function goTo(located: Located, aside: Aside, from: string, sha: string): Promise<void> {
    await saveBefore(located, aside, await addedPaths(located, from, sha));
    const now = await changing(located, async (git) => {
      await runGit(git.gitDir, ["reset", "--keep", sha], git.options());
      return headOf(git);
    });
    if (now !== sha) throw new WorkspaceError(409, `workspace ${located.workspace.id} is at ${now} after moving back to ${sha}`);
  }

  async function abortHalfMerge(located: Located, aside: Aside): Promise<boolean> {
    const dropped = await inCopy(located, async (git) => (!existsSync(join(git.gitDir, "MERGE_HEAD")) ? null
      : lines(await runGit(git.gitDir, ["diff-index", "--cached", "-z", "--name-only", "--no-renames", "--diff-filter=D", "HEAD"], await git.theirs()))));
    if (dropped === null) return false;
    // Git writes back what the merge had stopped tracking.
    await saveBefore(located, aside, dropped, { tracked: true });
    await changing(located, (git) => runGit(git.gitDir, ["merge", "--abort"], git.options()));
    return true;
  }

  async function filesInside(workspaceId: string, folders: readonly string[]): Promise<string[]> {
    if (folders.length === 0) return [];
    const located = locate(workspaceId);
    return inCopy(located, async (own) => {
      const git = await own.theirs({ maxOutputBytes: INDEX_OUTPUT_BYTES });
      const rules = ignoreRules(await ownerExcludesFile(located.gitDir, quiet()));
      const files: string[] = [];
      for (let at = 0; at < folders.length; at += PATHS_PER_CALL) {
        files.push(...lines(await runGit(own.gitDir, ["ls-files", "--others", ...rules, "-z", "--", ...folders.slice(at, at + PATHS_PER_CALL).map((folder) => `:(literal)${folder}`)], git)));
      }
      return files;
    });
  }

  async function unseen(workspaceId: string, paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const located = locate(workspaceId);
    const rules = ignoreRules(await ownerExcludesFile(located.gitDir, quiet()));
    const brought = new Set(await includedFiles(located));
    return inCopy(located, (git) => unseenIn(located.gitDir, git, rules, brought, paths));
  }

  async function unseenIn(gitDir: string, git: WorkCopyGit, rules: readonly string[], brought: ReadonlySet<string>, paths: readonly string[]): Promise<string[]> {
    const here: string[] = [];
    // Git answers for a file in a nested repository only there.
    const nested = new Map<string, string[]>();
    for (const path of paths) {
      const folder = await nestedAround(git.path, path);
      if (folder === null) here.push(path);
      else nested.set(folder, [...nested.get(folder) ?? [], path.slice(folder.length + 1)]);
    }
    const options = await git.theirs({ maxOutputBytes: INDEX_OUTPUT_BYTES });
    const found: string[] = [];
    for (let at = 0; at < here.length; at += PATHS_PER_CALL) {
      const some = here.slice(at, at + PATHS_PER_CALL).map((path) => `:(literal)${path}`);
      found.push(...lines(await runGit(git.gitDir, ["ls-files", "-z", "--others", "--ignored", ...rules, "--", ...some], options)));
      if (brought.size) found.push(...lines(await runGit(git.gitDir, ["ls-files", "-z", "--others", "--", ...some], options)).filter((path) => brought.has(path)));
    }
    for (const [folder, inside] of nested) {
      let left: string[];
      try {
        const at = join(git.path, folder);
        left = await inNested(gitDir, at, (await innerGitDir(at))!, (inner) => unseenIn(gitDir, inner, rules, new Set(), inside));
      } catch {
        // What cannot be asked there is not known to be seen.
        left = inside;
      }
      found.push(...left.map((path) => `${folder}/${path}`));
    }
    return [...new Set(found)];
  }

  /** The outermost repository nested in `root` that `path` is in, or null. */
  async function nestedAround(root: string, path: string): Promise<string | null> {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join("/");
      if (await lstatOrNull(join(root, folder, ".git"))) return folder;
    }
    return null;
  }

  /** Folders of the work copy ignored as a whole, the outermost of each, by
   * the rules of the clean check: it sees no change in one. */
  const ignoredFolders = (located: Located): Promise<string[]> => inCopy(located, async (git) => {
    const rules = ignoreRules(await ownerExcludesFile(located.gitDir, quiet()));
    const listed = lines(await runGit(git.gitDir, ["ls-files", "-z", "--others", "--ignored", ...rules, "--directory"], await git.theirs({ maxOutputBytes: INDEX_OUTPUT_BYTES })));
    const folders = listed.filter((name) => name.endsWith("/"));
    return folders.filter((name) => !folders.some((other) => other !== name && name.startsWith(other))).map((name) => name.slice(0, -1));
  });

  function runSetup(located: Located, command: string[], identity: GitIdentity): Promise<string | null> {
    const { path, component } = located;
    if (component.sandbox.on) return deps.sandboxedSetup?.({ path, command, component, identity, timeoutMs: SETUP_TIMEOUT_MS, ignoredFolders: () => ignoredFolders(located) }) ?? Promise.resolve("the setup runs in a sandbox only, and Hattera started without one");
    return deps.ownerSetup?.({ path, command, identity, timeoutMs: SETUP_TIMEOUT_MS }) ?? Promise.resolve("Hattera started without a way to run the setup");
  }

  return {
    async create(input) {
      if (input.purpose !== "slice" && input.purpose !== "scratch") {
        throw new WorkspaceError(400, `a ${String(input.purpose)} workspace is made with createReview or integration, not create`);
      }
      const where = componentAt(input.projectId, input.componentId);
      const identity = identityOf(where.component, "A writer workspace");
      const baseRef = input.baseRef ?? where.component.defaultBranch;
      let baseSha: string;
      try {
        baseSha = (await runGit(where.gitDir, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`])).trim();
      } catch (error) {
        if (!(error instanceof GitError)) throw error;
        const head = await headBranch(where.gitDir);
        if (head.unborn && head.branch === baseRef) {
          throw new WorkspaceError(409, `${input.projectId}/${input.componentId} has no commits yet; a workspace starts from a commit, so it can be made after the first commit on ${baseRef}`);
        }
        throw new WorkspaceError(400, `${baseRef} is not a commit in ${input.projectId}/${input.componentId}`);
      }
      const { workspace, path } = await oneBranchAtATime(`${input.projectId}/${input.componentId}`, async () => {
        const branch = await newBranchName(where.gitDir, input.branch, input.freeBranch === true);
        const made = workspaces.create({
          projectId: input.projectId, componentId: input.componentId, kind: GIT_WORKTREE_KIND, purpose: input.purpose,
          pathRel: (id) => `${input.projectId}/${id}`, root, branch, baseRef, baseSha, ...(input.sliceKey ? { sliceKey: input.sliceKey } : {}),
        });
        const at = folderOf(made);
        try {
          mkdirSync(dirname(at), { recursive: true });
          await runGit(where.gitDir, ["worktree", "add", "-b", branch, at, baseSha], quiet());
        } catch (error) {
          workspaces.setState(made.id, "failed", error instanceof Error ? error.message : String(error));
          throw error;
        }
        return { workspace: made, path: at };
      });
      workspaces.setHead(workspace.id, baseSha);
      workspaces.setState(workspace.id, "setting-up");
      try {
        await copyIncludes({ ...where, path });
        const setupFile = join(path, SETUP_FILE);
        const command = existsSync(setupFile) ? setupCommand(readFileSync(setupFile, "utf8"), platform) : null;
        const failed = command ? await runSetup({ workspace, ...where, path }, command, identity) : null;
        if (failed) return workspaces.setState(workspace.id, "setup-failed", failed);
      } catch (error) {
        return workspaces.setState(workspace.id, "setup-failed", error instanceof Error ? error.message : String(error));
      }
      return workspaces.setState(workspace.id, "ready");
    },
    pathOf: (workspaceId) => locate(workspaceId).path,
    processEnv(workspaceId, base) {
      const located = locate(workspaceId);
      return identityEnv(identityOf(located.component, "A process in a writer workspace"), base);
    },
    markRun(workspaceId, runId, edge) {
      return queue(workspaceId, async () => {
        const located = locate(workspaceId);
        // Its commits are the clone's own; the project has no use for a ref to one.
        if (located.workspace.purpose === "review") throw new WorkspaceError(409, `workspace ${workspaceId} is a review checkout; a run's ends are kept for work copies on a branch`);
        const ref = `refs/hattera/runs/${runId}/${edge}`;
        if (edge === "start") {
          if (!workspaces.runStarts(workspaceId).some((start) => start.runId === runId)) {
            workspaces.recordRunStart(workspaceId, runId, await ofCommits(located, headOf));
          }
          const existing = await runGit(located.gitDir, ["for-each-ref", "--format=%(objectname)", ref]);
          if (existing.trim()) return existing.trim();
        }
        const identity = identityOf(located.component, "A run ref");
        return withFullIndex(located, async (options, admin) => {
          const tree = (await runGit(admin, ["write-tree"], options)).trim();
          const head = (await runGit(admin, ["rev-parse", "HEAD"], options)).trim();
          const commit = (await runGit(admin, ["commit-tree", tree, "-p", head, "-m", `hattera run ${runId} ${edge}`], { ...options, identity })).trim();
          // `start` only once (a run that waits and takes the lease again
          // keeps its first start); the empty old value makes git refuse to
          // move a ref that exists.
          await runGit(admin, edge === "start" ? ["update-ref", ref, commit, ""] : ["update-ref", ref, commit], options);
          workspaces.setHead(workspaceId, head);
          return commit;
        });
      });
    },
    noteWriter(workspaceId) {
      return queue(workspaceId, async () => {
        const found = workspaces.get(workspaceId);
        if (!found || found.kind !== GIT_WORKTREE_KIND || found.purpose === "review" || found.state === "removed" || found.state === "archived") return;
        await readWriters(workspaces.commits, { place: found, defaultBranch: componentAt(found.projectId, found.componentId, found.placeId).component.defaultBranch, path: folderOf(found), passing: TRY_BRANCH_PREFIX },
          (work) => withFullIndex(locate(workspaceId), (options, gitDir) => work(gitDir, options)));
      });
    },
    giveUpReading(workspaceId) {
      const found = workspaces.get(workspaceId);
      if (found) workspaces.commits.put(found, workspaces.writers(workspaceId), null);
    },
    noteWork: (workspaceId, work) => ofCommits(locate(workspaceId), (git) => noteWork(workspaces.commits, git, work)),
    async workMakers(workspaceId, workId) {
      await this.noteWriter(workspaceId);
      return await queue(workspaceId, async () => {
        const located = locate(workspaceId);
        return await ofCommits(located, (git) => workMakers(workspaces.commits, git, { place: located.workspace, path: located.path, passing: TRY_BRANCH_PREFIX }, workId));
      });
    },
    async idle() {
      await Promise.allSettled(pending.values());
    },
    async settled(workspaceId) {
      await (pending.get(workspaceId) ?? Promise.resolve()).catch(() => undefined);
    },
    async diff(workspaceId, options = {}) {
      const located = locate(workspaceId);
      return withFullIndex(located, async (git, admin) => {
        let mergeBase = options.base ?? "";
        if (!mergeBase) try {
          // The default branch as the repository has it now: a review
          // checkout is a clone whose own branches are a copy.
          const base = (await runGit(located.gitDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${located.component.defaultBranch}^{commit}`])).trim();
          mergeBase = (await runGit(admin, ["merge-base", "HEAD", base], git)).trim();
        } catch (error) {
          if (!(error instanceof GitError) || !located.workspace.baseSha) throw error;
          mergeBase = located.workspace.baseSha;
        }
        const compared = ["diff", "--cached", "--no-renames", ...(options.leaveOutLineEndings ? ["--ignore-cr-at-eol"] : [])];
        const numstat = lines(await runGit(admin, [...compared, "--numstat", "-z", mergeBase], git));
        const nameStatus = lines(await runGit(admin, ["diff", "--cached", "--no-renames", "--name-status", "-z", mergeBase], git));
        const statusOf = new Map<string, string>();
        for (let at = 0; at + 1 < nameStatus.length; at += 2) statusOf.set(nameStatus[at + 1]!, nameStatus[at]!);
        const files: DiffFile[] = numstat.map((entry) => {
          const [added, removed, ...rest] = entry.split("\t");
          const path = rest.join("\t");
          const binary = added === "-" && removed === "-";
          return { path, status: statusOf.get(path) ?? "M", added: binary ? null : Number(added), removed: binary ? null : Number(removed), binary };
        });
        const result: WorkspaceDiff = {
          mergeBase,
          files,
          ...(options.leaveOutLineEndings ? { lineEndings: lines(await runGit(admin, ["diff", "--cached", "--no-renames", "--numstat", "-z", mergeBase], git)).filter((entry) => !numstat.includes(entry)).map((entry) => entry.split("\t").slice(2).join("\t")) } : {}),
          totals: { files: files.length, added: files.reduce((sum, file) => sum + (file.added ?? 0), 0), removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0) },
        };
        if (options.hunks) {
          const limit = options.maxHunkBytes ?? DEFAULT_HUNK_BYTES;
          const text = await runGit(admin, [...compared, mergeBase, ...(options.path ? ["--", `:(literal)${options.path}`] : [])], git);
          const bytes = Buffer.from(text, "utf8");
          result.hunks = bytes.length > limit ? { text: bytes.subarray(0, limit).toString("utf8"), truncated: true } : { text, truncated: false };
        }
        return result;
      });
    },
    async createReview(input) {
      const where = componentAt(input.projectId, input.componentId);
      let sha: string;
      try {
        sha = (await runGit(where.gitDir, ["rev-parse", "--verify", "--quiet", `${input.sha}^{commit}`])).trim();
      } catch (error) {
        if (error instanceof GitError) throw new WorkspaceError(400, `${input.sha} is not a commit in ${input.projectId}/${input.componentId}`);
        throw error;
      }
      const workspace = workspaces.create({
        projectId: input.projectId, componentId: input.componentId, kind: GIT_WORKTREE_KIND, purpose: "review",
        pathRel: (id) => `${input.projectId}/${id}`, root, baseSha: sha, ...(input.sliceKey ? { sliceKey: input.sliceKey } : {}),
      });
      const path = folderOf(workspace);
      try {
        // The reviewed commit is pinned in the repository while the review
        // lasts: the clone borrows its objects, and a gc there must not
        // prune them (discardReview deletes the pin).
        await runGit(where.gitDir, ["update-ref", pinRef(workspace.id), sha]);
        mkdirSync(dirname(path), { recursive: true });
        // A clone of its own, not a linked worktree: its refs, config and
        // index are its own, and its objects are borrowed (alternates).
        // Its refs as files, which Hattera reads HEAD from (own-git.ts).
        await cloneShared(where.gitDir, path, quiet({ config: { "init.defaultRefFormat": "files" } }));
        const refused = madePathRefusal(path, workspace);
        if (refused) throw new WorkspaceError(409, `the review checkout was not made where it was recorded: ${refused}`);
        // Made just now, and no reviewer has been there yet.
        const admin = join(path, ".git");
        const git = quiet({ cwd: path, workTree: path });
        // No remote: nothing set up there points back at the repository.
        await runGit(admin, ["remote", "remove", "origin"], git);
        // LFS files stay pointers, and nothing is ever fetched: for this
        // checkout (GIT_LFS_SKIP_SMUDGE, from quiet) and for any git the
        // reviewer runs there (the clone's own config, as `git lfs install
        // --skip-smudge` writes it).
        for (const [key, value] of Object.entries(LFS_POINTERS)) {
          await runGit(admin, ["config", key, value], git);
        }
        await runGit(admin, ["checkout", "--quiet", "--detach", sha], git);
        // The review starts at the reviewed commit, read from git: its
        // verdict is taken only while HEAD is still there (reviewCheck).
        const head = (await runGit(admin, ["rev-parse", "HEAD"], git)).trim();
        if (head !== sha) throw new WorkspaceError(409, `the review checkout is at ${head}, not the reviewed commit ${sha}`);
        // What the checkout left on disk, for reviewCheck to compare with.
        await writeManifest(workspace.id, sha, path, admin);
      } catch (error) {
        // The pin goes when the boot sweep discards this failed checkout.
        workspaces.setState(workspace.id, "failed", error instanceof Error ? error.message : String(error));
        throw error;
      }
      workspaces.setHead(workspace.id, sha);
      return workspaces.setState(workspace.id, "ready", `review checkout of ${sha.slice(0, 12)}: a clone of its own where tools may write; it is discarded when its review ends`);
    },
    async reviewCheck(workspaceId) {
      const located = locate(workspaceId);
      const { workspace, path } = located;
      if (workspace.purpose !== "review" || !workspace.baseSha) throw new WorkspaceError(409, `workspace ${workspaceId} is no review checkout`);
      const { baseSha } = workspace;
      return inCopy(located, async (own) => {
        const admin = own.gitDir;
        const git = await own.theirs();
        const head = await headOf(own);
        const onBranch = ((await readPlain(join(own.data, "HEAD"))) ?? "").startsWith("ref:");
        // Against the manifest Hattera wrote right after its own checkout, kept
        // where the reviewer cannot write: whatever conversions, filters or
        // LFS the repository has, an untouched file matches it, and no index
        // flag, attribute or replace ref can hide an edit, because the disk is
        // read directly.
        const manifest = await readManifest(workspaceId, baseSha);
        const index = new Map(indexEntries(await runGit(admin, ["ls-files", "-s", "-z"], git)).map((entry) => [entry.path, entry]));
        const tracked = new Set<string>();
        const known = new Set<string>();
        const changed = await mapLimit(manifest.entries, HASH_CONCURRENCY, async (entry) => {
          known.add(entry.path);
          if (entry.kind !== "submodule") return sameEntry(await diskEntry(path, entry.path), entry) ? null : entry.path;
          // The gitlink in the index, and the folder on disk.
          if (index.get(entry.path)?.oid !== entry.commit) return entry.path;
          return (await submoduleSame(located.gitDir, path, entry)) ? null : entry.path;
        });
        for (const file of changed) if (file) tracked.add(file);
        // Files added to the index since; a submodule is never "added".
        for (const entry of index.values()) if (!known.has(entry.path) && entry.mode !== "160000") tracked.add(entry.path);
        const untracked = (await untrackedFiles(admin, git, await ownerExcludesFile(located.gitDir, quiet()))).filter((file) => !tracked.has(file));
        return { reviewed: baseSha, head, onBranch, moved: onBranch || head !== baseSha, tracked: [...tracked].sort(), untracked };
      });
    },
    async integration(projectId, componentId, options = {}) {
      const where = componentAt(projectId, componentId);
      const ownerSet = where.component.integrationBranch;
      const branch = options.branch ?? ownerSet;
      if (!branch) throw new WorkspaceError(409, `${projectId}/${componentId} has no integration branch; the owner sets one in Settings, Projects`);
      // Hattera makes only its own integration branches; any other must be
      // the one the owner set.
      const own = branch.startsWith(HATTERA_INTEGRATION_PREFIX);
      if (branch !== ownerSet && !own) throw new WorkspaceError(409, `${branch} is not an integration branch of ${projectId}/${componentId}: the owner's is ${ownerSet ?? "not set"}, and Hattera's are under ${HATTERA_INTEGRATION_PREFIX}`);
      // One live workspace per integration branch, found by its branch.
      const live = workspaces.list({ projectId, componentId })
        .find((found) => found.purpose === "integration" && found.kind === GIT_WORKTREE_KIND && found.branch === branch && USABLE_STATES.has(found.state));
      if (live) return live;
      identityOf(where.component, "The integration workspace");
      const exists = await hasBranch(where.gitDir, branch);
      if (!exists && !own) throw new WorkspaceError(409, `integration branch ${branch} does not exist in ${projectId}/${componentId}`);
      // A branch Hattera makes starts from the default branch, as slices do.
      const baseRef = exists ? branch : where.component.defaultBranch;
      let baseSha: string;
      try {
        baseSha = (await runGit(where.gitDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}^{commit}`])).trim();
      } catch (error) {
        if (error instanceof GitError) throw new WorkspaceError(409, `${baseRef} has no commit in ${projectId}/${componentId}; an integration workspace starts from a commit`);
        throw error;
      }
      const workspace = workspaces.create({
        projectId, componentId, kind: GIT_WORKTREE_KIND, purpose: "integration", pathRel: (id) => `${projectId}/${id}`, root, branch, baseRef, baseSha,
      });
      const path = folderOf(workspace);
      try {
        mkdirSync(dirname(path), { recursive: true });
        // An existing branch is checked out here; a new one starts at the base.
        await runGit(where.gitDir, exists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, baseSha], quiet());
      } catch (error) {
        workspaces.setState(workspace.id, "failed", error instanceof Error ? error.message : String(error));
        throw error instanceof GitError ? new WorkspaceError(409, `the integration workspace could not be made: ${error.message}`) : error;
      }
      workspaces.setHead(workspace.id, baseSha);
      return workspaces.setState(workspace.id, "ready");
    },
    snapshot(workspaceId, message) {
      return queue(workspaceId, async () => {
        const located = locate(workspaceId);
        const identity = identityOf(located.component, "A turn checkpoint");
        return withFullIndex(located, async (options, admin) => {
          const tree = (await runGit(admin, ["write-tree"], options)).trim();
          const head = (await runGit(admin, ["rev-parse", "HEAD"], options)).trim();
          return (await runGit(admin, ["commit-tree", tree, "-p", head, "-m", message], { ...options, identity })).trim();
        });
      });
    },
    unseen,
    listFiles: async (workspaceId) => inCopy(locate(workspaceId), async (git) =>
      [...new Set(lines(await runGit(git.gitDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], await git.theirs({ maxOutputBytes: INDEX_OUTPUT_BYTES }))))]),
    withGit: async (workspaceId, work) => inCopy(locate(workspaceId), work),
    head: async (workspaceId) => ofCommits(locate(workspaceId), headOf),
    async runStartHead(workspaceId, runId) {
      return workspaces.runStarts(workspaceId).find((start) => start.runId === runId)?.sha ?? null;
    },
    uncommitted,
    filesInside,
    offBranch,
    branchHead: (workspaceId) => branchHead(locate(workspaceId)),
    async status(workspaceId) {
      const { tracked, untracked, merging } = await uncommitted(workspaceId);
      return { paths: [...tracked, ...untracked], merging };
    },
    async contains(workspaceId, sha) {
      const located = locate(workspaceId);
      try {
        await ofCommits(located, (git) => runGit(git.gitDir, ["merge-base", "--is-ancestor", sha, "HEAD"], git.options()));
        return true;
      } catch (error) {
        // Exit 1 is git's "no"; anything else (an unknown commit) is an error.
        if (error instanceof GitError && error.exitCode === 1) return false;
        throw error;
      }
    },
    async merge(workspaceId, sha, message, aside) {
      const located = locate(workspaceId);
      const identity = identityOf(located.component, "A merge");
      await recover(located);
      const before = await ofCommits(located, headOf);
      // A file the project ignored so far, and tracks from this merge on.
      await saveBefore(located, aside, await addedPaths(located, before, sha));
      const failed = await changing(located, async (git) => {
        // rerere off: a recorded resolution must never settle a conflict
        // silently (C8-d: no silent semantic merges).
        const options = git.options({ config: { "rerere.enabled": "false" }, env: { GIT_MERGE_AUTOEDIT: "no" } });
        try {
          await runGit(git.gitDir, ["merge", "--no-ff", "--no-edit", "-m", message, sha], { ...options, identity, signs: true });
          return null;
        } catch (error) {
          if (!(error instanceof GitError)) throw error;
          return { reason: error.message, conflicts: lines(await runGit(git.gitDir, ["diff", "--name-only", "--diff-filter=U", "--ignore-submodules=dirty", "-z"], options)) };
        }
      });
      if (failed) {
        await abortHalfMerge(located, aside);
        const after = await ofCommits(located, headOf);
        if (after !== before) throw new WorkspaceError(409, `the merge of ${sha} failed and left ${located.workspace.branch ?? workspaceId} at ${after}, not ${before}: ${failed.reason}`);
        return { merged: false, ...failed };
      }
      return { merged: true, head: await ofCommits(located, headOf) };
    },
    async moveBack(workspaceId, sha, aside) {
      const located = locate(workspaceId);
      await recover(located);
      // Else another branch would move, and this one keep what is taken back.
      const off = await offBranch(workspaceId);
      if (off !== null) throw new WorkspaceError(409, off);
      const head = await ofCommits(located, headOf);
      if (head === sha) return;
      try {
        await ofCommits(located, (git) => runGit(git.gitDir, ["merge-base", "--is-ancestor", sha, "HEAD"], git.options()));
      } catch (error) {
        if (error instanceof GitError) throw new WorkspaceError(409, `${sha} is not behind HEAD ${head} of workspace ${workspaceId}; only Hattera's own merge commits are taken back`);
        throw error;
      }
      await goTo(located, aside, head, sha);
    },
    async setLeftAside(workspaceId, expected, aside) {
      const located = locate(workspaceId);
      const { workspace, path } = located;
      const holder = workspaces.lease(workspaceId)?.holder ?? "";
      if (workspace.purpose !== "integration" || !holder.startsWith("merge:")) {
        throw new WorkspaceError(409, `workspace ${workspaceId} is not an integration workspace in a merge; what is uncommitted there is left as it is`);
      }
      await recover(located);
      const off = await offBranch(workspaceId);
      if (off !== null) throw new WorkspaceError(409, off);
      const { move } = asideOf(located, aside);
      const restoreTracked = async (tracked: readonly string[]) => {
        await saveBefore(located, aside, tracked, { tracked: true, clear: true });
        await changing(located, async ({ gitDir, options }) => {
          for (let at = 0; at < tracked.length; at += PATHS_PER_CALL) {
            const paths = tracked.slice(at, at + PATHS_PER_CALL).map((file) => `:(literal)${file}`);
            // A file flagged as unchanged or skipped is restored like any other.
            const listed = lines(await runGit(gitDir, ["ls-files", "-z", "--", ...paths], options()));
            for (const flag of listed.length ? ["--no-assume-unchanged", "--no-skip-worktree"] : []) await runGit(gitDir, ["update-index", flag, "--", ...listed], options());
            await runGit(gitDir, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths], options());
          }
        });
      };
      let held = await uncommitted(workspaceId);
      if (held.head !== expected) {
        // Back to the commit before anything untracked is read: the ignore
        // rules of the checks' own commit are not the project's.
        const ref = `${LEFTOVERS_REF}${holder.slice("merge:".length)}`;
        await runGit(located.gitDir, ["update-ref", ref, held.head]);
        if (!aside.refs.includes(ref)) aside.refs.push(ref);
        if (held.tracked.length) await restoreTracked(held.tracked);
        await abortHalfMerge(located, aside);
        // A file it began to track may be older than it, and goes with it.
        await saveBefore(located, aside, await addedPaths(located, expected, held.head), { tracked: true });
        await goTo(located, aside, held.head, expected);
        held = await uncommitted(workspaceId);
      }
      // Again after a round: a .gitignore the checks wrote hides files until
      // it is gone.
      for (let pass = 0; pass < ASIDE_PASSES && (held.tracked.length || held.untracked.length || held.merging); pass += 1) {
        if (held.tracked.length) await restoreTracked(held.tracked);
        await abortHalfMerge(located, aside);
        const { untracked } = await uncommitted(workspaceId);
        const folders = untracked.filter((entry) => entry.endsWith("/"));
        for (const file of [...untracked.filter((entry) => !entry.endsWith("/")), ...await filesInside(workspaceId, folders)]) {
          // A repository of its own is one entry, `x/`.
          await move(file.replace(/\/$/, ""));
        }
        for (const one of folders) await removeEmptyFolders(join(path, one));
        held = await uncommitted(workspaceId);
      }
      aside.rest = [...held.tracked, ...held.untracked];
    },
    async abortMerge(workspaceId, aside) {
      const off = await offBranch(workspaceId);
      if (off !== null) throw new WorkspaceError(409, off);
      await recover(locate(workspaceId));
      return abortHalfMerge(locate(workspaceId), aside);
    },
    async remove(workspaceId, options = {}) {
      // A review checkout goes from the root and its recorded pathRel, even
      // when its project no longer resolves here.
      const asked = workspaces.get(workspaceId);
      if (asked?.purpose === "review" && asked.kind === GIT_WORKTREE_KIND) {
        return oneDiscardAtATime(workspaceId, async () => {
          const review = workspaces.get(workspaceId) ?? asked;
          if (review.state === "removed" || review.state === "archived") return review;
          const reviewPath = folderOf(review);
          const busy = deps.reviewInUse?.(workspaceId, reviewPath) ?? null;
          if (busy) throw new WorkspaceError(409, `${REVIEW_IN_USE}: ${busy}`);
          return discardReview(review, reviewPath);
        });
      }
      const located = locate(workspaceId);
      const { workspace, component, gitDir, path } = located;
      if (workspace.state === "removed" || workspace.state === "archived") return workspace;
      if (workspaces.lease(workspaceId)) throw new WorkspaceError(409, `folder ${workspaceId} is held by a writer; remove it after it is handed back`);
      const keep = (reason: string) => workspaces.setState(workspaceId, "kept", reason);
      if (!existsSync(path)) return keep("workspace folder is missing");
      // What is deleted next cannot be had back.
      const held = await uncommitted(workspaceId, { everyFile: true });
      if (held.tracked.length || held.untracked.length || held.merging) return keep("uncommitted changes");
      const branch = workspace.branch;
      if (branch) {
        const landed = [component.defaultBranch, ...(component.integrationBranch ? [component.integrationBranch] : [])].map((name) => `refs/heads/${name}`);
        const unmerged = Number((await runGit(gitDir, ["rev-list", "--count", `refs/heads/${branch}`, "--not", ...landed])).trim());
        if (unmerged > 0 && !options.keepBranch) return keep(`unmerged: ${unmerged} commit(s) on ${branch} are not on ${landed.map((ref) => ref.slice("refs/heads/".length)).join(" or ")}`);
        const head = (await runGit(gitDir, ["rev-parse", `refs/heads/${branch}`])).trim();
        await runGit(gitDir, ["update-ref", `refs/hattera/archive/${workspaceId}`, head]);
      }
      try {
        const why = await dropWorktree(located);
        if (why !== null) return keep(`the worktree was not removed: ${why}`);
      } catch (error) {
        return keep(`the worktree could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (branch && options.keepBranch) return workspaces.setState(workspaceId, "archived", `worktree removed; branch ${branch} kept, and refs/hattera/archive/${workspaceId}`);
      if (branch) {
        try {
          await runGit(gitDir, ["branch", "-d", branch], quiet());
        } catch (error) {
          if (error instanceof GitError) return keep(`worktree removed; branch ${branch} kept: ${error.message}`);
          throw error;
        }
      }
      return workspaces.setState(workspaceId, "removed");
    },
    // Deleted whole, with whatever a setup or a command left: the copy was
    // made for the try and nobody works in it. Only what checks leave in an
    // integration worktree, which outlives them, is set aside (setLeftAside).
    async discardTry(workspaceId) {
      const { workspace, gitDir, path } = locate(workspaceId);
      if (!isTryCopy(workspace)) throw new WorkspaceError(409, `workspace ${workspaceId} was not made to try commands`);
      if (workspace.state === "removed") return null;
      const keep = (reason: string) => workspaces.setState(workspaceId, "kept", `not discarded: ${reason}`).stateReason;
      try {
        if (existsSync(path) || isLink(path)) {
          const refused = madePathRefusal(path, workspace);
          const why = refused ?? (await endPrograms(path)).why;
          if (why) return keep(why);
          await deleteTree(path);
        }
        // The folder is gone, so git only forgets the worktree: no force.
        await runGit(gitDir, ["worktree", "remove", path], quiet());
        await own.forget(workspaceId);
      } catch (error) {
        return keep(error instanceof Error ? error.message : String(error));
      }
      // Deleted only while it is still where it started: a commit a command
      // made there stays on the branch, and the state says so.
      let left: string | null = null;
      try {
        await runGit(gitDir, ["update-ref", "-d", `refs/heads/${workspace.branch!}`, workspace.baseSha!]);
      } catch (error) {
        left = `branch ${workspace.branch} was left: ${error instanceof Error ? error.message : String(error)}`;
      }
      workspaces.setState(workspaceId, "removed", `the work copy of a try, discarded${left ? `; ${left}` : ""}`);
      return left;
    },
  };
}

/** Run refs at lease take and release, and who made what came in between,
 * for git workspaces: the lease
 * observer the spine gives run-leases.ts. A ref that cannot be written is
 * reported through `failed` and the run goes on: the branch and the diff do
 * not depend on it, and commits nobody read are commits of nobody known. */
export function gitRunRefs(workspaces: Pick<WorkspaceStore, "get">, gitKind: Pick<GitKind, "markRun" | "noteWriter">,
  failed: (message: string) => void = (message) => console.error(`[workspaces] ${message}`)): LeaseObserver {
  const mark = (workspaceId: string, runId: string, edge: "start" | "end") => {
    if (workspaces.get(workspaceId)?.kind !== GIT_WORKTREE_KIND) return;
    gitKind.markRun(workspaceId, runId, edge).catch((error: unknown) => {
      failed(`could not write the ${edge} ref of run ${runId} in workspace ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const changed = (workspaceId: string) => {
    gitKind.noteWriter(workspaceId).catch((error: unknown) => {
      failed(`could not read who made the commits in workspace ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  return { taken: (workspaceId, runId) => mark(workspaceId, runId, "start"), released: (workspaceId, runId) => mark(workspaceId, runId, "end"), changed };
}

/** The environment of a process started in `cwd` (procs.ts spawnCli): in a
 * git workspace (its folder or below, under the root it was made under, or
 * `legacyRoot` for one made before 0089), `env` plus the component's commit
 * identity; anywhere else, `env` itself. A workspace whose component has no
 * identity is refused (a missing identity is a setup error, never the
 * global one). */
export function workspaceProcessEnv(workspaces: Pick<WorkspaceStore, "list">, gitKind: Pick<GitKind, "processEnv">, legacyRoot: string, cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const target = comparablePath(cwd);
  const workspace = workspaces.list().find((found) => {
    if (found.kind !== GIT_WORKTREE_KIND) return false;
    const inside = relative(comparablePath(workspaceFolder(found, legacyRoot)), target);
    return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  });
  return workspace ? gitKind.processEnv(workspace.id, env) : env;
}
