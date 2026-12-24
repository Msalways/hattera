// Hattera's git on a work copy: the one way its own calls run there (H1 of
// the engine sandbox plan). Git starts programs that settings name: filters,
// a file monitor, diff and merge programs, hooks. A worker can write the git
// folder of its work copy (the pointer in `.git`, the worktree's admin
// folder with its `commondir` and `config.worktree`, a clone's `config`, a
// repository nested in the work copy), so no call of Hattera's reads
// settings from any of them.
//
// Each call gets a folder made for it in Hattera's data folder, where no
// worker is let in. Git takes it for one more worktree of the project:
// `commondir` leads to the project's git folder, whose settings and refs are
// the owner's, and HEAD, the index and a merge's own files are copied in.
// Those are read from the work copy as data, by Hattera and never by git: a
// plain file only, and a HEAD only when it reads as one. So a worker can say
// which commit it is at and what is staged, and nothing about which programs
// run.
//
// A step that changes the index (a merge, a restore) keeps its folder under
// the workspace's name until the result is given back to the work copy. One
// left by a stopped Hattera is given back before anything else is read.
//
// What stays: the owner's own settings, the project's and the global ones,
// may name programs too (LFS is a filter), and those run on what a worker
// wrote. They are the owner's programs. The project's settings are the
// owner's only while a worker cannot write the project's git folder, which
// is the sandbox's part.
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { ulid } from "../hdb/ulid.ts";
import { runGit, type RunGitOptions } from "./git.ts";
import { canonicalPath } from "./real-path.ts";
import { WorkspaceError } from "./workspaces.ts";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Far above any HEAD, pointer, ref or merge message. */
const SMALL_FILE_BYTES = 1024 * 1024;
const PACKED_REFS_BYTES = 256 * 1024 * 1024;
/** What a merge under way keeps beside the index. */
const MERGE_FILES = ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "ORIG_HEAD"] as const;
const SHARED_INDEX = /^sharedindex\.[0-9a-f]+$/;
/** What `git sparse-checkout` keeps per worktree; nothing else has a reason
 * to be there. */
const WORKTREE_SETTINGS = new Set(["core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"]);
/** Git's own state beside the index that a worktree of the project keeps. */
const SPARSE_PATTERNS = join("info", "sparse-checkout");
/** For every call. Git goes into a repository nested in the work copy under
 * that one's own settings, so no step does so; and a folder that is gone
 * after the call can have no file monitor, no index in two parts and no
 * clean-up left running behind it (the project's own git calls do that). */
const EVERY_CALL = {
  "core.fsmonitor": "false", "core.splitIndex": "false", "submodule.recurse": "false", "diff.submodule": "short", "gc.auto": "0", "maintenance.auto": "false",
} as const;
/** LFS files stay pointers in a review checkout, for Hattera and for any git
 * the reviewer runs there, as `git lfs install --skip-smudge` writes it. */
export const LFS_POINTERS = { "filter.lfs.smudge": "git-lfs smudge --skip -- %f", "filter.lfs.process": "git-lfs filter-process --skip", "filter.lfs.required": "false" } as const;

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

const isFolder = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

const samePlace = (a: string, b: string): boolean => canonicalPath(a) === canonicalPath(b);

/** The folder a `gitdir: <path>` pointer names, or null. */
function pointed(text: string | null, from: string): string | null {
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text ?? "");
  return match ? (isAbsolute(match[1]!) ? match[1]! : resolve(from, match[1]!)) : null;
}

/** The git folder of a repository inside a work copy, a submodule: a place
 * to read data from, never to run git with. Null when there is none. */
export async function innerGitDir(folder: string): Promise<string | null> {
  const dotGit = join(folder, ".git");
  return isFolder(dotGit) ? dotGit : pointed(await readPlain(dotGit), folder);
}

/** Where the project's git folder keeps its objects and shared refs, or
 * where a worktree's admin folder says they are. */
async function commonDir(gitDir: string): Promise<string> {
  const named = (await readPlain(join(gitDir, "commondir")))?.trim();
  return named ? resolve(gitDir, named) : gitDir;
}

/** A work copy whose git files are not the ones Hattera's own calls wrote. */
const notAsMade = (path: string, why: string) => new WorkspaceError(409, `the work copy ${path} is not as Hattera made it: ${why}`);

export interface WorktreeAdmin {
  /** The admin folder git keeps for the worktree. */
  dir: string;
  /** Its own settings, each known to be harmless or the owner's. */
  settings: Record<string, string>;
}

/** The admin folder of the worktree at `path`, found in the project's git
 * folder by what git wrote there and never by following the pointer in the
 * work copy. The pointer must name it, its `commondir` the project's git
 * folder, and its own settings may say no more than a sparse checkout does,
 * or what `worktree add` copied there from the main checkout's. */
