// The per-place workspace root (P2-19, Q47, Q52): where Hattera's worktrees
// live on this machine. Workspaces store only paths relative to it.
import { isAbsolute, join, win32 } from "node:path";

/** Under the Hattera data folder; on Windows under
 * `%LOCALAPPDATA%\Hattera\wt`, which is short and outside roaming profiles
 * (long paths in worktrees). */
export function defaultWorkspaceRoot(dataDir: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32" && env.LOCALAPPDATA) return win32.join(env.LOCALAPPDATA, "Hattera", "wt");
  return join(dataDir, "wt");
}

/** The root to use: the owner's choice when given (absolute only), else the
 * default. */
export function workspaceRoot(dataDir: string, configured?: string | null, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (configured === undefined || configured === null || configured === "") return defaultWorkspaceRoot(dataDir, platform, env);
  if (!isAbsolute(configured) && !win32.isAbsolute(configured)) throw new Error(`The workspace root must be an absolute folder; ${JSON.stringify(configured)} is not.`);
  return configured;
}
