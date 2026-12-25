// The one way workspace code runs git (P2-17, extended by P2-19): always with
// an explicit git dir (`cloneShared` alone names none, see there), because
// the owner's repos keep git in `.pgit` and a plain `git` in their checkout
// finds no repository (rnd/spikes/SP-6-
// workspaces.md). Arguments go to execFile as a list, never through a shell,
// and git's own environment variables from Hattera's process are dropped, so
// a GIT_DIR or GIT_INDEX_FILE that Hattera happened to start with can never
// point a call at another repository.
//
// Rules this runner enforces on every call (P2-19, SP-6):
// - No forced or destructive options: `--force`, `--hard`, `-D` and
//   `--mirror` are refused, whatever the subcommand.
// - Hattera never pushes. A push the owner asks for later may name branches
//   only: a refspec that touches `refs/hattera/` (run and archive refs) or
//   names a whole ref namespace is refused (`checkPushRefspecs`).
// - The commit identity is passed with `-c user.name=... -c user.email=...`
//   on Hattera's calls and as GIT_CONFIG_* variables for engines and the
//   terminal (`identityEnv`). There is no fallback to the global identity:
//   a call that needs one and has none is refused.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { childEnv, DIRECT } from "../child-env.ts";
import type { DetectedRepository } from "../../shared/projects.ts";
import { canonicalPath } from "./real-path.ts";

const GIT_TIMEOUT_MS = 30_000;
/** The most one call may print, unless the call says otherwise. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class GitError extends Error {
  readonly args: readonly string[];
  /** git's exit code; null when git did not run or was stopped. */
  readonly exitCode: number | null;
  constructor(args: readonly string[], message: string, exitCode: number | null = null) {
    super(message);
    this.name = "GitError";
    this.args = args;
    this.exitCode = exitCode;
  }
}

/** git printed more than the call takes. `partial` is what it printed up to
 * there. */
export class GitOutputError extends GitError {
  readonly partial: string;
  constructor(args: readonly string[], partial: string) {
    super(args, `git ${args[0] ?? ""}: printed more than Hattera reads from one call`);
    this.name = "GitOutputError";
    this.partial = partial;
  }
}

/** Commits as they were made. A replace ref (`git replace`) or a grafts file,
 * which a worker can write, puts another commit in the place of the one named,
 * so what was verified would not be what is merged. A shallow file stays in
 * use: a shallow repository cannot be read without it, and it only leaves
 * out parents, never changes what a commit holds. The grafts file is one
 * that cannot be there: for one that is, even empty, git prints a hint. */
export const COMMITS_AS_MADE = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null/none" } as const;

/** What git finds its settings by, besides its own PATH and HOME. */
const GIT_FINDS = [...DIRECT, "XDG_CONFIG_HOME"] as const;

/** What signs a commit when the owner's settings ask for it: the SSH agent
 * and GnuPG's folder. For the call that makes one, never for every call. */
const SIGNS = ["SSH_AUTH_SOCK", "GNUPGHOME"] as const;

/** The environment of Hattera's own git calls. Never process.env: git starts
 * the filter, diff and merge programs a repository's settings name, a bot may
 * have written those, and process.env holds the owner's saved keys
 * (../child-env.ts).
 *
 * No call of Hattera's asks for a remote. Git itself does in a partial clone,
 * for an object that is not there, and it then has only what a program finds
 * under HOME to sign in with. A fetch or a push added here has the same want:
 * name what it needs, as SIGNS does for the call that makes a commit. */
export function gitEnv(extra: Readonly<Record<string, string | undefined>> = {}, signs = false): NodeJS.ProcessEnv {
  return childEnv({ pass: signs ? [...GIT_FINDS, ...SIGNS] : GIT_FINDS, set: { ...COMMITS_AS_MADE, ...extra } });
}

/** The author and committer of commits made in a workspace. */
export interface GitIdentity {
  name: string;
  email: string;
}

export class MissingIdentityError extends Error {
  constructor(what: string) {
    super(`${what} needs a commit identity, and the component has none. Set the commit name and email on the project component (Settings, Projects); Hattera never falls back to the global git identity.`);
    this.name = "MissingIdentityError";
  }
}

function checkIdentity(identity: GitIdentity | null | undefined, what: string): GitIdentity {
  if (!identity || !identity.name.trim() || !identity.email.trim()) throw new MissingIdentityError(what);
  return identity;
}

/** The environment for a process that may run git in a workspace (an
 * engine, the terminal, a project's command): `base` without git's
 * variables, plus the identity as GIT_CONFIG_* entries, which outrank every
 * config file, the global one included. `base` has no default: a caller that
 * forgot it once handed a project's setup every saved key. What is not an
 * engine starts from childEnv (../child-env.ts), never from process.env. */
