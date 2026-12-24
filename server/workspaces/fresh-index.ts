// An index of Hattera's own for a work copy, made from its HEAD. The work
// copy's own index says, for each file, what it held when git last looked
// and the times it had then, and git trusts that; whoever works there can
// write it. So nothing about the files on disk is taken from it: Hattera's
// starts at the commit and git reads the files. What the work copy's index
// is asked for is what it stages, compared as data.
//
// Reading every file takes seconds in a large repository, so Hattera's index
// is kept between calls, in its own folder. Git then reads a file again when
// its size, modification time, change time or inode differs from what it
// recorded (EVERY_CALL in own-git.ts sets those checks, whatever the owner's
// or the project's settings say).
//
// That misses a file changed through a memory map its program still holds,
// for as long as it holds it. So the reading that ties what tests showed to a
// commit (`everyFile`) starts with nothing kept and has git read them all.
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { timesTell } from "./file-times.ts";
import { GitError, runGit, type RunGitOptions } from "./git.ts";
import { addAll, inTheWay, lstatOrNull, SUBMODULE_MODE } from "./nested-repos.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { WorkspaceError } from "./workspaces.ts";

/** The index is as long as the repository is large, and a worker cannot make
 * it so without a commit or `git add`: it is read whole. */
export const INDEX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** For the calls that read every file of a work copy. */
const READ_ALL_MS = 10 * 60_000;
/** Files read at once. */
const LOOKS = 16;
const PATHS_PER_CALL = 200;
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
  /** The commit the index was kept for and taken as it was; null when it was
   * made from HEAD by this call. Whoever reads HEAD compares the two. */
  taken: string | null;
}

/** Waits for all of `work`, then gives the first error if there is one: none
 * is still running when the call's folder goes. */
