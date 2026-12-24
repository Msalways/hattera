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
// the owner's. What it needs of the work copy's git folder (HEAD, a merge's
// own files, the index when asked for) is copied in as data, by Hattera and
// never by git: a plain file only, and a HEAD only when it reads as one. So
// a worker can say which commit it is at and what is staged, and nothing
// about which programs run.
//
// A reading writes nothing in the work copy, its git folder included. A step
// that changes the index (a merge, a restore) holds git's own `index.lock`
// there from beginning to end, so no other git changes it meanwhile, and
// puts the new index in place only over the one it began with. Its folder
// keeps the workspace's name until then; one left by a stopped Hattera is
// finished before the next step, by the same rule.
//
// What stays: the owner's own settings, the project's and the global ones,
// may name programs too (LFS is a filter), and those run on what a worker
// wrote. They are the owner's programs. The project's settings are the
// owner's only while a worker cannot write the project's git folder, which
// is the sandbox's part.
import { createHash } from "node:crypto";
import { constants, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";

import { ulid } from "../hdb/ulid.ts";
import { runGit, type RunGitOptions } from "./git.ts";
import { commonDir, headData, isFolder, plainRef, pointed, readPlain, SHA } from "./nested-repos.ts";
import { canonicalPath } from "./real-path.ts";
import { WorkspaceError } from "./workspaces.ts";

/** What a merge under way keeps beside the index. */
const MERGE_FILES = ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "ORIG_HEAD"] as const;
/** In a held folder: what the step began with. */
const HELD_FILE = "held.json";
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
  "core.fsmonitor": "false", "core.untrackedCache": "false", "core.splitIndex": "false", "submodule.recurse": "false", "diff.submodule": "short", "gc.auto": "0", "maintenance.auto": "false",
  // What tells a changed file: its change time and inode too, not only its
  // size and modification time, which a program can set (fresh-index.ts).
  "core.trustctime": "true", "core.checkStat": "default", "core.ignoreStat": "false",
  // The one fresh-index.ts reads.
  "index.version": "2",
  "core.preloadIndex": "true", "index.threads": "true",
} as const;
/** LFS files stay pointers in a review checkout, for Hattera and for any git
 * the reviewer runs there, as `git lfs install --skip-smudge` writes it. */
export const LFS_POINTERS = { "filter.lfs.smudge": "git-lfs smudge --skip -- %f", "filter.lfs.process": "git-lfs filter-process --skip", "filter.lfs.required": "false" } as const;

const samePlace = (a: string, b: string): boolean => canonicalPath(a) === canonicalPath(b);

/** A work copy whose git files are not the ones Hattera's own calls wrote. */
const notAsMade = (path: string, why: string) => new WorkspaceError(409, `the work copy ${path} is not as Hattera made it: ${why}`);

export interface WorktreeAdmin {
  /** The admin folder git keeps for the worktree. */
  dir: string;
  /** Its own settings, each known to be harmless or the owner's; none
   * unless the project lets worktrees have their own, as in git. */
  settings: Record<string, string>;
}

/** The admin folder of the worktree at `path`, found in the project's git
 * folder by what git wrote there and never by following the pointer in the
 * work copy. The pointer must name it, its `commondir` the project's git
 * folder, and its own settings may say no more than a sparse checkout does,
 * or what `worktree add` copied there from the main checkout's. */
export async function worktreeAdmin(projectGitDir: string, path: string, ownSettings: boolean): Promise<WorktreeAdmin> {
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
  return { dir, settings: ownSettings ? settings : {} };
}

export interface ProjectSettings {
  /** `extensions.worktreeConfig`: git reads each worktree's own settings. */
  worktreeConfig: boolean;
  /** What is handed to every call with `-c`. */
  given: Record<string, string>;
}

/** The owner's settings that decide how git reads files, commits and merges
 * them (sections core, diff, filter and merge), as they are for the project's
 * own git folder: `includeIf "gitdir:..."` picks some by where that is, and
 * a call's folder is elsewhere. What says where things are is left out. */
