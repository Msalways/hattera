// The protected files of one work copy (tool-config-files.ts), found on disk
// before a confined command and looked at again after it.
//
// The sandbox refuses every write to a protected name. Two ways around a
// name remain, and are closed here:
// - a link. The system judges a write by where the file really is, so a
//   protected name that leads to an ordinary file of the work copy is no
//   protection. Such a work copy is refused. One that leads to another
//   protected name (CLAUDE.md to AGENTS.md), or out of the work copy, where
//   nothing can be written, is as good as the file itself.
// - a folder around it. What is made in the temp folder, or in an installed
//   package, may be moved into the work copy in one piece, and a folder may
//   be moved out, changed and moved back. So what is there afterwards is
//   compared with what was there before, by the system's own marks of each
//   file (its number and the time of its last change of any kind, which no
//   program can set).
import { execFile } from "node:child_process";
import { lstat, readdir, readlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { within } from "./confine.ts";
import { PACKAGES_FOLDER, TOOL_CONFIG_NAMES } from "./tool-config-files.ts";

const run = promisify(execFile);
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const SCAN_OUTPUT_BYTES = 64 * 1024 * 1024;
const NAMES = new Set(TOOL_CONFIG_NAMES.map((name) => name.toLowerCase()));

export interface ProtectedFiles {
  /** Every protected name there, the work copy's folder and all below it. */
  paths: string[];
  /** Each file and folder at or in them, but git's, and its mark. */
  marks: ReadonlyMap<string, string>;
  /** Those that lead to where a command could write. */
  open: string[];
}

/** Whether the path, in the work copy, is a protected name or in one. */
function isProtected(folder: string, path: string, extra: readonly string[]): boolean {
  if (extra.some((place) => within(path, place))) return true;
  for (const part of relative(folder, path).split("/")) {
    if (part === PACKAGES_FOLDER) return false;
    if (NAMES.has(part.toLowerCase())) return true;
  }
  return false;
}

/** Finds them. `extra`: whole paths protected as well (a hooks folder). */
export async function protectedFiles(folder: string, extra: readonly string[] = []): Promise<ProtectedFiles> {
  const names = TOOL_CONFIG_NAMES.flatMap((name) => ["-o", "-iname", name.replace(/[*?[\\]/g, "\\$&")]).slice(1);
  const { stdout } = await run("/usr/bin/find", [folder, "-mindepth", "1", "(", ...names, ")", "-print0", "-prune", "-o", "-name", PACKAGES_FOLDER, "-prune"],
    { timeout: SCAN_TIMEOUT_MS, maxBuffer: SCAN_OUTPUT_BYTES, encoding: "utf8" });
  const paths = stdout.split("\0").filter(Boolean);
  const marks = new Map<string, string>();
  const open: string[] = [];
  const look = async (path: string, inside: boolean): Promise<void> => {
    const at = await lstat(path).catch(() => null);
    if (at === null) return;
    marks.set(path, `${at.dev}:${at.ino}:${at.mode}:${at.size}:${at.ctimeMs}`);
    if (at.isSymbolicLink()) {
      const target = resolve(dirname(path), await readlink(path));
      if (within(target, folder) && !isProtected(folder, target, extra)) open.push(path);
    } else if (at.isDirectory() && inside) {
      for (const name of await readdir(path)) await look(join(path, name), true);
    }
  };
  // Git's own files change with every look git takes. At the top of the work
  // copy its folder cannot be moved, so the sandbox's rule is enough.
  const isGit = (path: string) => path.slice(path.lastIndexOf("/") + 1).toLowerCase() === ".git";
  for (const path of [...paths, ...extra.filter((place) => within(place, folder))]) await look(path, !(isGit(path) && dirname(path) === folder));
  return { paths, marks, open };
}

/** The protected files that are new or not as they were, the outermost of
 * each; those only gone are not among them. */
export function changedSince(before: ProtectedFiles, after: ProtectedFiles): string[] {
  const changed = [...after.marks].filter(([path, mark]) => before.marks.get(path) !== mark).map(([path]) => path);
  const tops = new Set(changed.map((path) => after.paths.find((top) => within(path, top)) ?? path));
  return [...tops].sort();
}
