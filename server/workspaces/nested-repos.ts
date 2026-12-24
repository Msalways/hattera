// Repositories inside a folder Hattera reads with git: a submodule, or one a
// worker made. Git asks a nested repository it knows whether it changed by a
// `git status` inside it, under that one's own settings, which may name
// programs; whoever works in the folder can write them. So Hattera never has
// git go in: it reads the nested HEAD as data. Shared by work copies
// (git-kind.ts) and by checkpoints of plain folders (../checkpoints.ts).
import { constants, lstatSync, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { WorkspaceError } from "./workspaces.ts";

export const SUBMODULE_MODE = "160000";
export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Far above any HEAD, pointer, ref or merge message. */
const SMALL_FILE_BYTES = 1024 * 1024;
const PACKED_REFS_BYTES = 256 * 1024 * 1024;

/** A file's text, or null when nothing is there. Anything but a plain file
 * is refused: a link leads elsewhere, and a pipe would never end. */
export async function readPlain(path: string, maxBytes = SMALL_FILE_BYTES): Promise<string | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new WorkspaceError(409, `${path} could not be read as a plain file: ${(error as Error).message}`);
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new WorkspaceError(409, `${path} is not a plain file of a size git writes`);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export const isFolder = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

export async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** The first part of the way to `file` that is there and is no folder (a
 * link counts as none), or null. */
export async function inTheWay(root: string, file: string): Promise<string | null> {
  const parts = file.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const at = parts.slice(0, depth).join("/");
    const stat = await lstatOrNull(join(root, at));
    if (!stat) return null;
    if (!stat.isDirectory()) return at;
  }
  return null;
}

/** The folder a `gitdir: <path>` pointer names, or null. */
export function pointed(text: string | null, from: string): string | null {
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text ?? "");
  return match ? (isAbsolute(match[1]!) ? match[1]! : resolve(from, match[1]!)) : null;
}

/** The git folder of a repository inside a work copy, a submodule: a place
 * to read data from, never to run git with. Null when there is none. */
export async function innerGitDir(folder: string): Promise<string | null> {
  const dotGit = join(folder, ".git");
  return isFolder(dotGit) ? dotGit : pointed(await readPlain(dotGit), folder);
}

/** Where a git folder keeps its objects and shared refs, as it says itself. */
export async function commonDir(gitDir: string): Promise<string> {
  const named = (await readPlain(join(gitDir, "commondir")))?.trim();
  return named ? resolve(gitDir, named) : gitDir;
}

/** A ref name that stays inside the git folder. */
export const plainRef = (ref: string): boolean =>
  // eslint-disable-next-line no-control-regex
  /^refs\/[^\u0000-\u0020\u007f~^:?*[\\]+$/.test(ref) && !ref.split("/").some((part) => part === "" || part === "." || part === ".." || part.endsWith(".lock"));

export interface HeadData {
  /** The ref HEAD names; null when it is detached. */
  ref: string | null;
  /** The commit; null when HEAD names a ref with none. */
  sha: string | null;
}

/** What HEAD says in a repository a worker can write, read as data. */
export async function headData(gitDir: string): Promise<HeadData> {
  const common = await commonDir(gitDir);
  let text = (await readPlain(join(gitDir, "HEAD")))?.trim() ?? "";
  let first: string | null = null;
  for (let hop = 0; hop < 5; hop += 1) {
    if (SHA.test(text)) return { ref: first, sha: text };
    const ref = /^ref: (.+)$/.exec(text)?.[1];
    if (!ref || !plainRef(ref)) throw new WorkspaceError(409, `the HEAD of ${gitDir} is not one git writes`);
    first ??= ref;
    const loose = await readPlain(join(gitDir, ref)) ?? await readPlain(join(common, ref));
    if (loose === null) {
      const packed = (await readPlain(join(common, "packed-refs"), PACKED_REFS_BYTES)) ?? "";
      const line = packed.split("\n").map((entry) => entry.trimEnd().split(" ")).find(([sha, name]) => name === ref && SHA.test(sha!));
      return { ref: first, sha: line?.[0] ?? null };
    }
    text = loose.trim();
  }
  throw new WorkspaceError(409, `the HEAD of ${gitDir} names a ref that leads in circles`);
}

/** `git add -A` of the folder at `root`, into the index `run` works on.
 * `links` are the nested repositories that index knows: `add` would run a
 * `git status` inside each, so they are left out and staged by their HEAD.
 * One it does not know yet it only asks for its HEAD, and starts nothing. */
export async function addAll(root: string, links: readonly { path: string; oid: string }[], run: (args: string[], input?: string) => Promise<unknown>, flags: readonly string[] = []): Promise<void> {
  if (links.length === 0) {
    await run(["add", "-A", ...flags, "."]);
    return;
  }
  const fromInput = ["--pathspec-from-file=-", "--pathspec-file-nul"];
  await run(["add", "-A", ...flags, ...fromInput], [".", ...links.map((link) => `:(exclude,literal)${link.path}`)].join("\0"));
  const staged: string[] = [];
  const replaced: string[] = [];
  for (const link of links) {
    const at = join(root, link.path);
    const stat = (await inTheWay(root, link.path)) === null ? await lstatOrNull(at) : null;
    if (stat?.isDirectory()) {
      // Without a commit to read, it stays the one it was, as in git.
      const head = await innerGitDir(at).then((dir) => (dir === null ? null : headData(dir))).catch(() => null);
      staged.push(`${SUBMODULE_MODE} ${head?.sha ?? link.oid}\t${link.path}\0`);
    } else {
      staged.push(`0 ${"0".repeat(link.oid.length)}\t${link.path}\0`);
      if (stat) replaced.push(`:(literal)${link.path}`);
    }
  }
  await run(["update-index", "-z", "--index-info"], staged.join(""));
  if (replaced.length) await run(["add", "-A", ...flags, ...fromInput], replaced.join("\0"));
}