export function identityEnv(identity: GitIdentity | null | undefined, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const checked = checkIdentity(identity, "A process in a writer workspace");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (!key.startsWith("GIT_")) env[key] = value;
  return {
    ...env,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: checked.name,
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: checked.email,
  };
}

const REFUSED_OPTIONS = new Set(["--force", "-f", "--hard", "-D", "--mirror"]);
const NO_FORCE_SHORT = new Set(["worktree", "branch", "checkout", "switch", "clean", "push", "update-ref", "rm"]);

/** Refspecs a push may carry: branches only, never Hattera's private refs or
 * a whole namespace. */
export function checkPushRefspecs(refspecs: readonly string[]): void {
  if (refspecs.length === 0) throw new GitError(["push"], "a push names its branches; a bare push could send whatever push.default and remote config say");
  for (const refspec of refspecs) {
    const sides = refspec.replace(/^\+/, "").split(":");
    if (refspec.startsWith("+") || sides.some((side) => side.includes("*") || side.startsWith("refs/hattera/") || side === "refs/hattera" || (side.startsWith("refs/") && !side.startsWith("refs/heads/")))) {
      throw new GitError(["push", refspec], `push refspec ${refspec} is refused: a push sends named branches only, never refs/hattera/* or a whole ref namespace`);
    }
  }
}

function checkArgs(args: readonly string[]): void {
  const sub = args.find((arg) => !arg.startsWith("-"));
  for (const arg of args) {
    if (REFUSED_OPTIONS.has(arg) && (arg !== "-f" || (sub !== undefined && NO_FORCE_SHORT.has(sub)))) {
      throw new GitError(args, `git ${sub ?? ""} ${arg} is refused: Hattera never forces, hard-resets or mirrors`);
    }
  }
  if (sub === "push") checkPushRefspecs(args.slice(args.indexOf("push") + 1).filter((arg) => !arg.startsWith("-")).slice(1));
}

export interface RunGitOptions {
  cwd?: string;
  /** The work tree, for calls that read or write files. */
  workTree?: string;
  /** Added as `-c user.name=... -c user.email=...`; required for calls
   * that make commits. */
  identity?: GitIdentity;
  /** Extra variables, such as GIT_INDEX_FILE for a temporary index. */
  env?: NodeJS.ProcessEnv;
  /** The call makes a commit the owner's settings may want signed: it gets
   * what signs one (SIGNS). */
  signs?: boolean;
  /** Config given with `-c` (for example core.hooksPath). */
  config?: Readonly<Record<string, string>>;
  /** The most the call may print (16 MB when left out); past it the call
   * fails with a GitOutputError. */
  maxOutputBytes?: number;
  /** Written to git's stdin. */
  input?: string | Buffer;
  /** How long the call may take; 30 s when left out. */
  timeoutMs?: number;
}

/** The arguments `runGit` passes, for tests and logs. */
export function gitArgs(gitDir: string, args: readonly string[], options: RunGitOptions = {}): string[] {
  checkArgs(args);
  const config = { ...options.config, ...(options.identity ? { "user.name": options.identity.name, "user.email": options.identity.email } : {}) };
  return [
    ...Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
    `--git-dir=${gitDir}`,
    ...(options.workTree ? [`--work-tree=${options.workTree}`] : []),
    ...args,
  ];
}

/** Calls that create, move or delete a ref. */
const REF_WRITERS = new Set(["update-ref", "branch", "worktree", "merge", "reset"]);
const writesRefs = (args: readonly string[]) => REF_WRITERS.has(args[0] ?? "");
const refWrites = new Map<string, Promise<unknown>>();

/** The repository a git dir belongs to: a linked worktree's own git dir
 * names the one its refs live in. */
function refStore(gitDir: string): string {
  try {
    return canonicalPath(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()));
  } catch {
    return canonicalPath(gitDir);
  }
}

/** One ref write at a time per repository. Git keeps a ref as a file in
 * folders named after it, and deleting the last ref in a folder removes the
 * folder; a ref created there at that moment fails with "unable to create
 * directory". A review that ended and the next one starting did that to each
 * other. The time limit of a call starts when it runs, not while it waits. */
function oneRefWriteAtATime<T>(gitDir: string, run: () => Promise<T>): Promise<T> {
  const store = refStore(gitDir);
  const done = (refWrites.get(store) ?? Promise.resolve()).then(run, run);
  const settled = done.then(() => undefined, () => undefined);
  refWrites.set(store, settled);
  void settled.then(() => { if (refWrites.get(store) === settled) refWrites.delete(store); });
  return done;
}

/** Run git against `gitDir`. Resolves with stdout; rejects with a GitError
 * carrying git's own message. */