export async function worktreeAdmin(projectGitDir: string, path: string): Promise<WorktreeAdmin> {
  const common = await commonDir(projectGitDir);
  const worktrees = join(common, "worktrees");
  const names = await readdir(worktrees).catch(() => [] as string[]);
  const last = path.split(/[\\/]/).at(-1)!;
  let dir: string | null = null;
  // Git names the admin folder after the worktree's, so that one is first.
  for (const name of [...names.filter((found) => found === last), ...names.filter((found) => found !== last)]) {
    const candidate = join(worktrees, name);
    if (!isFolder(candidate)) continue;
    const back = (await readPlain(join(candidate, "gitdir")).catch(() => null))?.trim();
    if (back && samePlace(resolve(candidate, back, ".."), path)) {
      dir = candidate;
      break;
    }
  }
  if (dir === null) throw notAsMade(path, "the project's git folder knows no worktree there");
  if (isFolder(join(path, ".git"))) throw notAsMade(path, "its .git is a folder, not git's pointer file");
  const target = pointed(await readPlain(join(path, ".git")), path);
  if (target === null) throw notAsMade(path, "its .git file is gone, or is not git's pointer");
  if (!samePlace(target, dir)) throw notAsMade(path, `its .git file names ${target}`);
  if (!samePlace(await commonDir(dir), common)) throw notAsMade(path, "its commondir names another git folder");
  const listed = async (file: string): Promise<string[]> => {
    if ((await readPlain(file)) === null) return [];
    // Read as a list of names and values: an include in it is not followed.
    return (await runGit(common, ["config", "--file", file, "--no-includes", "--list", "-z"])).split("\0").filter(Boolean);
  };
  const own = await listed(join(dir, "config.worktree"));
  const owners = new Set(own.length ? await listed(join(common, "config.worktree")) : []);
  const settings: Record<string, string> = {};
  for (const entry of own) {
    const end = entry.indexOf("\n");
    const key = end === -1 ? entry : entry.slice(0, end);
    if (!owners.has(entry) && !WORKTREE_SETTINGS.has(key.toLowerCase())) throw notAsMade(path, `its config.worktree sets ${key}`);
    // A name alone is git's "true".
    settings[key] = end === -1 ? "true" : entry.slice(end + 1);
  }
  return { dir, settings };
}

/** A ref name that stays inside the git folder. */
const plainRef = (ref: string): boolean =>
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
  let text = (await readPlain(join(gitDir, "HEAD")))?.trim() ?? "";
  let first: string | null = null;
  for (let hop = 0; hop < 5; hop += 1) {
    if (SHA.test(text)) return { ref: first, sha: text };
    const ref = /^ref: (.+)$/.exec(text)?.[1];
    if (!ref || !plainRef(ref)) throw new WorkspaceError(409, `the HEAD of ${gitDir} is not one git writes`);
    first ??= ref;
    const loose = await readPlain(join(gitDir, ref));
    if (loose === null) {
      const packed = (await readPlain(join(gitDir, "packed-refs"), PACKED_REFS_BYTES)) ?? "";
      const line = packed.split("\n").map((entry) => entry.trimEnd().split(" ")).find(([sha, name]) => name === ref && SHA.test(sha!));
      return { ref: first, sha: line?.[0] ?? null };
    }
    text = loose.trim();
  }
  throw new WorkspaceError(409, `the HEAD of ${gitDir} names a ref that leads in circles`);
}

/** Where a call's folder gets its contents. */
export interface OwnSource {
  /** The project's git folder: settings, refs and objects. */
  project: string;
  /** The git folder in or behind the work copy: HEAD, index, merge files. */
  data: string;
  /** The data is a repository of its own (a review checkout, a submodule),
   * whose branches are not the project's: HEAD is read to its commit, and
   * its objects are read, and new ones written, where it keeps them. Such a
   * call writes no ref: it would be one of the project's, to an object the
   * project does not have. */
  clone: boolean;
}

/** Hattera's git on one work copy, for calls that belong together: every
 * `runGit` there takes this folder and these options. */
export interface WorkCopyGit {
  /** The work copy's folder. */
  path: string;
  /** Hattera's git folder for these calls. */
  gitDir: string;
  /** OwnSource.data, to read as data only. */
  data: string;
  clone: boolean;
  /** The options of a call, `extra` added. */
  options(extra?: RunGitOptions): RunGitOptions;
}

/** A plain file's bytes to a new file; nothing when there is none. */
async function copyPlain(from: string, to: string): Promise<void> {
  let source;
  try {
    source = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new WorkspaceError(409, `${from} could not be read as a plain file: ${(error as Error).message}`);
  }
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw new WorkspaceError(409, `${from} is not a plain file`);
    await writeFile(to, source.createReadStream({ autoClose: false }), { flag: "wx" });
    // Git reads a file again when it changed in the second the index was
    // written. The copy must not look newer than the index it is of.
    const second = Math.floor(stat.mtimeMs / 1000);
    await utimes(to, second, second);
  } finally {
    await source.close();
  }
}

export interface OwnGit {
  /** Runs `work` with a git folder of its own, gone afterwards. */
  read<T>(id: string | null, path: string, source: OwnSource, base: RunGitOptions, work: (git: WorkCopyGit) => Promise<T>): Promise<T>;
  /** The same for steps that change the index or a merge's state, which are
   * given back to `source.data` however `work` ends. One at a time per id,
   * and a read of that id waits for it: `work` holds no other call. */
  write<T>(id: string, path: string, source: OwnSource, base: RunGitOptions, work: (git: WorkCopyGit) => Promise<T>): Promise<T>;
}

