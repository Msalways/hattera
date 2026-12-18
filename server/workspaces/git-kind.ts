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
// - Hooks never run from Hattera's calls (core.hooksPath points at an empty
//   folder Hattera owns), and LFS smudge is skipped at checkout.
// - Run refs `refs/hattera/runs/<runId>/start` and `/end` record the
//   worktree's whole state (untracked files included) through a temporary
//   index; they are on no branch, and git.ts refuses any push of them.
// - Diffs come from git against the merge base, through a temporary index,
//   so untracked and binary files are listed and the worktree's own index
//   is never touched.
// - Review checkouts (P2-20) are detached at an exact commit, with every
//   file and folder made read-only, and take no lease. The integration
//   workspace is one per component, on its integration branch; its lease is
//   the merge lock.
// - Remove only a clean workspace with nothing unmerged, after writing
//   `refs/hattera/archive/<workspaceId>`, with `worktree remove` (no
//   force) and `branch -d` (never -D). Anything else is kept, with the reason.
import { execFile } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { ulid } from "../hdb/ulid.ts";
import type { ProjectComponentView } from "../../shared/projects.ts";
import { GitError, hasBranch, headBranch, identityEnv, MissingIdentityError, runGit, type GitIdentity, type RunGitOptions } from "./git.ts";
import type { ProjectStore } from "./projects.ts";
import type { LeaseObserver } from "./run-leases.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

export const GIT_WORKTREE_KIND = "git_worktree";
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
}

export interface NewReviewCheckout {
  projectId: string;
  componentId: string;
  /** The exact commit to review. */
  sha: string;
  sliceKey?: string;
}

export interface GitKindDeps {
  projects: Pick<ProjectStore, "get" | "resolve">;
  workspaces: WorkspaceStore;
  /** The place's workspace root (root.ts). */
  root: string;
  platform?: NodeJS.Platform;
}