export function runGit(gitDir: string, args: readonly string[], options: RunGitOptions = {}): Promise<string> {
  let full: string[];
  try {
    full = gitArgs(gitDir, args, options);
  } catch (error) {
    return Promise.reject(error);
  }
  const run = () => new Promise<string>((resolvePromise, rejectPromise) => {
    const child = execFile("git", full, { cwd: options.cwd, env: gitEnv(options.env, options.signs), windowsHide: true, encoding: "utf8", timeout: options.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: options.maxOutputBytes ?? MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") rejectPromise(new GitOutputError(args, stdout));
        else if (error) rejectPromise(new GitError(args, `git ${args[0] ?? ""}: ${(stderr || error.message).trim().slice(0, 400)}`, typeof error.code === "number" ? error.code : null));
        else resolvePromise(stdout);
      });
    if (options.input !== undefined) {
      // A git that ends before it has read all says so by its exit code.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
  return writesRefs(args) ? oneRefWriteAtATime(gitDir, run) : run();
}

/** A local clone of `source` (a git dir) at `dest` that borrows its objects
 * through alternates (`--shared`), with no checkout. The one call made
 * without `--git-dir`: a git dir named here would become the new clone's
 * own. The same refusals apply; `config` is given with `-c`. A review
 * checkout is such a clone (git-kind.ts createReview). */
export function cloneShared(source: string, dest: string, options: Pick<RunGitOptions, "config" | "env"> = {}): Promise<string> {
  const args = ["clone", "--shared", "--no-checkout", "--quiet", "--", source, dest];
  try {
    checkArgs(args);
  } catch (error) {
    return Promise.reject(error);
  }
  const full = [...Object.entries(options.config ?? {}).flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...args];
  return new Promise((resolvePromise, rejectPromise) => {
    execFile("git", full, { env: gitEnv(options.env), windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) rejectPromise(new GitError(args, `git clone: ${(stderr || error.message).trim().slice(0, 400)}`, typeof error.code === "number" ? error.code : null));
        else resolvePromise(stdout);
      });
  });
}

/** As runGit, with stdout as bytes (a file's exact content). */
export function runGitBytes(gitDir: string, args: readonly string[], options: RunGitOptions = {}): Promise<Buffer> {
  let full: string[];
  try {
    full = gitArgs(gitDir, args, options);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    execFile("git", full, { cwd: options.cwd, env: gitEnv(options.env), windowsHide: true, encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) rejectPromise(new GitError(args, `git ${args[0] ?? ""}: ${(stderr.toString("utf8") || error.message).trim().slice(0, 400)}`, typeof error.code === "number" ? error.code : null));
        else resolvePromise(stdout);
      });
  });
}

/** Whether `gitDir` is a git repository's git dir. */
export async function isGitDir(gitDir: string): Promise<boolean> {
  try {
    await runGit(gitDir, ["rev-parse", "--git-dir"]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** Whether the local branch exists in the repository at `gitDir`. */
export async function hasBranch(gitDir: string, branch: string): Promise<boolean> {
  try {
    await runGit(gitDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** The branch HEAD names, and whether it has no commit yet (a repository
 * made with `git init` and nothing committed: its branch is "unborn", so no
 * ref exists for it). `branch` is null on a detached HEAD. */
export async function headBranch(gitDir: string): Promise<{ branch: string | null; unborn: boolean }> {
  let branch: string | null = null;
  try {
    // symbolic-ref reads HEAD itself, so it names an unborn branch too.
    branch = (await runGit(gitDir, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || null;
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
  }
  let unborn = false;
  try {
    await runGit(gitDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    unborn = true;
  }
  return { branch, unborn };
}

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Dot folders of `folder` that look like a git dir, in the order tried. A
 * `.git` file (a linked worktree's pointer) is not one: that folder belongs
 * to another repository's checkout. */
function gitDirCandidates(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.startsWith(".") && name !== "." && name !== "..");
  } catch {
    return [];
  }
  const rank = (name: string) => (name === ".git" ? 0 : name === ".pgit" ? 1 : 2);
  return names
    .filter((name) => isDirectory(join(folder, name)) && isDirectory(join(folder, name, "objects")) && isDirectory(join(folder, name, "refs")))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The repository a folder is in, found by looking in the folder and each
 * folder above it for a git dir: `.git` first, then `.pgit`, then any other
 * dot folder laid out as one (the owner's repos may keep git elsewhere).
 * Null outside a repository. */
export async function detectRepository(folder: string): Promise<DetectedRepository | null> {
  let current = resolve(folder);
  if (!isDirectory(current)) return null;
  for (;;) {
    for (const gitDirName of gitDirCandidates(current)) {
      const gitDir = join(current, gitDirName);
      if (!(await isGitDir(gitDir))) continue;
      const head = await headBranch(gitDir);
      return { root: current, gitDirName, branch: head.branch, hasCommits: !head.unborn };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