export async function projectSettings(projectGitDir: string, options: RunGitOptions): Promise<ProjectSettings> {
  const given: Record<string, string> = {};
  let worktreeConfig = false;
  for (const entry of (await runGit(projectGitDir, ["config", "--includes", "--list", "-z"], options)).split("\0").filter(Boolean)) {
    const end = entry.indexOf("\n");
    const key = end === -1 ? entry : entry.slice(0, end);
    // A name alone is git's "true".
    const value = end === -1 ? "true" : entry.slice(end + 1);
    if (key === "extensions.worktreeconfig") worktreeConfig = /^(?:true|yes|on|1)$/i.test(value);
    else if (/^(?:core|diff|filter|merge)\./.test(key) && !key.includes("=") && !NOT_GIVEN.has(key)) given[key] = value;
  }
  return { worktreeConfig, given };
}
const NOT_GIVEN = new Set(["core.bare", "core.worktree", "core.repositoryformatversion", "core.hookspath", "core.sparsecheckout", "core.sparsecheckoutcone"]);

/** Where a call's folder gets its contents. */
export interface OwnSource {
  /** The project's git folder: settings, refs and objects. */
  project: string;
  /** The git folder in or behind the work copy: HEAD, index, merge files. */
  data: string;
  /** The data is a repository of its own (a review checkout, a submodule),
   * whose branches are not the project's: HEAD is read to its commit, and
   * its objects are read beside the project's. New ones go to a folder of
   * Hattera's: a link in the clone would lead them anywhere. Such a call
   * writes no ref: it would be one of the project's, to an object the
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
  /** The indexes only Hattera writes, kept between calls with what git
   * learned of the files (fresh-index.ts): their folder, and by name what was
   * written there. Null for a repository that is no work copy. */
  kept: { folder: string; written: Map<string, { hash: string; second: number }> } | null;
  /** The options of a call, `extra` added. */
  options(extra?: RunGitOptions): RunGitOptions;
  /** The same for a call that works on a copy of the work copy's own index.
   * Without it a reading's index is Hattera's own, which starts empty. */
  theirs(extra?: RunGitOptions): Promise<RunGitOptions>;
}

/** A plain file's bytes to a new file; nothing when there is none. */
export async function copyPlain(from: string, to: string): Promise<void> {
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
  /** Runs `work` with a git folder of its own, gone afterwards. Nothing is
   * written where the work copy is. It waits for a step under way for `id`. */
  read<T>(id: string | null, path: string, source: OwnSource, base: RunGitOptions, work: (git: WorkCopyGit) => Promise<T>): Promise<T>;
  /** For steps that change the index or a merge's state, which go back to
   * `source.data` however `work` ends. One at a time per id; `work` holds no
   * other call for it. */
  write<T>(id: string, path: string, source: OwnSource, base: RunGitOptions, work: (git: WorkCopyGit) => Promise<T>): Promise<T>;
  /** Finishes a step a stopped Hattera left for `id`, before the next. */
  recover(id: string, data: string): Promise<void>;
  /** Lets go of what is kept for a workspace that is gone. */
  forget(id: string): Promise<void>;
}

/** Written by Hattera in git's lock, so it knows its own again. */
const LOCK_MARK = "hattera ";

interface Held {
  lock: string;
  /** The work copy's index and HEAD when the step began. */
  index: string | null;
  head: string | null;
}

