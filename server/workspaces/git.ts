// The one way workspace code runs git (P2-17, extended by P2-19): always with
// an explicit git dir, because the owner's repos keep git in `.pgit` and a
// plain `git` in their checkout finds no repository (rnd/spikes/SP-6-
// workspaces.md). Arguments go to execFile as a list, never through a shell,
// and git's own environment variables from Hattera's process are dropped, so
// a GIT_DIR or GIT_INDEX_FILE that Hattera happened to start with can never
// point a call at another repository.
import { execFile } from "node:child_process";

const GIT_TIMEOUT_MS = 30_000;

export class GitError extends Error {
  readonly args: readonly string[];
  constructor(args: readonly string[], message: string) {
    super(message);
    this.name = "GitError";
    this.args = args;
  }
}

/** Hattera's environment without git's own variables. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return { ...env, ...extra };
}

/** Run git against `gitDir`. Resolves with stdout; rejects with a GitError
 * carrying git's own message. */
export function runGit(gitDir: string, args: readonly string[], options: { cwd?: string } = {}): Promise<string> {
  const full = [`--git-dir=${gitDir}`, ...args];
  return new Promise((resolvePromise, rejectPromise) => {
    execFile("git", full, { cwd: options.cwd, env: gitEnv(), windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) rejectPromise(new GitError(args, `git ${args[0] ?? ""}: ${(stderr || error.message).trim().slice(0, 400)}`));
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
