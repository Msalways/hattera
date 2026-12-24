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

export function createWorktreeTurns(gitKind: Pick<GitKind, "snapshot" | "gitDirsOf">) {
  const git = (workspaceId: string) => {
    const { path, admin } = gitKind.gitDirsOf(workspaceId);
    return { path, admin, options: { cwd: path, workTree: path } };
  };

  async function entryAt(workspaceId: string, commit: string, path: string): Promise<{ mode: string; oid: string } | null> {
    const { admin, options } = git(workspaceId);
    const out = await runGit(admin, ["ls-tree", "-z", "--full-tree", commit, "--", path], options);
    for (const record of out.split("\0")) {
      const match = /^(\d+) blob ([0-9a-f]{40,64})\t(.*)$/s.exec(record);
      if (match && match[3] === path) return { mode: match[1]!, oid: match[2]! };
    }
    return null;
  }

  async function currentBlob(workspaceId: string, path: string): Promise<string | null | "other"> {
    const { path: root, admin, options } = git(workspaceId);
    const absolute = join(root, path);
    let stat;
    try {
      stat = lstatSync(absolute);
    } catch {
      return null;
    }
    if (!stat.isFile()) return "other";
    return (await runGit(admin, ["hash-object", "--", absolute], options)).trim();
  }

  /** A turn-relative path inside the worktree, through no link. */
  function inside(workspaceId: string, path: string): boolean {
    const { path: root } = git(workspaceId);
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

  /** The commit a file must still match, and the one it is restored from. */
  const sides = (turn: KeptEnds, direction: RestoreDirection) =>
    direction === "undo" ? { expect: turn.after, restore: turn.before } : { expect: turn.before, restore: turn.after };

  async function same(workspaceId: string, expect: string, path: string): Promise<boolean> {
    const left = await entryAt(workspaceId, expect, path);
    const now = await currentBlob(workspaceId, path);
    return left === null ? now === null : now === left.oid;
  }

  return {
    /** The turn starts: the worktree as it is now. */
    start: (workspaceId: string) => gitKind.snapshot(workspaceId, "hattera turn start"),

    /** The turn settled: commit its end, keep both ends under `key`, list
     * what changed between them. */
    async keep(workspaceId: string, before: string, key: string): Promise<KeptEnds & { files: TurnFileStat[] }> {
      if (!COMMIT.test(before)) throw new Error("not a turn start");
      const after = await gitKind.snapshot(workspaceId, `hattera turn end ${key}`);
      const { admin, options } = git(workspaceId);
      await runGit(admin, ["update-ref", worktreeTurnRef(key, "start"), before], options);
      await runGit(admin, ["update-ref", worktreeTurnRef(key, "end"), after], options);
      const nameStatus = await runGit(admin, ["diff", "--name-status", "--no-renames", "-z", before, after], options);
      const numstat = await runGit(admin, ["diff", "--numstat", "--no-renames", "-z", before, after], options);
      return { before, after, files: parseTurnFiles(nameStatus, numstat) };
    },

    async drop(workspaceId: string, key: string): Promise<void> {
      const { admin, options } = git(workspaceId);
      for (const edge of ["start", "end"] as const) {
        try {
          await runGit(admin, ["update-ref", "-d", worktreeTurnRef(key, edge)], options);
        } catch {
          // Already gone, or the workspace is: nothing to let go.
        }
      }
    },

    async diff(workspaceId: string, turn: KeptEnds, path: string): Promise<{ diff: string; truncated: boolean; binary: boolean } | null> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return null;
      try {
        const { admin, options } = git(workspaceId);
        const spec = `:(literal)${path}`;
        const numstat = await runGit(admin, ["diff", "--numstat", "--no-renames", turn.before, turn.after, "--", spec], options);
        if (numstat.startsWith("-\t-\t")) return { diff: "", truncated: false, binary: true };
        const raw = await runGitBytes(admin, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U3", turn.before, turn.after, "--", spec], options);
        return { diff: raw.subarray(0, TURN_DIFF_MAX_BYTES).toString("utf8"), truncated: raw.length > TURN_DIFF_MAX_BYTES, binary: false };
      } catch {
        return null;
      }
    },

    async check(workspaceId: string, turn: KeptEnds, paths: readonly string[], direction: RestoreDirection = "undo"): Promise<Map<string, "same" | "changed"> | null> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return null;
      try {
        const out = new Map<string, "same" | "changed">();
        for (const path of paths) out.set(path, inside(workspaceId, path) && (await same(workspaceId, sides(turn, direction).expect, path)) ? "same" : "changed");
        return out;
      } catch {
        return null;
      }
    },

    async restore(workspaceId: string, turn: KeptEnds, path: string, direction: RestoreDirection = "undo"): Promise<RestoreOutcome> {
      if (!COMMIT.test(turn.before) || !COMMIT.test(turn.after)) return { status: "unavailable", reason: "not a kept turn" };
      try {
        if (!inside(workspaceId, path)) return { status: "unavailable", reason: "the path is outside the workspace" };
        const { expect, restore } = sides(turn, direction);
        if (!(await same(workspaceId, expect, path))) return { status: "changed" };
        const { path: root, admin, options } = git(workspaceId);
        const absolute = join(root, path);
        const was = await entryAt(workspaceId, restore, path);
        if (!was) {
          rmSync(absolute, { force: true });
          return { status: "restored" };
        }
        const bytes = await runGitBytes(admin, ["cat-file", "blob", was.oid], options);
        mkdirSync(dirname(absolute), { recursive: true });
        const temp = `${absolute}.${process.pid}.${direction}.tmp`;
        writeFileSync(temp, bytes, { mode: was.mode === "100755" ? 0o755 : 0o644 });
        renameSync(temp, absolute);
        return { status: "restored" };
      } catch (error) {
        return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export type WorktreeTurns = ReturnType<typeof createWorktreeTurns>;