/** A plain file's hash; null when there is none. */
async function hashPlain(path: string): Promise<string | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new WorkspaceError(409, `${path} could not be read as a plain file: ${(error as Error).message}`);
  }
  try {
    if (!(await file.stat()).isFile()) throw new WorkspaceError(409, `${path} is not a plain file`);
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

/** Refuses a place for objects with a link in it, which would lead what git
 * writes there out of it. */
async function refuseLinkedObjects(folder: string): Promise<void> {
  const found = await readdir(folder, { withFileTypes: true });
  const link = found.find((entry) => entry.isSymbolicLink() && /^[0-9a-f]{2}$/.test(entry.name));
  if (link) throw new WorkspaceError(409, `${join(folder, link.name)} is a link; git keeps its objects in folders`);
}

/** The workspace a folder here is of: `<id>`, `held-<id>` or
 * `kept-<id>-<when>`. */
const ownerOf = (name: string) => /^(?:held-|kept-)?([^-]+)/.exec(name)?.[1] ?? name;

/** `gone`: whether a workspace is no longer there, asked once, now. */
export function createOwnGit(folder: string, gone: (id: string) => boolean = () => false): OwnGit {
  const heldAt = (id: string) => join(folder, `held-${id}`);
  const kept = new Map<string, NonNullable<WorkCopyGit["kept"]>>();
  const keptOf = (id: string) => {
    const known = kept.get(id) ?? { folder: join(folder, id), written: new Map() };
    kept.set(id, known);
    return known;
  };
  const steps = new Map<string, Promise<unknown>>();
  // Folders of calls an earlier process did not finish. Those held are not
  // among them: they still have something to give back.
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(folder)) if (name.startsWith("call-") || gone(ownerOf(name))) rmSync(join(folder, name), { recursive: true, force: true });

  function oneAtATime<T>(id: string, step: () => Promise<T>): Promise<T> {
    const done = (steps.get(id) ?? Promise.resolve()).then(step, step);
    const settled = done.then(() => undefined, () => undefined);
    steps.set(id, settled);
    void settled.then(() => { if (steps.get(id) === settled) steps.delete(id); });
    return done;
  }

  async function make(dir: string, id: string | null, path: string, source: OwnSource, base: RunGitOptions): Promise<WorkCopyGit> {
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
      const written = id === null ? join(dir, "objects") : join(folder, id, "objects");
      await mkdir(written, { recursive: true, mode: 0o700 });
      env.GIT_OBJECT_DIRECTORY = written;
      // The project's first: what it has, a clone cannot put another in the
      // place of. Quoted, git reads each as one path whatever it holds.
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [join(common, "objects"), objects].map((place) => JSON.stringify(place)).join(delimiter);
    } else {
      await refuseLinkedObjects(join(common, "objects"));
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
    for (const name of [...MERGE_FILES, SPARSE_PATTERNS]) await copyPlain(join(data, name), join(dir, name));
    const options = (extra: RunGitOptions = {}): RunGitOptions => ({
      ...base, cwd: path, workTree: path, ...extra,
      config: { ...base.config, ...(clone ? LFS_POINTERS : {}), ...EVERY_CALL, ...extra.config }, env: { ...base.env, ...env, ...extra.env },
    });
    let copied: Promise<string> | null = null;
    return {
      path, gitDir: dir, data, clone, options, kept: id === null ? null : keptOf(id),
      async theirs(extra = {}) {
        copied ??= copyIndex(data, dir, "theirs");
        return options({ ...extra, env: { ...extra.env, GIT_INDEX_FILE: await copied } });
      },
    };
  }

  /** The work copy's index, and the part of it a split one keeps apart. */
  async function copyIndex(data: string, dir: string, name: string): Promise<string> {
    await copyPlain(join(data, "index"), join(dir, name));
    for (const part of await readdir(data)) if (SHARED_INDEX.test(part)) await copyPlain(join(data, part), join(dir, part));
    return join(dir, name);
  }

  /** Takes git's lock on the work copy's index; its mark, to know it by. */
  async function lock(data: string, path: string): Promise<string> {
    const file = join(data, "index.lock");
    const mark = `${LOCK_MARK}${ulid()}\n`;
    for (let round = 0; ; round += 1) {
      try {
        await writeFile(file, mark, { flag: "wx" });
        return mark;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Hattera's own with no step held is of one that stopped as it began.
        if (round === 0 && (await readPlain(file).catch(() => null))?.startsWith(LOCK_MARK)) await rm(file, { force: true });
        else throw new WorkspaceError(409, `another git command is at work in ${path}, or one was stopped there: ${file} exists`);
      }
    }
  }
  const unlock = async (data: string, mark: string) => {
    const file = join(data, "index.lock");
    if ((await readPlain(file).catch(() => null)) === mark) await rm(file, { force: true });
  };

  /** Puts what the step in `held-<id>` made in place in the work copy's own
   * git folder: whole files, never through a link, and only while the index
   * and HEAD there are the ones it began with. Otherwise theirs stays, and
   * Hattera's is kept: answers where, or null. */
  async function finish(id: string, data: string): Promise<string | null> {
    const dir = heldAt(id);
    const held = JSON.parse(await readFile(join(dir, HELD_FILE), "utf8")) as Held;
    const now = await Promise.all([hashPlain(join(data, "index")), readPlain(join(data, "HEAD"))]).catch(() => null);
    if (now === null || now[0] !== held.index || now[1] !== held.head) {
      const kept = join(folder, `kept-${id}-${ulid()}`);
      await rename(dir, kept);
      await unlock(data, held.lock);
      return kept;
    }
    // A branch moves in the project itself; on no branch, HEAD is what moved.
    const detached = SHA.test(held.head?.trim() ?? "");
    for (const name of [...(detached ? ["HEAD"] : []), "index", ...MERGE_FILES]) {
      const target = join(data, name);
      if (existsSync(join(dir, name))) {
        const beside = `${target}.${ulid()}.tmp`;
        await copyPlain(join(dir, name), beside);
        await rename(beside, target);
      } else if (name !== "index") await rm(target, { force: true });
    }
    await rm(dir, { recursive: true, force: true });
    await unlock(data, held.lock);
    return null;
  }

  const recoverNow = async (id: string, data: string): Promise<void> => {
    if (!existsSync(heldAt(id))) return;
    const kept = await finish(id, data);
    if (kept !== null) console.error(`[workspaces] the index of workspace ${id} changed after Hattera stopped in the middle of a step there: it is left as it is, and Hattera's is kept in ${kept}`);
  };

  return {
    async read(id, path, source, base, work) {
      if (id !== null) await steps.get(id);
      const dir = join(folder, `call-${ulid()}`);
      try {
        return await work(await make(dir, id, path, source, base));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    recover: (id, data) => oneAtATime(id, () => recoverNow(id, data)),
    async forget(id) {
      kept.delete(id);
      for (const name of await readdir(folder)) if (!name.startsWith("call-") && ownerOf(name) === id) await rm(join(folder, name), { recursive: true, force: true });
    },
    write: (id, path, source, base, work) => oneAtATime(id, async () => {
      const { data } = source;
      await recoverNow(id, data);
      const mark = await lock(data, path);
      // Whole before it has its name: one half made would be put in place.
      const made = join(folder, `call-${ulid()}`);
      let git: WorkCopyGit;
      try {
        git = await make(made, id, path, source, base);
        await copyIndex(data, made, "index");
        const held: Held = { lock: mark, index: await hashPlain(join(data, "index")), head: await readPlain(join(data, "HEAD")) };
        await writeFile(join(made, HELD_FILE), JSON.stringify(held));
        await rename(made, heldAt(id));
      } catch (error) {
        await rm(made, { recursive: true, force: true });
        await unlock(data, mark);
        throw error;
      }
      const ended = await Promise.resolve().then(() => work({ ...git, gitDir: heldAt(id) })).then((value) => ({ value }), (error: unknown) => ({ error }));
      const kept = await finish(id, data);
      if ("error" in ended) throw ended.error;
      if (kept !== null) throw new WorkspaceError(409, `the index of ${path} changed while Hattera was at work there: it is left as it is, and Hattera's is kept in ${kept}`);
      return ended.value;
    }),
  };
}
