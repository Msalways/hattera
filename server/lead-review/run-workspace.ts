// A delegated run's own workspace, as the lead review's hard stop sees it
// (A3). Hattera puts run worktrees under its data folder (`<dataDir>/wt`,
// server/workspaces/root.ts), which the above-level rule protects as
// Hattera's own settings. The run's work inside its own worktree is not
// that: this says which paths are the run's workspace, on disk.
//
// Strict on purpose. A path is inside only when, with every symlink on its
// existing part resolved, it is the workspace folder or below it. Any `..`
// segment is refused outright rather than resolved: `<ws>/link/..` names
// the link target's parent on disk while a lexical resolve calls it `<ws>`,
// so no text form with `..` can be trusted to stay inside. A relative path
// is refused too: without a base it lands nowhere known.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface RunWorkspace {
  /** The workspace folder as text may name it: as stored, and as it
   * resolves on disk when that differs. Longest first. */
  readonly folders: readonly string[];
  /** The absolute path, symlinks resolved, is the workspace or inside it. */
  contains(path: string): boolean;
}

/** A path segment `..`, in either separator. */
export const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/** The path with its existing part resolved on disk (symlinks followed) and
 * the part that does not exist yet (a file Write is about to make) kept as
 * named. Null when nothing of it resolves. Only for paths with no `..`. */
function onDisk(path: string, realpath: (path: string) => string): string | null {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpath(current), ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      rest.push(basename(current));
      current = parent;
    }
  }
}

const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** The run's workspace at `folder` (as stored), or null when it does not
 * exist on disk: then nothing is inside it. */
export function runWorkspaceAt(folder: string, realpath: (path: string) => string = realpathSync.native): RunWorkspace | null {
  if (!isAbsolute(folder) || PARENT_SEGMENT.test(folder)) return null;
  let root: string;
  try {
    root = realpath(folder);
  } catch {
    return null;
  }
  const stored = resolve(folder);
  const folders = [...new Set([stored, root])].sort((a, b) => b.length - a.length);
  return {
    folders,
    contains(path) {
      if (!isAbsolute(path) || PARENT_SEGMENT.test(path)) return false;
      const real = onDisk(path, realpath);
      return real !== null && within(root, real);
    },
  };
}
