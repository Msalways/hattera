// An index of Hattera's own for a work copy, made from its HEAD. The work
// copy's own index says, for each file, what it held when git last looked
// and the times it had then, and git trusts that; whoever works there can
// write it. So nothing about the files on disk is taken from it: Hattera's
// starts at the commit and git reads the files. What the work copy's index
// is asked for is what it stages, compared as data.
import { existsSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { GitError, runGit, type RunGitOptions } from "./git.ts";
import { addAll, inTheWay, lstatOrNull, SUBMODULE_MODE } from "./nested-repos.ts";
import { copyPlain, type WorkCopyGit } from "./own-git.ts";
import { WorkspaceError } from "./workspaces.ts";

/** The index is as long as the repository is large, and a worker cannot make
 * it so without a commit or `git add`: it is read whole. */
export const INDEX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** For the calls that read every file of a work copy. */
const READ_ALL_MS = 10 * 60_000;
/** Files read at once. */
const LOOKS = 16;
const PATHS_PER_CALL = 200;
/** Settings that would make git trust a stale answer about files. */
export const READ_FILES = { "core.fsmonitor": "false", "core.trustctime": "true", "core.checkStat": "default", "core.ignoreStat": "false" } as const;

const lines = (output: string) => output.split("\0").filter(Boolean);

export interface IndexEntry {
  path: string;
  mode: string;
  oid: string;
  /** `git status` does not look at it: skip-worktree (sparse checkouts set
   * it on files they leave out) or assume-unchanged. */
  flagged: boolean;
  /** The flag is skip-worktree. */
  skip: boolean;
}

/** The entries of an index; a path in conflict is there once per side. */
export async function readIndex(git: WorkCopyGit, options: RunGitOptions): Promise<IndexEntry[]> {
  const listed = lines(await runGit(git.gitDir, ["ls-files", "-v", "-s", "-z"], { ...options, maxOutputBytes: INDEX_OUTPUT_BYTES }));
  return listed.map((entry) => {
    const tag = entry[0]!;
    const skip = tag.toUpperCase() === "S";
    const tab = entry.indexOf("\t");
    const [mode, oid] = entry.slice(2, tab).split(" ");
    return { path: entry.slice(tab + 1), mode: mode!, oid: oid!, skip, flagged: skip || tag !== tag.toUpperCase() };
  });
}

/** Whether the work copy is a sparse checkout, by the settings Hattera runs
 * git with there (own-git.ts worktreeAdmin). */
async function isSparse(git: WorkCopyGit): Promise<boolean> {
  try {
    return (await runGit(git.gitDir, ["config", "--type=bool", "--get", "core.sparseCheckout"], git.options())).trim() === "true";
  } catch (error) {
    // Exit 1 is git's "not set".
    if (error instanceof GitError && error.exitCode === 1) return false;
    throw error;
  }
}

export interface FreshIndex {
  /** The work copy's own index, as data. */
  theirs: IndexEntry[];
  /** What it stages: paths where it differs from the commit. */
  staged: string[];
  /** For `git update-index -z --index-info`: makes the commit's index hold
   * what theirs does, with nothing remembered of the files on disk. */
  delta: string;
}

/** Makes `<gitDir>/index` that of HEAD. A file a sparse checkout leaves out
 * is marked as absent on purpose; any other absent file is a deletion,
 * whatever flag it has. With `remembered`, what git learned of the files in
 * an earlier call of Hattera's is kept (rememberIndex). */
export async function freshIndex(git: WorkCopyGit, remembered: boolean): Promise<FreshIndex> {
  const own = join(git.gitDir, "index");
  if (remembered && git.remembered !== null) await copyPlain(git.remembered, own);
  try {
    await runGit(git.gitDir, ["read-tree", ...(existsSync(own) ? ["-m"] : []), "HEAD"], git.options());
  } catch (error) {
    if (!existsSync(own)) throw error;
    await rm(own, { force: true });
    await runGit(git.gitDir, ["read-tree", "HEAD"], git.options());
  }
  const theirs = await readIndex(git, await git.theirs());
  const committed = new Map((await readIndex(git, git.options())).map((entry) => [entry.path, entry]));
  const found = new Map<string, IndexEntry>();
  const staged = new Set<string>();
  for (const entry of theirs) {
    const at = committed.get(entry.path);
    if (found.has(entry.path) || !at || at.mode !== entry.mode || at.oid !== entry.oid) staged.add(entry.path);
    found.set(entry.path, entry);
  }
  const none = "0".repeat(theirs[0]?.oid.length ?? 40);
  const delta: string[] = [];
  for (const path of committed.keys()) if (!found.has(path)) {
    staged.add(path);
    delta.push(`0 ${none}\t${path}\0`);
  }
  for (const path of staged) {
    const entry = found.get(path);
    // Removed first: a file may stand where the commit has a folder.
    if (entry) delta.push(`0 ${none}\t${path}\0`, `${entry.mode} ${entry.oid}\t${path}\0`);
  }
  const skipped = theirs.filter((entry) => entry.skip && !staged.has(entry.path));
  if (skipped.length && await isSparse(git)) {
    const absent = await mapLooks(skipped, async (entry) => (await lstatOrNull(join(git.path, entry.path))) === null);
    const left = skipped.filter((_entry, at) => absent[at]);
    if (left.length) await runGit(git.gitDir, ["update-index", "-z", "--skip-worktree", "--stdin"], git.options({ input: left.map((entry) => `${entry.path}\0`).join("") }));
  }
  return { theirs, staged: [...staged], delta: delta.join("") };
}

async function mapLooks<T, R>(items: readonly T[], look: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await look(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKS, items.length) }, lane));
  return results;
}

