// SV-04b: the worktree checkpoint kind. A turn that runs in a git workspace
// is checkpointed in the workspace's own repository instead of a shadow
// repository: the whole worktree (untracked files included, through a
// temporary index) is committed when the turn starts and when it settles,
// and both ends are kept under `refs/hattera/turns/<key>/start` and `/end`
// (on no branch; git.ts refuses to push refs/hattera/*). Because both ends
// are the whole worktree, a change a shell command made (a `sed -i`) is
// listed and undone like an edit tool's.
//
// The conflict rule is SV-04a's: a file is put back only while it is still
// exactly what the turn left (undo), or what an undo put back (redo);
// otherwise "changed", and nothing is touched.
// Undo writes the file only; the worktree's index and branch stay as they
// are.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { RestoreDirection, RestoreOutcome, TurnFileStat } from "../checkpoints.ts";
import { parseTurnFiles, TURN_DIFF_MAX_BYTES } from "../checkpoints.ts";
import { runGit, runGitBytes } from "./git.ts";
import type { GitKind } from "./git-kind.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { realPath } from "./real-path.ts";

const COMMIT = /^[0-9a-f]{40,64}$/;

/** The ref of one end of a kept turn; `key` is turn-changes.ts turnKey. */
export function worktreeTurnRef(key: string, edge: "start" | "end"): string {
  return `refs/hattera/turns/${createHash("sha256").update(key).digest("hex").slice(0, 24)}/${edge}`;
}

export interface KeptEnds {
  before: string;
  after: string;
}

/** Hattera's git on a work copy (GitKind.withGit) is handed through, so one
 * step reads one state of it. */
async function entryAt(git: WorkCopyGit, commit: string, path: string): Promise<{ mode: string; oid: string } | null> {
  const out = await runGit(git.gitDir, ["ls-tree", "-z", "--full-tree", commit, "--", path], git.options());
  for (const record of out.split("\0")) {
    const match = /^(\d+) blob ([0-9a-f]{40,64})\t(.*)$/s.exec(record);
    if (match && match[3] === path) return { mode: match[1]!, oid: match[2]! };
  }
  return null;
}

async function currentBlob(git: WorkCopyGit, path: string): Promise<string | null | "other"> {
  const absolute = join(git.path, path);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    return null;
  }
  if (!stat.isFile()) return "other";
  return (await runGit(git.gitDir, ["hash-object", "--", absolute], git.options())).trim();
}

/** A turn-relative path inside the worktree, through no link. */
function inside(root: string, path: string): boolean {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some((part) => part === ".." || part === ".git")) return false;
  let parent = resolve(root, path, "..");
  while (!existsSync(parent)) parent = resolve(parent, "..");
  try {
    const suffix = relative(realPath(root), realPath(parent));
    return suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix));
  } catch {
    return false;
  }
}

async function same(git: WorkCopyGit, expect: string, path: string): Promise<boolean> {
  const left = await entryAt(git, expect, path);
  const now = await currentBlob(git, path);
  return left === null ? now === null : now === left.oid;
}

export function createWorktreeTurns(gitKind: Pick<GitKind, "snapshot" | "withGit">) {
  /** The commit a file must still match, and the one it is restored from. */
  const sides = (turn: KeptEnds, direction: RestoreDirection) =>
    direction === "undo" ? { expect: turn.after, restore: turn.before } : { expect: turn.before, restore: turn.after };

  return {
    /** The turn starts: the worktree as it is now. */
    start: (workspaceId: string) => gitKind.snapshot(workspaceId, "hattera turn start"),

    /** The turn settled: commit its end, keep both ends under `key`, list
     * what changed between them. */
    async keep(workspaceId: string, before: string, key: string): Promise<KeptEnds & { files: TurnFileStat[] }> {
      if (!COMMIT.test(before)) throw new Error("not a turn start");
      const after = await gitKind.snapshot(workspaceId, `hattera turn end ${key}`);
      return gitKind.withGit(workspaceId, async (git) => {
        // A clone's commits are its own, and it goes when its review ends,
        // long before git would clear them out: no ref keeps them.
        if (!git.clone) {
          await runGit(git.gitDir, ["update-ref", worktreeTurnRef(key, "start"), before], git.options());
          await runGit(git.gitDir, ["update-ref", worktreeTurnRef(key, "end"), after], git.options());
        }
        const nameStatus = await runGit(git.gitDir, ["diff", "--name-status", "--no-renames", "-z", before, after], git.options());
        const numstat = await runGit(git.gitDir, ["diff", "--numstat", "--no-renames", "-z", before, after], git.options());
        return { before, after, files: parseTurnFiles(nameStatus, numstat) };
      });
    },

    async drop(workspaceId: string, key: string): Promise<void> {
      await gitKind.withGit(workspaceId, async (git) => {
        for (const edge of git.clone ? [] : ["start", "end"] as const) {
          try {
            await runGit(git.gitDir, ["update-ref", "-d", worktreeTurnRef(key, edge)], git.options());
          } catch {
            // Already gone: nothing to let go.
          }
        }
      });
    },

    async diff(workspaceId: string, turn: KeptEnds, path: string): Promise<{ diff: string; truncated: boolean; binary: boolean } | null> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return null;
      try {
        return await gitKind.withGit(workspaceId, async (git) => {
          const spec = `:(literal)${path}`;
          const numstat = await runGit(git.gitDir, ["diff", "--numstat", "--no-renames", turn.before, turn.after, "--", spec], git.options());
          if (numstat.startsWith("-\t-\t")) return { diff: "", truncated: false, binary: true };
          const raw = await runGitBytes(git.gitDir, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U3", turn.before, turn.after, "--", spec], git.options());
          return { diff: raw.subarray(0, TURN_DIFF_MAX_BYTES).toString("utf8"), truncated: raw.length > TURN_DIFF_MAX_BYTES, binary: false };
        });
      } catch {
        return null;
      }
    },

    async check(workspaceId: string, turn: KeptEnds, paths: readonly string[], direction: RestoreDirection = "undo"): Promise<Map<string, "same" | "changed"> | null> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return null;
      try {
        return await gitKind.withGit(workspaceId, async (git) => {
          const out = new Map<string, "same" | "changed">();
          for (const path of paths) out.set(path, inside(git.path, path) && (await same(git, sides(turn, direction).expect, path)) ? "same" : "changed");
          return out;
        });
      } catch {
        return null;
      }
    },

    async restore(workspaceId: string, turn: KeptEnds, path: string, direction: RestoreDirection = "undo"): Promise<RestoreOutcome> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return { status: "unavailable", reason: "not a kept turn" };
      try {
        return await gitKind.withGit(workspaceId, async (git): Promise<RestoreOutcome> => {
          if (!inside(git.path, path)) return { status: "unavailable", reason: "the path is outside the workspace" };
          const { expect, restore } = sides(turn, direction);
          if (!(await same(git, expect, path))) return { status: "changed" };
          const absolute = join(git.path, path);
          const was = await entryAt(git, restore, path);
          if (!was) {
            rmSync(absolute, { force: true });
            return { status: "restored" };
          }
          const bytes = await runGitBytes(git.gitDir, ["cat-file", "blob", was.oid], git.options());
          mkdirSync(dirname(absolute), { recursive: true });
          const temp = `${absolute}.${process.pid}.${direction}.tmp`;
          writeFileSync(temp, bytes, { mode: was.mode === "100755" ? 0o755 : 0o644 });
          renameSync(temp, absolute);
          return { status: "restored" };
        });
      } catch (error) {
        return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export type WorktreeTurns = ReturnType<typeof createWorktreeTurns>;
