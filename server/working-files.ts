// C14: the files a conversation's "@" list offers, from its working folder.
//
// Containment is checked on what is returned, not only on what is asked:
// every offered file's real path (links resolved) must sit inside the
// folder's real path, so a link that points outside is never offered, and a
// query that names a parent folder or an absolute path is refused before
// anything is read. In a git folder, git decides what is ignored
// (.gitignore, .git/info/exclude, the global excludes); elsewhere a bounded
// walk skips version-control folders and node_modules.
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { childEnv, DIRECT } from "./child-env.ts";
import { rankPaths } from "../shared/fuzzy-path.ts";
import { WORKING_FILES_LIMIT, WORKING_FILES_QUERY_MAX, type WorkingFileEntry } from "../shared/api/working-files.ts";

/** Paths read from the folder at most, before ranking: a huge tree still
 * answers in time, and still offers what it reached. */
export const WORKING_FILES_SCAN_MAX = 50_000;
const GIT_TIMEOUT_MS = 5_000;
const WALK_SKIP = new Set([".git", ".hg", ".svn", "node_modules"]);

/** The folder a conversation's next turn works in, as the dispatch pins it:
 * a pin wins (null = the engine's own default, so no folder to list), then
 * the configured project folder, then the conversation's private folder
 * (1:1 chats on engines that keep one). */
export function conversationWorkingFolder(input: {
  pinned: string | null | undefined;
  configured: string | undefined;
  privateFolder?: string;
}): string | null {
  if (input.pinned !== undefined) return input.pinned;
  return input.configured ?? input.privateFolder ?? null;
}

/** Why a query is refused, or null when it may be matched. A query is part
 * of a path inside the folder: never an absolute path, a parent folder
 * (".."), or a control character. */
export function workingFilesQueryRefusal(query: string): string | null {
  if (query.length > WORKING_FILES_QUERY_MAX) return "the query is too long";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(query)) return "the query holds a control character";
  if (isAbsolute(query) || /^[a-z]:/i.test(query) || query.startsWith("\\") || query.startsWith("~")) {
    return "only files inside the working folder are listed";
  }
  if (query.split(/[/\\]/).includes("..")) return "only files inside the working folder are listed";
  return null;
}

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** A relative path a listing may hold: no empty, "." or ".." segment. */
function plainRelative(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** git's view of the folder: tracked files plus untracked ones it does not
 * ignore, relative to `root`. null when `root` is not in a git work tree or
 * git is missing; the caller walks instead. Only for a folder that is no
 * work copy of Hattera's (`WorkCopyListing`): its git settings are then the
 * owner's, or a bot's where the bot made a repository in its own folder.
 * `ls-files` reads no file's content, so the file monitor is the one program
 * a setting could start here; it is off, and no GIT_* variable
 * is passed on. */
function gitListing(root: string, signal?: AbortSignal): Promise<string[] | null> {
  const env = childEnv({ pass: [...DIRECT, "XDG_CONFIG_HOME"], set: { GIT_OPTIONAL_LOCKS: "0" } });
  return new Promise((done) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, env, signal, windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return done(null);
        const seen = new Set<string>();
        for (const path of stdout.split("\0")) {
          if (!path) continue;
          seen.add(path);
          if (seen.size >= WORKING_FILES_SCAN_MAX) break;
        }
        done([...seen]);
      },
    );
  });
}

/** Breadth first, so a capped walk still offers the folder's top levels.
 * Linked folders are not entered; a linked file is listed and checked like
 * any other before it is offered. */
async function walkListing(root: string, signal?: AbortSignal): Promise<string[]> {
  const found: string[] = [];
  const queue: string[] = [""];
  while (queue.length && found.length < WORKING_FILES_SCAN_MAX) {
    signal?.throwIfAborted();
    const dir = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
      continue; // unreadable folder: the rest of the tree still lists
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!WALK_SKIP.has(entry.name)) queue.push(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        found.push(path);
        if (found.length >= WORKING_FILES_SCAN_MAX) break;
      }
    }
  }
  return found;
}

/** The size of `path` when it is a regular file whose real location is
 * inside `root`; null otherwise (gone, a folder, or a link out). */
async function containedFileSize(root: string, path: string): Promise<number | null> {
  const full = join(root, path);
  try {
    const own = await lstat(full);
    if (!own.isFile() && !own.isSymbolicLink()) return null;
    // realpath resolves links anywhere along the path, not only the last one.
    const real = await realpath(full);
    if (!inside(root, real)) return null;
    const target = await stat(real);
    return target.isFile() ? target.size : null;
  } catch {
    return null;
  }
}

export type WorkingFilesListing =
  | { ok: true; files: WorkingFileEntry[]; truncated: boolean }
  | { ok: false; reason: "folder_missing" };

/** Git's view of a folder that is a work copy of Hattera's, read with
 * Hattera's own git folder (workspaces/own-git.ts); null when the work copy
 * could not be read that way, and the caller walks instead. */
export type WorkCopyListing = () => Promise<string[] | null>;

/** Every path the folder lists, relative to `root` (its real path): git's view
 * of it, else a walk. What is offered or read is still checked one by one. */
export async function listedIn(root: string, options: { signal?: AbortSignal; workCopy?: WorkCopyListing | null } = {}): Promise<string[]> {
  const fromGit = options.workCopy ? await options.workCopy() : await gitListing(root, options.signal);
  // A cancelled git run is not "no git here": stop rather than walk.
  options.signal?.throwIfAborted();
  const listed = fromGit?.slice(0, WORKING_FILES_SCAN_MAX) ?? (await walkListing(root, options.signal));
  return listed.filter(plainRelative);
}

/** The files in `folder` that match `query`, best first, at most `limit`.
 * The query must already have passed workingFilesQueryRefusal. */
export async function listWorkingFiles(folder: string, query: string, options: { limit?: number; signal?: AbortSignal; workCopy?: WorkCopyListing | null } = {}): Promise<WorkingFilesListing> {
  const limit = Math.max(1, Math.min(WORKING_FILES_LIMIT, Math.floor(options.limit ?? WORKING_FILES_LIMIT)));
  const shown = resolve(folder);
  let root: string;
  try {
    root = await realpath(shown);
    if (!(await stat(root)).isDirectory()) return { ok: false, reason: "folder_missing" };
  } catch {
    return { ok: false, reason: "folder_missing" };
  }
  const ranked = rankPaths(await listedIn(root, options), query);
  const files: WorkingFileEntry[] = [];
  let index = 0;
  for (; index < ranked.length && files.length < limit; index++) {
    const path = ranked[index]!;
    const size = await containedFileSize(root, path);
    if (size === null) continue;
    // The folder as the conversation names it, so the path reads the way
    // the bot's own file locations do.
    files.push({ path, absolutePath: join(shown, ...path.split("/")), size });
  }
  return { ok: true, files, truncated: index < ranked.length };
}
