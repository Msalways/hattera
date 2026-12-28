// One way to write a path before it is compared (P2-21). Two sources name
// the same folder differently: Hattera from what it was given, git and the
// system from the disk. On Windows a folder also has a short name
// (`C:\Users\RUNNER~1`), which may be the one in TEMP or in a home path,
// while git answers with the long one; `realpathSync` keeps the short name
// and only its native form writes it out. So every comparison of a path
// Hattera built with one git or the system reported goes through here, on
// both sides. Off Windows each of these is what it was before they were one.
import { realpathSync } from "node:fs";
import * as here from "node:path";

/** What reads the disk, so a test can stand in for another system. */
export interface PathSystem {
  platform: NodeJS.Platform;
  /** Follows links; keeps a Windows short name as it is. */
  real(path: string): string;
  /** The system's own spelling: long names, the case on disk. */
  native(path: string): string;
  /** How its paths are written, where that is not this machine's way. Apart
   * from `platform`: a stand-in for Windows may read this machine's disk. */
  paths?: typeof here.posix;
}
const HERE: PathSystem = { platform: process.platform, real: (path) => realpathSync(path), native: (path) => realpathSync.native(path) };

/** The path on disk, links followed. Throws when nothing is there. */
export const realPath = (path: string, system: PathSystem = HERE): string => (system.platform === "win32" ? system.native(path) : system.real(path));

/** The path on disk, or the path as text when nothing is there. On Windows
 * the part that is there is still written out: a folder not made yet, in one
 * given by its short name, is in the same folder as under the long one. */
export function canonicalPath(path: string, system: PathSystem = HERE): string {
  try {
    return realPath(path, system);
  } catch {
    const { basename, dirname, join, resolve } = system.paths ?? here;
    const text = resolve(path);
    if (system.platform !== "win32") return text;
    const parent = dirname(text);
    return parent === text ? text : join(canonicalPath(parent, system), basename(text));
  }
}

/** The path as text, for a comparison that does not follow links; on
 * Windows the path on disk, since its text may be the short name. */
export const comparablePath = (path: string, system: PathSystem = HERE): string => (system.platform === "win32" ? canonicalPath(path, system) : (system.paths ?? here).resolve(path));

/** The path on disk as the disk spells it, on every system: links followed,
 * and the case of each name as it is there. Throws when nothing is there. */
export const pathOnDisk = (path: string, system: PathSystem = HERE): string => system.native(path);

/** Whether `path` is this folder or in it, links followed on both sides. */
export function folderHolds(folder: string, path: string): boolean {
  const inside = here.relative(canonicalPath(folder), canonicalPath(path));
  return inside === "" || (inside !== ".." && !inside.startsWith(`..${here.sep}`) && !here.isAbsolute(inside));
}
