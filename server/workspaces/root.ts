// The per-place workspace root (P2-19, Q47, Q52): where Hattera's worktrees
// live on this machine. Workspaces store paths relative to a root, and since
// 0089 the root they were made under.
//
// A3: the default root is outside Hattera's data folder. The data folder
// holds Hattera's settings and keys, and the lead review protects every path
// that resolves into it (server/lead-review/hard-stops.ts); a run's worktree
// there made every edit of the run look like an edit of those settings.
// Workspaces made before keep their folder (legacyWorkspaceRoot).
import { homedir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";

/** The names the product's own data folder has in the home folder
 * (shared/product-compat.mjs defaultDataDirectory). */
const PRODUCT_DATA_FOLDERS = new Set([".hattera", ".openmausbot"]);

/** The path rules of the platform asked about, whatever system asks. */
const pathsFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

/** Where new worktrees go by default, never inside the data folder:
 * - the product's own data folder (`~/.hattera`): `~/Hattera/worktrees`, the
 *   owner's choice, a plain folder that no hard stop reads as protected; on
 *   Windows `%LOCALAPPDATA%\Hattera\wt`, short and outside roaming profiles
 *   (long paths in worktrees), as before;
 * - an isolated data folder (OMB_DATA_DIR: tests and rigs): a folder beside
 *   it, `hattera-worktrees-<its name without dots>`, so a rig never shares
 *   the owner's root, and the name never reads as `.hattera` (a rig whose
 *   data folder is called `.hattera` would otherwise get
 *   `.hattera-worktrees`, which the hard stop's text rule protects). */
export function defaultWorkspaceRoot(dataDir: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const p = pathsFor(platform);
  const data = p.resolve(dataDir);
  // `relative` compares as the platform does: on Windows without the case.
  if (PRODUCT_DATA_FOLDERS.has(p.basename(data)) && p.relative(home, p.dirname(data)) === "") {
    return platform === "win32" && env.LOCALAPPDATA ? p.join(env.LOCALAPPDATA, "Hattera", "wt") : p.join(home, "Hattera", "worktrees");
  }
  return p.join(p.dirname(data), `hattera-worktrees-${p.basename(data).replace(/\./g, "")}`);
}

/** The default root before 0089: under the data folder, or on Windows the one
 * folder every data folder shared. A workspace stored without its own root was
 * made under it (or under the configured root). */
export function legacyDefaultWorkspaceRoot(dataDir: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32" && env.LOCALAPPDATA) return win32.join(env.LOCALAPPDATA, "Hattera", "wt");
  return pathsFor(platform).join(dataDir, "wt");
}

function checkedConfigured(configured: string): string {
  if (!isAbsolute(configured) && !win32.isAbsolute(configured)) throw new Error(`The workspace root must be an absolute folder; ${JSON.stringify(configured)} is not.`);
  return configured;
}

const isSet = (configured?: string | null): configured is string => configured !== undefined && configured !== null && configured !== "";

/** The root for new workspaces: the owner's choice when given (absolute
 * only), else the default. */
export function workspaceRoot(dataDir: string, configured?: string | null, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return isSet(configured) ? checkedConfigured(configured) : defaultWorkspaceRoot(dataDir, platform, env, home);
}

/** The root a workspace stored without one (made before 0089) lives under:
 * the configured root, else the default of that time. */
export function legacyWorkspaceRoot(dataDir: string, configured?: string | null, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  return isSet(configured) ? checkedConfigured(configured) : legacyDefaultWorkspaceRoot(dataDir, platform, env);
}

/** A workspace's folder on this machine: its pathRel under the root it was
 * made under, or under `legacyRoot` when it predates stored roots. */
export function workspaceFolder(workspace: { root: string | null; pathRel: string }, legacyRoot: string): string {
  return join(workspace.root ?? legacyRoot, workspace.pathRel);
}
