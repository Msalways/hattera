// Relative folder names inside a component or under a place's workspace
// root (P2-17, P2-18). Plain path text only: no file system, no git, so the
// workspace core may use it.
import { isAbsolute, normalize } from "node:path";

/** The cleaned relative folder (`""` for the root itself), or null when the
 * path is absolute, starts with a drive letter, or steps out with `..`. */
export function relativeFolder(path: string): string | null {
  const cleaned = normalize(path === "" ? "." : path);
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith("\\") || cleaned.split(/[\\/]/).includes("..")) return null;
  return cleaned === "." ? "" : cleaned.replaceAll("\\", "/").replace(/\/+$/, "");
}
