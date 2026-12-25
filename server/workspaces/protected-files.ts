// The protected files of one work copy (tool-config-files.ts), found on disk
// before a confined command and looked at again after it.
//
// The sandbox refuses every write to a protected name, and for a check to
// installed packages. Ways around a name remain, and are closed here:
// - a link. The system judges a write by where the file really is. So the one
//   link a protected name may be is one straight to another protected name of
//   the same work copy (CLAUDE.md to AGENTS.md): written as the disk spells
//   that file's own path, with no other link on the way, since a command
//   could change that one. Every other is refused, one that leads out of the
//   work copy too: what an engine loads would be in no diff, and could change
//   later without one.
// - a folder around it. What is made in the temp folder may be moved into the
//   work copy in one piece, with such a file in it. So what is there
//   afterwards is compared with what was there before, by the system's own
//   marks of each file (its number and the time of its last change of any
//   kind, which no program can set).
import { execFile } from "node:child_process";
import { lstat, readdir, readlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { childEnv, DIRECT } from "../child-env.ts";
import { within } from "./confine.ts";
import { pathOnDisk } from "./real-path.ts";
import { COMMAND_FILES, PACKAGES_FOLDER, PACKAGES_NAMES, TOOL_CONFIG_NAMES } from "./tool-config-files.ts";

const run = promisify(execFile);
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const SCAN_OUTPUT_BYTES = 64 * 1024 * 1024;
const lower = (names: readonly string[]) => new Set(names.map((name) => name.toLowerCase()));
const NAMES = lower(TOOL_CONFIG_NAMES);
const PACKAGES = lower(PACKAGES_NAMES);
const COMMANDS = lower(COMMAND_FILES.map(({ name }) => name));

export interface ProtectedFiles {
  /** Every protected name there, the work copy's folder and all below it. */
  paths: string[];
  /** Each file and folder at or in them, but git's, and its mark. */
  marks: ReadonlyMap<string, string>;
  /** Links among them that may lead to what a command can change, or to
   * what is no part of the work copy. */
  links: string[];
  /** Folders of installed packages, by their names. */
  packages: string[];
  /** Files that say what a common command runs, and their marks. */
  commands: ReadonlyMap<string, string>;
}

/** Whether the path, in the work copy, is a protected name or in one. */
function isProtected(folder: string, path: string, extra: readonly string[]): boolean {
  if (extra.some((place) => within(path, place))) return true;
  for (const part of relative(folder, path).split("/")) {
    if (part.toLowerCase() === PACKAGES_FOLDER) return false;
    if (NAMES.has(part.toLowerCase())) return true;
  }
  return false;
}

/** Whether a link leads straight to another protected file of the work copy. */
async function leadsToOne(folder: string, link: string, extra: readonly string[]): Promise<boolean> {
  const written = resolve(dirname(link), await readlink(link));
  let real: string;
  try {
    real = pathOnDisk(written);
  } catch {
    // Nothing is there, or the links go round in a circle.
    return false;
  }
  return real === written && real !== folder && within(real, folder) && isProtected(folder, real, extra);
}

const anyOf = (names: readonly string[]) => ["(", ...names.flatMap((name) => ["-o", "-iname", name.replace(/[*?[\\]/g, "\\$&")]).slice(1), ")"];

/** Finds them. `folder` is the work copy as the disk spells it; `extra`:
 * whole paths protected as well (a hooks folder). */
export async function protectedFiles(folder: string, extra: readonly string[] = []): Promise<ProtectedFiles> {
  const others = PACKAGES_NAMES.filter((name) => name !== PACKAGES_FOLDER);
  const { stdout } = await run("/usr/bin/find", [folder, "-mindepth", "1", ...anyOf([...TOOL_CONFIG_NAMES, PACKAGES_FOLDER]), "-print0", "-prune", "-o", ...anyOf([...others, ...COMMAND_FILES.map(({ name }) => name)]), "-print0"],
    { timeout: SCAN_TIMEOUT_MS, maxBuffer: SCAN_OUTPUT_BYTES, encoding: "utf8", env: childEnv({ pass: DIRECT }) });
  const found = stdout.split("\0").filter(Boolean);
  const called = (path: string) => basename(path).toLowerCase();
  const paths = found.filter((path) => NAMES.has(called(path)));
  const marks = new Map<string, string>();
  const links: string[] = [];
  const mark = (at: { dev: number; ino: number; mode: number; size: number; ctimeMs: number }) => `${at.dev}:${at.ino}:${at.mode}:${at.size}:${at.ctimeMs}`;
  const look = async (path: string, inside: boolean): Promise<void> => {
    const at = await lstat(path).catch(() => null);
    if (at === null) return;
    marks.set(path, mark(at));
    if (at.isSymbolicLink()) {
      if (!(await leadsToOne(folder, path, extra))) links.push(path);
    } else if (at.isDirectory() && inside) {
      for (const name of await readdir(path)) await look(join(path, name), true);
    }
  };
  // Git's own files change with every look git takes. At the top of the work
  // copy its folder cannot be moved, so the sandbox's rule is enough.
  for (const path of [...paths, ...extra.filter((place) => within(place, folder))]) await look(path, !(called(path) === ".git" && dirname(path) === folder));
  const commands = new Map<string, string>();
  for (const path of found.filter((name) => COMMANDS.has(called(name)))) {
    const at = await lstat(path).catch(() => null);
    if (at !== null) commands.set(path, mark(at));
  }
  return { paths, marks, links, packages: found.filter((path) => PACKAGES.has(called(path))), commands };
}

/** What is new or not as it was; what is only gone is not in it. */
export interface Changes {
  /** The protected files, the outermost of each. */
  files: string[];
  /** Folders of node's packages that were not there. */
  packages: string[];
  /** Files that say what a common command runs. */
  commands: string[];
}

export function changesSince(before: ProtectedFiles, after: ProtectedFiles): Changes {
  const other = (was: ReadonlyMap<string, string>, is: ReadonlyMap<string, string>) => [...is].filter(([path, mark]) => was.get(path) !== mark).map(([path]) => path);
  const files = new Set(other(before.marks, after.marks).map((path) => after.paths.find((top) => within(path, top)) ?? path));
  return {
    files: [...files].sort(),
    packages: after.packages.filter((path) => basename(path).toLowerCase() === PACKAGES_FOLDER && !before.packages.includes(path)).sort(),
    commands: other(before.commands, after.commands).sort(),
  };
}