export function createOwnGit(folder: string): OwnGit {
  const heldAt = (id: string) => join(folder, `held-${id}`);
  const steps = new Map<string, Promise<unknown>>();
  // Folders of calls an earlier process did not finish. Those held are not
  // among them: they still have something to give back.
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(folder)) if (name.startsWith("call-")) rmSync(join(folder, name), { recursive: true, force: true });

  function oneAtATime<T>(id: string, step: () => Promise<T>): Promise<T> {
    const done = (steps.get(id) ?? Promise.resolve()).then(step, step);
    const settled = done.then(() => undefined, () => undefined);
    steps.set(id, settled);
    void settled.then(() => { if (steps.get(id) === settled) steps.delete(id); });
    return done;
  }

  async function make(dir: string, path: string, source: OwnSource, base: RunGitOptions): Promise<WorkCopyGit> {
    const { data, clone } = source;
    await mkdir(join(dir, "info"), { recursive: true, mode: 0o700 });
    const common = canonicalPath(await commonDir(source.project));
    await writeFile(join(dir, "commondir"), `${common}\n`);
    const env: NodeJS.ProcessEnv = {};
    if (clone) {
      const { sha } = await headData(data);
      if (sha === null) throw new WorkspaceError(409, `the HEAD of ${data} names no commit`);
      await writeFile(join(dir, "HEAD"), `${sha}\n`);
      const objects = join(data, "objects");
      if (!isFolder(objects)) throw new WorkspaceError(409, `${objects} is not a folder`);
      env.GIT_OBJECT_DIRECTORY = objects;
      // Quoted, git reads it as one path whatever it holds.
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(join(common, "objects"));
    } else {
      const head = (await readPlain(join(data, "HEAD")))?.trim() ?? "";
      const ref = /^ref: (.+)$/.exec(head)?.[1];
      if (!SHA.test(head) && !(ref && plainRef(ref))) throw new WorkspaceError(409, `the HEAD of ${data} is not one git writes`);
      await writeFile(join(dir, "HEAD"), `${head}\n`);
      // A project that keeps its refs in tables has the worktree's HEAD there.
      if (isFolder(join(data, "reftable"))) {
        await mkdir(join(dir, "reftable"));
        for (const name of await readdir(join(data, "reftable"))) await copyPlain(join(data, "reftable", name), join(dir, "reftable", name));
      }
    }
    for (const name of await readdir(data)) if (name === "index" || SHARED_INDEX.test(name)) await copyPlain(join(data, name), join(dir, name));
    for (const name of [...MERGE_FILES, SPARSE_PATTERNS]) await copyPlain(join(data, name), join(dir, name));
    return {
      path, gitDir: dir, data, clone,
      options: (extra = {}) => ({
        ...base, cwd: path, workTree: path, ...extra,
        config: { ...base.config, ...(clone ? LFS_POINTERS : {}), ...EVERY_CALL, ...extra.config }, env: { ...base.env, ...env, ...extra.env },
      }),
    };
  }

  /** The index and a merge's files, as they are now, to the work copy's own
   * git folder. Each is put in place whole, never through a link. */
  async function giveBack(id: string, data: string): Promise<void> {
    const dir = heldAt(id);
    if (!isFolder(data)) throw new WorkspaceError(409, `${data} is not a folder`);
    // A branch moves in the project itself; on no branch, HEAD is what moved.
    const detached = SHA.test((await readPlain(join(dir, "HEAD")))?.trim() ?? "");
    for (const name of [...(detached ? ["HEAD"] : []), "index", ...MERGE_FILES]) {
      const target = join(data, name);
      if (existsSync(join(dir, name))) {
        const beside = `${target}.${ulid()}.tmp`;
        await copyPlain(join(dir, name), beside);
        await rename(beside, target);
      } else if (name !== "index") await rm(target, { force: true });
    }
    await rm(dir, { recursive: true, force: true });
  }

  /** What a stopped Hattera left is given back; a step under way ends first. */
  const settle = async (id: string, data: string): Promise<void> => {
    if (steps.has(id) || existsSync(heldAt(id))) await oneAtATime(id, async () => { if (existsSync(heldAt(id))) await giveBack(id, data); });
  };

  return {
    async read(id, path, source, base, work) {
      if (id !== null) await settle(id, source.data);
      const dir = join(folder, `call-${ulid()}`);
      try {
        return await work(await make(dir, path, source, base));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    write: (id, path, source, base, work) => oneAtATime(id, async () => {
      if (existsSync(heldAt(id))) await giveBack(id, source.data);
      // Whole before it has its name: one half made would be given back.
      const made = join(folder, `call-${ulid()}`);
      let git: WorkCopyGit;
      try {
        git = await make(made, path, source, base);
        await rename(made, heldAt(id));
      } catch (error) {
        await rm(made, { recursive: true, force: true });
        throw error;
      }
      try {
        return await work({ ...git, gitDir: heldAt(id) });
      } finally {
        await giveBack(id, source.data);
      }
    }),
  };
}