interface Differing {
  path: string;
  /** The blob the commit has. */
  oid: string;
}

/** Those of `files` whose bytes on disk are the commit's. Git calls such a
 * file changed when committing it anew would convert it (a line ending the
 * attributes ask for and the commit does not have). It holds what the commit
 * holds, so it is no change anyone made. */
async function asCommitted(git: WorkCopyGit, files: readonly Differing[]): Promise<Set<string>> {
  const same = new Set<string>();
  const plain: Differing[] = [];
  for (const file of files) if ((await inTheWay(git.path, file.path)) === null && (await lstatOrNull(join(git.path, file.path)))?.isFile()) plain.push(file);
  for (let at = 0; at < plain.length; at += PATHS_PER_CALL) {
    const some = plain.slice(at, at + PATHS_PER_CALL);
    const hashes = (await runGit(git.gitDir, ["hash-object", "--no-filters", "--", ...some.map((file) => join(git.path, file.path))], git.options({ timeoutMs: READ_ALL_MS }))).trim().split("\n");
    some.forEach((file, index) => { if (hashes[index] === file.oid) same.add(file.path); });
  }
  return same;
}

/** The commit, and the files on disk that differ from it: `freshIndex` must
 * have made the index. One read gives both, so they belong together. Nested
 * repositories are listed when at another commit only. */
export async function filesChanged(git: WorkCopyGit): Promise<{ head: string; changed: string[] }> {
  // No renames: git names a rename's old path in an entry of its own.
  const output = lines(await runGit(git.gitDir, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no", "--ignore-submodules=dirty", "--no-renames"],
    git.options({ config: READ_FILES, timeoutMs: READ_ALL_MS })));
  const head = /^# branch\.oid ([0-9a-f]+)$/.exec(output.find((entry) => entry.startsWith("# branch.oid ")) ?? "")?.[1];
  if (!head) throw new WorkspaceError(409, "git names no commit the work copy is at");
  const changed: string[] = [];
  const maybe: Differing[] = [];
  for (const entry of output) {
    if (!entry.startsWith("1 ")) continue;
    // `1 XY sub mH mI mW hH hI path`
    const fields = entry.split(" ");
    const path = fields.slice(8).join(" ");
    changed.push(path);
    if (fields[4]!.startsWith("100") && fields[4] === fields[5]) maybe.push({ path, oid: fields[7]! });
  }
  const same = await asCommitted(git, maybe);
  return { head, changed: changed.filter((path) => !same.has(path)) };
}