export async function together<T extends readonly unknown[]>(work: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const ended = await Promise.allSettled(work);
  for (const one of ended) if (one.status === "rejected") throw one.reason;
  return ended.map((one) => (one as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/** Makes `<gitDir>/index` that of HEAD. A file a sparse checkout leaves out
 * is marked as absent on purpose; any other absent file is a deletion,
 * whatever flag it has. What git learned of
 * the files in an earlier call of Hattera's is kept (keepIndex). `for` a
 * commit's index, one kept for a commit is taken as it is when `from` is
 * "kept"; else `read-tree -m` brings it to HEAD, which leaves what is known
 * of a file alone where the commit has the same content: when HEAD moved,
 * only what the commits changed is read again. From "nothing", nothing is
 * known of any file. */
export async function freshIndex(git: WorkCopyGit, kind: IndexKind, from: "kept" | "older" | "nothing" = "kept"): Promise<FreshIndex> {
  const own = join(git.gitDir, "index");
  const [taken, theirs] = await together<[string | null, IndexEntry[]]>([commitIndex(git, own, kind, from), git.theirs().then((options) => readIndex(git, options))]);
  const committed = new Map((indexFile(await readFile(own)) ?? await readIndex(git, git.options())).map((entry) => [entry.path, entry]));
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
  return { theirs, staged: [...staged], delta: delta.join(""), taken };
}

/** What an index is of: the commit alone, or the whole work copy staged. */
type IndexKind = "commit" | "whole";
const KEPT_COMMIT = "commit-";
const KEPT_WHOLE = "whole";

/** The index kept under `name`, if it is byte for byte what Hattera wrote:
 * the folder is only out of a worker's reach in the sandbox. What was
 * written is known in memory only, so a restart starts anew. */
async function takeKept(git: WorkCopyGit, name: string, own: string): Promise<boolean> {
  const wrote = git.kept?.written.get(name);
  if (!git.kept || !wrote) return false;
  const bytes = await readFile(join(git.kept.folder, name)).catch(() => null);
  if (bytes === null || hashOf(bytes) !== wrote.hash) return false;
  await writeFile(own, bytes);
  await utimes(own, wrote.second, wrote.second);
  return true;
}
const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function commitIndex(git: WorkCopyGit, own: string, kind: IndexKind, from: "kept" | "older" | "nothing"): Promise<string | null> {
  const commit = [...git.kept?.written.keys() ?? []].find((name) => name.startsWith(KEPT_COMMIT)) ?? null;
  if (from !== "nothing" && ((kind === "whole" && await takeKept(git, KEPT_WHOLE, own)) || (commit !== null && await takeKept(git, commit, own)))) {
    if (kind === "commit" && from === "kept") return commit!.slice(KEPT_COMMIT.length);
    try {
      // -i: it is no matter here that a file on disk differs.
      await runGit(git.gitDir, ["read-tree", "-m", "-i", "--no-sparse-checkout", "HEAD"], git.options());
      return null;
    } catch {
      // Of a commit that is gone, say: made anew.
      await rm(own, { force: true });
    }
  }
  await runGit(git.gitDir, ["read-tree", "--no-sparse-checkout", "HEAD"], git.options());
  return null;
}

/** Entries below which one git is as fast as several. */
const SPLIT_FROM = 500;
const READERS = Math.min(4, availableParallelism());

/** Has git read every file `<gitDir>/index` names and note those that are as
 * the index says. Git does that one file after the other, whatever its
 * settings on threads say, so several work on a part of the index each. */
async function readEveryFile(git: WorkCopyGit): Promise<void> {
  const own = join(git.gitDir, "index");
  const bytes = await readFile(own);
  const whole = parseIndex(bytes);
  // Else the status that follows reads them.
  if (whole === null || whole.entries.length < SPLIT_FROM || READERS < 2) return;
  const { length } = whole.entries;
  const parts = await together(Array.from({ length: READERS }, async (_none, at) => {
    const [from, to] = [Math.floor(length * at / READERS), Math.floor(length * (at + 1) / READERS)];
    const part = join(git.gitDir, `part-${at}`);
    await writeFile(part, indexBytes(bytes.readUInt32BE(4), to - from, [bytes.subarray(whole.starts[from]!, whole.starts[to]!)], whole.oidBytes));
    try {
      await runGit(git.gitDir, ["update-index", "-q", "--refresh"], git.options({ timeoutMs: READ_ALL_MS, env: { GIT_INDEX_FILE: part } }));
    } catch (error) {
      // Exit 1 says some file is not as the index has it.
      if (!(error instanceof GitError) || error.exitCode !== 1) throw error;
    }
    return readFile(part);
  }));
  const read = parts.map((part) => ({ part, parsed: parseIndex(part) }));
  if (read.some(({ parsed }) => parsed === null) || read.reduce((sum, { parsed }) => sum + parsed!.entries.length, 0) !== length) return;
  const joined = `${own}.joined`;
  await writeFile(joined, indexBytes(Math.max(...parts.map((part) => part.readUInt32BE(4))), length,
    read.map(({ part, parsed }) => part.subarray(parsed!.starts[0]!, parsed!.starts.at(-1)!)), whole.oidBytes));
  await rename(joined, own);
}

/** An index file of `count` entries, given as git wrote them, in order. */
function indexBytes(version: number, count: number, entries: Buffer[], oidBytes: number): Buffer {
  const head = Buffer.alloc(12);
  head.write("DIRC", "latin1");
  head.writeUInt32BE(version, 4);
  head.writeUInt32BE(count, 8);
  const body = Buffer.concat([head, ...entries]);
  return Buffer.concat([body, createHash(oidBytes === 32 ? "sha256" : "sha1").update(body).digest()]);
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

/** The commit, the files on disk that differ from it, and what the work copy
 * stages. One `git status` gives the first two, so they belong together.
 * Nested repositories are listed when at another commit only. */
export async function filesChanged(git: WorkCopyGit, everyFile: boolean): Promise<{ head: string; changed: string[]; theirs: IndexEntry[]; staged: string[] }> {
  const started = Date.now();
  let fresh = await freshIndex(git, "commit", everyFile ? "nothing" : "kept");
  if (everyFile) await readEveryFile(git);
  let found = await statusOf(git);
  // Kept for another commit than HEAD, or not what that commit holds.
  if (fresh.taken !== null && (fresh.taken !== found.head || !found.ofHead)) {
    await rm(join(git.gitDir, "index"), { force: true });
    fresh = await freshIndex(git, "commit", "older");
    found = await statusOf(git);
  }
  // HEAD may have moved between the index and the status: not kept then.
  if (found.ofHead) await keepIndex(git, started, `${KEPT_COMMIT}${found.head}`);
  return { head: found.head, changed: found.changed, theirs: fresh.theirs, staged: fresh.staged };
}

/** `ofHead`: the index is HEAD's own. */
async function statusOf(git: WorkCopyGit): Promise<{ head: string; ofHead: boolean; changed: string[] }> {
  // No renames: git names a rename's old path in an entry of its own.
  const output = lines(await runGit(git.gitDir, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no", "--ignore-submodules=dirty", "--no-renames"],
    git.options({ timeoutMs: READ_ALL_MS })));
  const head = /^# branch\.oid ([0-9a-f]+)$/.exec(output.find((entry) => entry.startsWith("# branch.oid ")) ?? "")?.[1];
  if (!head) throw new WorkspaceError(409, "git names no commit the work copy is at");
  const changed: string[] = [];
  const maybe: Differing[] = [];
  let ofHead = true;
  for (const entry of output) {
    if (/^[12u] /.test(entry) && entry[2] !== ".") ofHead = false;
    if (!entry.startsWith("1 ")) continue;
    // `1 XY sub mH mI mW hH hI path`
    const fields = entry.split(" ");
    const path = fields.slice(8).join(" ");
    changed.push(path);
    if (fields[4]!.startsWith("100") && fields[4] === fields[5]) maybe.push({ path, oid: fields[7]! });
  }
  const same = await asCommitted(git, maybe);
  return { head, ofHead, changed: changed.filter((path) => !same.has(path)) };
}

/** Stages the whole work copy, untracked files included, in Hattera's own
 * index. Answers what keeps that index once the call is done with it. */
export async function stageWorkCopy(git: WorkCopyGit): Promise<() => Promise<void>> {
  const started = Date.now();
  const { theirs, delta } = await freshIndex(git, "whole");
  const run = (args: string[], input?: string) => runGit(git.gitDir, args, git.options({ timeoutMs: READ_ALL_MS, ...(input === undefined ? {} : { input }) }));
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
  return () => keepIndex(git, started, KEPT_WHOLE);
}

/** A file changed this shortly before a reading began may change again
 * without its change time saying so, which counts in seconds. */
const YOUNG_SECONDS = 2;

/** Keeps the index of a call that read the files, begun at `started` (ms),
 * for a later one. A program cannot put an old change time back; the system
 * sets it.
 *
 * Git itself reads again a file whose modification time is not before the
 * index's own, which is no help when that time was set back. So a file whose
 * change time is within YOUNG_SECONDS of the start, or later, is entered as
 * one git knows nothing of, and read again next time.
 *
 * Nor is anything kept of a file on another disk than the work copy's root:
 * only that one was asked whether its times tell (file-times.ts). */
async function keepIndex(git: WorkCopyGit, started: number, name: string): Promise<void> {
  try {
    if (git.kept !== null && await timesTell(git.path)) await keepIn(git, git.kept, started, name);
  } catch (error) {
    // Only speed is lost without it.
    console.error(`[workspaces] what was read of ${git.path} could not be kept: ${error instanceof Error ? error.message : String(error)}`);
  }
}
async function keepIn(git: WorkCopyGit, { folder, written }: NonNullable<WorkCopyGit["kept"]>, started: number, name: string): Promise<void> {
  const own = join(git.gitDir, "index");
  const entries = indexFile(await readFile(own));
  if (entries === null) return;
  const since = Math.floor(started / 1000) - YOUNG_SECONDS;
  const young = readAgain(entries, since, (await lstat(git.path)).dev);
  if (young.length) await runGit(git.gitDir, ["update-index", "-z", "--index-info"], git.options({ input: young.map((entry) => `${entry.mode} ${entry.oid}\t${entry.path}\0`).join("") }));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const [bytes, { mtimeMs }] = await Promise.all([readFile(own), lstat(own)]);
  await rename(own, join(folder, name));
  written.set(name, { hash: hashOf(bytes), second: Math.floor(mtimeMs / 1000) });
  if (name === KEPT_WHOLE) return;
  for (const other of written.keys()) if (other.startsWith(KEPT_COMMIT) && other !== name) {
    written.delete(other);
    await rm(join(folder, other), { force: true });
  }
}

/** The entries nothing is kept of: the file changed at `since` (s) or later,
 * is on another disk than `device`, or was left out by a sparse checkout. */
export const readAgain = (entries: readonly FileEntry[], since: number, device: number): FileEntry[] =>
  // Git keeps 32 bits of a device's number.
  entries.filter((entry) => entry.changed >= since || entry.device !== device % 2 ** 32 || entry.skip);

export interface FileEntry {
  path: string;
  mode: string;
  oid: string;
  /** The file's change time (s) as recorded; 0 when nothing is. */
  changed: number;
  /** The number of the disk it was on; 0 when nothing is recorded. */
  device: number;
  /** Marked as left out by a sparse checkout. */
  skip: boolean;
}

interface ParsedIndex {
  entries: FileEntry[];
  /** Where each entry begins, and where the last one ends. */
  starts: number[];
  oidBytes: number;
}

/** An index Hattera's git wrote (git's index-format, version 2 or 3). Null
 * when the file is something else, or a name is not UTF-8. */
export function parseIndex(index: Buffer): ParsedIndex | null {
  if (index.length < 12 || index.toString("latin1", 0, 4) !== "DIRC" || ![2, 3].includes(index.readUInt32BE(4))) return null;
  const count = index.readUInt32BE(8);
  return walk(index, count, 20) ?? walk(index, count, 32);
}
export const indexFile = (index: Buffer): FileEntry[] | null => parseIndex(index)?.entries ?? null;
function walk(index: Buffer, count: number, oidBytes: number): ParsedIndex | null {
  const entries: FileEntry[] = [];
  const starts: number[] = [];
  let at = 12;
  for (let entry = 0; entry < count; entry += 1) {
    starts.push(at);
    const flagsAt = at + 40 + oidBytes;
    if (flagsAt + 2 > index.length) return null;
    const flags = index.readUInt16BE(flagsAt);
    const nameAt = flagsAt + (flags & 0x4000 ? 4 : 2);
    const end = index.indexOf(0, nameAt);
    // The name's length is given too, up to 4095: a wrong oid size shows.
    if (end === -1 || Math.min(end - nameAt, 0xfff) !== (flags & 0xfff)) return null;
    const path = index.toString("utf8", nameAt, end);
    if (path.includes("\ufffd")) return null;
    entries.push({ path, mode: index.readUInt32BE(at + 24).toString(8).padStart(6, "0"), oid: index.toString("hex", at + 40, flagsAt), changed: index.readUInt32BE(at), device: index.readUInt32BE(at + 16),
      skip: (flags & 0x4000) !== 0 && (index.readUInt16BE(flagsAt + 2) & 0x4000) !== 0 });
    // Padded with NULs to a multiple of 8, at least one.
    at += Math.floor((end - at) / 8) * 8 + 8;
  }
  return { entries, starts: [...starts, at], oidBytes };
}