export interface GitKind {
  create(input: NewGitWorkspace): Promise<Workspace>;
  /** The workspace's folder on this machine. */
  pathOf(workspaceId: string): string;
  /** The environment for an engine or the terminal in the workspace: the
   * component's identity as GIT_CONFIG_* entries. Refused without one. */
  processEnv(workspaceId: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Writes `refs/hattera/runs/<runId>/<edge>` from the worktree's state.
   * `start` is written once; `end` moves to the latest release. */
  markRun(workspaceId: string, runId: string, edge: "start" | "end"): Promise<string>;
  /** Resolves when the workspace's queued ref writes are done (the
   * dispatcher awaits this before an engine starts). */
  settled(workspaceId: string): Promise<void>;
  /** Against the merge base with the default branch, the worktree as it is
   * now (uncommitted and untracked files too). `path` limits the hunks to
   * one file (the Changes tab's branch diff, UI-40). */
  diff(workspaceId: string, options?: { hunks?: boolean; maxHunkBytes?: number; path?: string }): Promise<WorkspaceDiff>;
  /** A read-only review checkout, detached at `sha` (P2-20). No lease. */
  createReview(input: NewReviewCheckout): Promise<Workspace>;
  /** The component's integration workspace on its integration branch: the
   * live one, or a new one (P2-20). Its lease is the merge lock. */
  integration(projectId: string, componentId: string): Promise<Workspace>;
  /** The worktree's HEAD commit now. */
  head(workspaceId: string): Promise<string>;
  /** A commit of the worktree's whole state now (untracked files too),
   * through a temporary index, on no ref (SV-04b keeps it under a turn ref). */
  snapshot(workspaceId: string, message: string): Promise<string>;
  /** The worktree's folder and its own git dir. */
  gitDirsOf(workspaceId: string): { path: string; admin: string; gitDir: string };
  /** Removes a clean, merged workspace; otherwise marks it kept with the
   * reason. Never forces. With `keepBranch` (the owner's OK for a stale,
   * unmerged workspace, P2-21) only the worktree goes: the branch and an
   * archive ref keep its commits, and the workspace is `archived`. */
  remove(workspaceId: string, options?: { keepBranch?: boolean }): Promise<Workspace>;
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

/** The worktree's own git dir, from its `.git` file. */
export function worktreeAdminDir(path: string): string {
  const pointer = readFileSync(join(path, ".git"), "utf8").trim();
  const match = /^gitdir:\s*(.+)$/m.exec(pointer);
  if (!match) throw new WorkspaceError(409, `${path}/.git is not a worktree pointer`);
  return isAbsolute(match[1]!) ? match[1]! : resolve(path, match[1]!);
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
 * left as it is. Links are not followed. */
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

export function createGitKind(deps: GitKindDeps): GitKind {
  const { projects, workspaces, root } = deps;
  const platform = deps.platform ?? process.platform;
  const pending = new Map<string, Promise<unknown>>();

  /** An empty folder Hattera owns, as core.hooksPath: no repository hook
   * runs from Hattera's own git calls. */
  function quiet(extra: RunGitOptions = {}): RunGitOptions {
    const hooks = join(root, ".hattera-no-hooks");
    mkdirSync(hooks, { recursive: true });
    return { ...extra, config: { "core.hooksPath": hooks, ...extra.config }, env: { GIT_LFS_SKIP_SMUDGE: "1", ...extra.env } };
  }

  function locate(workspaceId: string): Located {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
    if (workspace.kind !== GIT_WORKTREE_KIND) throw new WorkspaceError(409, `workspace ${workspaceId} is of kind ${workspace.kind}, not ${GIT_WORKTREE_KIND}`);
    return { workspace, ...componentAt(workspace.projectId, workspace.componentId, workspace.placeId), path: join(root, workspace.pathRel) };
  }

  function componentAt(projectId: string, componentId: string, placeId = "host"): Omit<Located, "workspace" | "path"> {
    const component = projects.get(projectId)?.components.find((found) => found.componentId === componentId);
    if (!component) throw new WorkspaceError(404, `project ${projectId} has no component ${componentId}`);
    const repoRoot = projects.resolve(projectId, componentId, placeId);
    if (!repoRoot) throw new WorkspaceError(409, `this machine has no path registered for ${projectId}/${componentId}`);
    return { component, repoRoot, gitDir: join(repoRoot, component.gitDirName) };
  }

  function identityOf(component: ProjectComponentView, what: string): GitIdentity {
    if (!component.commitIdentity) throw new WorkspaceError(409, new MissingIdentityError(what).message);
    return component.commitIdentity;
  }

  /** One ref write at a time per workspace, in order. */
  function queue<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const previous = pending.get(workspaceId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    pending.set(workspaceId, next);
    return next;
  }

  /** Runs `work` with a temporary copy of the worktree's index holding
   * every file in the worktree, untracked ones included. The worktree's
   * own index is not touched. */
  async function withFullIndex<T>(located: Located, work: (options: RunGitOptions, admin: string) => Promise<T>): Promise<T> {
    const admin = worktreeAdminDir(located.path);
    const index = join(tmpdir(), `hattera-index-${ulid()}`);
    if (existsSync(join(admin, "index"))) copyFileSync(join(admin, "index"), index);
    const options = quiet({ cwd: located.path, workTree: located.path, env: { GIT_INDEX_FILE: index } });
    try {
      await runGit(admin, ["add", "-A"], options);
      return await work(options, admin);
    } finally {
      rmSync(index, { force: true });
    }
  }

  async function copyIncludes(located: Omit<Located, "workspace">): Promise<void> {
    const list = join(located.repoRoot, INCLUDE_FILE);
    if (!existsSync(list)) return;
    const options = quiet({ cwd: located.repoRoot, workTree: located.repoRoot });
    const listed = lines(await runGit(located.gitDir, ["ls-files", "-z", "--others", "--ignored", `--exclude-from=${list}`], options));
    if (listed.length === 0) return;
    // Only files git ignores: tracked files come with the checkout, and an
    // untracked file the repository does not ignore is the owner's work.
    const ignored = lines(await runGit(located.gitDir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...listed.map((path) => `:(literal)${path}`)], options));
    for (const relative of ignored) {
      const target = join(located.path, relative);
      if (existsSync(target)) continue; // never overwrite
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(located.repoRoot, relative), target, constants.COPYFILE_EXCL);
    }
  }

  function runSetup(path: string, command: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
    return new Promise((done) => {
      execFile(command[0]!, command.slice(1), { cwd: path, env, windowsHide: true, encoding: "utf8", timeout: SETUP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (error, _stdout, stderr) => done(error ? `setup ${command.join(" ")} failed: ${(stderr || error.message).trim().slice(-400)}` : null));
    });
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
      if (await hasBranch(where.gitDir, input.branch)) throw new WorkspaceError(409, `branch ${input.branch} already exists; a new workspace starts a new branch`);
      const workspace = workspaces.create({
        projectId: input.projectId, componentId: input.componentId, kind: GIT_WORKTREE_KIND, purpose: input.purpose,
        pathRel: (id) => `${input.projectId}/${id}`, branch: input.branch, baseRef, baseSha, ...(input.sliceKey ? { sliceKey: input.sliceKey } : {}),
      });
      const path = join(root, workspace.pathRel);
      try {
        mkdirSync(dirname(path), { recursive: true });
        await runGit(where.gitDir, ["worktree", "add", "-b", input.branch, path, baseSha], quiet());
      } catch (error) {
        workspaces.setState(workspace.id, "failed", error instanceof Error ? error.message : String(error));
        throw error;
      }
      workspaces.setHead(workspace.id, baseSha);
      workspaces.setState(workspace.id, "setting-up");
      try {
        await copyIncludes({ ...where, path });
        const setupFile = join(path, SETUP_FILE);
        const command = existsSync(setupFile) ? setupCommand(readFileSync(setupFile, "utf8"), platform) : null;
        const failed = command ? await runSetup(path, command, identityEnv(identity)) : null;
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
        const ref = `refs/hattera/runs/${runId}/${edge}`;
        if (edge === "start") {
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
    async settled(workspaceId) {
      await (pending.get(workspaceId) ?? Promise.resolve()).catch(() => undefined);
    },
    async diff(workspaceId, options = {}) {
      const located = locate(workspaceId);
      return withFullIndex(located, async (git, admin) => {
        let mergeBase: string;
        try {
          mergeBase = (await runGit(admin, ["merge-base", "HEAD", `refs/heads/${located.component.defaultBranch}`], git)).trim();
        } catch (error) {
          if (!(error instanceof GitError) || !located.workspace.baseSha) throw error;
          mergeBase = located.workspace.baseSha;
        }
        const numstat = lines(await runGit(admin, ["diff", "--cached", "--no-renames", "--numstat", "-z", mergeBase], git));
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
          totals: { files: files.length, added: files.reduce((sum, file) => sum + (file.added ?? 0), 0), removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0) },
        };
        if (options.hunks) {
          const limit = options.maxHunkBytes ?? DEFAULT_HUNK_BYTES;
          const text = await runGit(admin, ["diff", "--cached", "--no-renames", mergeBase, ...(options.path ? ["--", `:(literal)${options.path}`] : [])], git);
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
        pathRel: (id) => `${input.projectId}/${id}`, baseSha: sha, ...(input.sliceKey ? { sliceKey: input.sliceKey } : {}),
      });
      const path = join(root, workspace.pathRel);
      try {
        mkdirSync(dirname(path), { recursive: true });
        await runGit(where.gitDir, ["worktree", "add", "--detach", path, sha], quiet());
        setTreeWritable(path, false);
      } catch (error) {
        workspaces.setState(workspace.id, "failed", error instanceof Error ? error.message : String(error));
        throw error;
      }
      workspaces.setHead(workspace.id, sha);
      return workspaces.setState(workspace.id, "ready", "read-only review checkout");
    },
    async integration(projectId, componentId) {
      const where = componentAt(projectId, componentId);
      const branch = where.component.integrationBranch;
      if (!branch) throw new WorkspaceError(409, `${projectId}/${componentId} has no integration branch; the owner sets one in Settings, Projects`);
      const live = workspaces.list({ projectId, componentId }).find((found) => found.purpose === "integration" && found.kind === GIT_WORKTREE_KIND && USABLE_STATES.has(found.state));
      if (live) return live;
      identityOf(where.component, "The integration workspace");
      if (!(await hasBranch(where.gitDir, branch))) throw new WorkspaceError(409, `integration branch ${branch} does not exist in ${projectId}/${componentId}`);
      const baseSha = (await runGit(where.gitDir, ["rev-parse", `refs/heads/${branch}`])).trim();
      const workspace = workspaces.create({
        projectId, componentId, kind: GIT_WORKTREE_KIND, purpose: "integration", pathRel: (id) => `${projectId}/${id}`, branch, baseRef: branch, baseSha,
      });
      const path = join(root, workspace.pathRel);
      try {
        mkdirSync(dirname(path), { recursive: true });
        // The branch exists: checked out here, no new branch.
        await runGit(where.gitDir, ["worktree", "add", path, branch], quiet());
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
    gitDirsOf(workspaceId) {
      const located = locate(workspaceId);
      return { path: located.path, admin: worktreeAdminDir(located.path), gitDir: located.gitDir };
    },
    async head(workspaceId) {
      const located = locate(workspaceId);
      return (await runGit(worktreeAdminDir(located.path), ["rev-parse", "HEAD"], { cwd: located.path, workTree: located.path })).trim();
    },
    async remove(workspaceId, options = {}) {
      const located = locate(workspaceId);
      const { workspace, component, gitDir, path } = located;
      if (workspace.state === "removed" || workspace.state === "archived") return workspace;
      // A review checkout is read-only: its owner gets write access back so
      // git can take the files away (it is clean and on no branch).
      if (workspace.purpose === "review" && existsSync(path)) setTreeWritable(path, true);
      if (workspaces.lease(workspaceId)) throw new WorkspaceError(409, `folder ${workspaceId} is held by a writer; remove it after it is handed back`);
      const keep = (reason: string) => workspaces.setState(workspaceId, "kept", reason);
      if (!existsSync(path)) return keep("workspace folder is missing");
      const admin = worktreeAdminDir(path);
      const git = quiet({ cwd: path, workTree: path });
      const status = lines(await runGit(admin, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], git));
      if (status.length > 0) return keep("uncommitted changes");
      const branch = workspace.branch;
      if (branch) {
        const landed = [component.defaultBranch, ...(component.integrationBranch ? [component.integrationBranch] : [])].map((name) => `refs/heads/${name}`);
        const unmerged = Number((await runGit(gitDir, ["rev-list", "--count", `refs/heads/${branch}`, "--not", ...landed])).trim());
        if (unmerged > 0 && !options.keepBranch) return keep(`unmerged: ${unmerged} commit(s) on ${branch} are not on ${landed.map((ref) => ref.slice("refs/heads/".length)).join(" or ")}`);
        const head = (await runGit(gitDir, ["rev-parse", `refs/heads/${branch}`])).trim();
        await runGit(gitDir, ["update-ref", `refs/hattera/archive/${workspaceId}`, head]);
      }
      try {
        await runGit(gitDir, ["worktree", "remove", path], quiet());
      } catch (error) {
        if (error instanceof GitError) return keep(`git refused to remove the worktree: ${error.message}`);
        throw error;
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
  };
}

/** Run refs at lease take and release, for git workspaces: the lease
 * observer the spine gives run-leases.ts. A ref that cannot be written is
 * reported through `failed` and the run goes on: the refs attribute work to
 * runs, and the branch and the diff do not depend on them. */
export function gitRunRefs(workspaces: Pick<WorkspaceStore, "get">, gitKind: Pick<GitKind, "markRun">,
  failed: (message: string) => void = (message) => console.error(`[workspaces] ${message}`)): LeaseObserver {
  const mark = (workspaceId: string, runId: string, edge: "start" | "end") => {
    if (workspaces.get(workspaceId)?.kind !== GIT_WORKTREE_KIND) return;
    gitKind.markRun(workspaceId, runId, edge).catch((error: unknown) => {
      failed(`could not write the ${edge} ref of run ${runId} in workspace ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  return { taken: (workspaceId, runId) => mark(workspaceId, runId, "start"), released: (workspaceId, runId) => mark(workspaceId, runId, "end") };
}

/** The environment of a process started in `cwd` (procs.ts spawnCli): in a
 * git workspace under `root`, `env` plus the component's commit identity;
 * anywhere else, `env` itself. A workspace whose component has no identity
 * is refused (a missing identity is a setup error, never the global one). */
export function workspaceProcessEnv(workspaces: Pick<WorkspaceStore, "list">, gitKind: Pick<GitKind, "processEnv">, root: string, cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inside = relative(resolve(root), resolve(cwd));
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return env;
  const parts = inside.split(/[\\/]/);
  if (parts.length < 2) return env;
  const pathRel = `${parts[0]}/${parts[1]}`;
  const workspace = workspaces.list({ projectId: parts[0] }).find((found) => found.pathRel === pathRel && found.kind === GIT_WORKTREE_KIND);
  return workspace ? gitKind.processEnv(workspace.id, env) : env;
}