/** Stages the whole work copy, untracked files included, in Hattera's own
 * index, from what `freshIndex` found. */
export async function stageWorkCopy(git: WorkCopyGit, { theirs, delta }: FreshIndex): Promise<void> {
  const run = (args: string[], input?: string) => runGit(git.gitDir, args, git.options({ config: READ_FILES, timeoutMs: READ_ALL_MS, ...(input === undefined ? {} : { input }) }));
  if (delta) await run(["update-index", "-z", "--index-info"], delta);
  await addAll(git.path, theirs.filter((entry) => entry.mode === SUBMODULE_MODE), run);
  const fields = lines(await run(["diff-index", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", "HEAD"]));
  const maybe: (Differing & { mode: string })[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [from, to, oid, , status] = fields[at]!.slice(1).split(" ");
    if (status === "M" && from === to && from!.startsWith("100")) maybe.push({ path: fields[at + 1]!, oid: oid!, mode: from! });
  }
  const same = await asCommitted(git, maybe);
  if (same.size) await run(["update-index", "-z", "--index-info"], maybe.filter((file) => same.has(file.path)).map((file) => `${file.mode} ${file.oid}\t${file.path}\0`).join(""));
}

/** A file changed this shortly before a reading began may change again
 * without its change time saying so, which counts in seconds. */
const YOUNG_SECONDS = 2;

/** Keeps the index of a call that read the files, begun at `started` (ms),
 * for a later one: git then reads again only files whose times differ, which
 * in a large repository is seconds or minutes less. A file's change time is
 * set by the system, so a program cannot put an old one back. Nothing is kept
 * of a file that changed as the reading began, nor on Windows, which gives
 * git no change time.
 *
 * One way past it is left: a program that holds a file mapped in memory can
 * change it, and the change time moves only when it lets go. So this is for
 * diffs and snapshots. Whether work counts as committed (trackedChanges in
 * git-kind.ts) is never answered from it: there git reads every file. */
export async function rememberIndex(git: WorkCopyGit, started: number): Promise<void> {
  if (git.remembered === null || process.platform === "win32") return;
  const own = join(git.gitDir, "index");
  const young = youngEntries(await readFile(own), Math.floor(started / 1000) - YOUNG_SECONDS);
  if (young === null) return;
  // Entered anew, an entry says nothing of the file.
  if (young.length) await runGit(git.gitDir, ["update-index", "-z", "--index-info"], git.options({ input: Buffer.concat(young) }));
  await rename(own, git.remembered);
}

/** The entries of an index file (git's index-format, version 2 or 3) whose
 * file changed at `since` (s) or later, as `--index-info` lines. Null when it is
 * no such file. */
export function youngEntries(index: Buffer, since: number): Buffer[] | null {
  if (index.length < 12 || index.toString("latin1", 0, 4) !== "DIRC" || ![2, 3].includes(index.readUInt32BE(4))) return null;
  const count = index.readUInt32BE(8);
  for (const oidBytes of [20, 32]) {
    const young = walk(index, count, since, oidBytes);
    if (young) return young;
  }
  return null;
}
function walk(index: Buffer, count: number, since: number, oidBytes: number): Buffer[] | null {
  const young: Buffer[] = [];
  let at = 12;
  for (let entry = 0; entry < count; entry += 1) {
    const flagsAt = at + 40 + oidBytes;
    if (flagsAt + 2 > index.length) return null;
    const flags = index.readUInt16BE(flagsAt);
    const nameAt = flagsAt + (flags & 0x4000 ? 4 : 2);
    const end = index.indexOf(0, nameAt);
    // The name's length is given too, up to 4095: a wrong oid size shows.
    if (end === -1 || Math.min(end - nameAt, 0xfff) !== (flags & 0xfff)) return null;
    if (index.readUInt32BE(at) >= since) {
      young.push(Buffer.from(`${index.readUInt32BE(at + 24).toString(8)} ${index.toString("hex", at + 40, flagsAt)}\t`), index.subarray(nameAt, end + 1));
    }
    // Padded with NULs to a multiple of 8, at least one.
    at += Math.floor((end - at) / 8) * 8 + 8;
  }
  return young;
}
