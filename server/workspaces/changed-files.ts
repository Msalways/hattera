// The files a check command's `{changed}` argument stands for (invariant 13):
// read from git, never from a model.
//
// - Each file is an argument of its own, relative to the command's folder,
//   with `./` in front, so a file name can never be read as an option.
// - A deleted file, a submodule, a file outside the command's folder (a
//   link that leads out of it too) and a file whose name is not UTF-8 are
//   left out, and named as left out.
// - A list too long for one command line is split over several runs of the
//   command. Nothing is ever dropped to make it fit.
import type { LeftOutFile, LeftOutReason } from "../../shared/check-state.ts";
import { CHANGED_FILES_ARG } from "../../shared/projects.ts";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { runGit, runGitBytes, type RunGitOptions } from "./git.ts";
import { worktreeAdminDir } from "./git-kind.ts";

/** Two commits: what changed is the difference between their trees. With
 * `from` null, `to` has no parent and everything in it is new. */
export interface ChangedRange {
  from: string | null;
  to: string;
}

export interface ChangedFile {
  /** Relative to the component's root, with `/`. */
  path: string;
  /** Why there is no file to hand over, or null: it was deleted, it is a
   * submodule, or its name is not UTF-8, which no argument can carry
   * (`path` then shows it as well as text can). */
  absent: Extract<LeftOutReason, "deleted" | "submodule" | "name"> | null;
  /** For a symbolic link: the file it leads to, relative to the component's
   * root, or null when it leads out of it or nowhere. */
  leadsTo?: string | null;
}

/** What one command line may hold, in bytes, all arguments together. On
 * POSIX, under the 128 KiB Linux allows a single argument, since a package
 * script joins its arguments into one shell string; on Windows, where the
 * whole command line is one string, under the 8,191 characters a `.cmd` shim
 * takes (a program started directly takes 32,767). */
export const maxCommandBytes = (platform: NodeJS.Platform = process.platform): number => (platform === "win32" ? 7_000 : 96 * 1024);

const SUBMODULE_MODE = "160000";
const LINK_MODE = "120000";
/** Reads commits as they were made: a replace ref (`git replace`), which a
 * worker can set, would put another commit in the place of one. */
const asCommitted = (path: string): RunGitOptions => ({ cwd: path, workTree: path, env: { GIT_NO_REPLACE_OBJECTS: "1" } });
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** `git diff-tree -r --raw --no-renames -z`: a `:oldmode newmode old new X`
 * field and a path field per file. In bytes, since a path may be any. */
export function parseRawDiff(output: Buffer): (Pick<ChangedFile, "path" | "absent"> & { link: boolean })[] {
  const fields: Buffer[] = [];
  for (let start = 0, end = output.indexOf(0); end !== -1; start = end + 1, end = output.indexOf(0, start)) fields.push(output.subarray(start, end));
  const files: ReturnType<typeof parseRawDiff> = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , , status] = fields[at]!.toString("latin1").split(" ");
    const name = fields[at + 1]!;
    let readable = true;
    try {
      UTF8.decode(name);
    } catch {
      readable = false;
    }
    files.push({ path: name.toString("utf8"), absent: status === "D" ? "deleted" : mode === SUBMODULE_MODE ? "submodule" : readable ? null : "name", link: mode === LINK_MODE });
  }
  return files;
}

/** Where the link at `file` leads, through any further links, as
 * ChangedFile.leadsTo has it. Read from the disk, as a command would. */
function linkTarget(root: string, file: string): string | null {
  let inside: string;
  try {
    inside = relative(realpathSync(root), realpathSync(join(root, file)));
  } catch {
    return null; // It leads nowhere.
  }
  return inside.startsWith("..") || isAbsolute(inside) ? null : inside.replaceAll("\\", "/");
}

/** The files that changed over the range, in the worktree at `path`. */
export async function changedFiles(path: string, range: ChangedRange): Promise<ChangedFile[]> {
  const commits = range.from === null ? ["--root", range.to] : [range.from, range.to];
  const raw = await runGitBytes(worktreeAdminDir(path), ["diff-tree", "-r", "--raw", "--no-renames", "--no-commit-id", "-z", ...commits], asCommitted(path));
  return parseRawDiff(raw).map(({ link, ...file }) => (link && file.absent === null ? { ...file, leadsTo: linkTarget(path, file.path) } : file));
}

/** The files a try hands a command that runs in `cwdRel`: those of the
 * latest commit, from `head` back along first parents (a merge counts as all
 * it brought in), that has one for it. Each file is taken as it
 * is at `head`, so one gone by then is not handed over. With none in `limit` commits, `commit` is null and the files
 * are the newest commit's, for the record of what was left out. */
export async function latestChangeFor(path: string, head: string, cwdRel: string, limit: number): Promise<{ commit: string | null; files: ChangedFile[] }> {
  const listed = await runGit(worktreeAdminDir(path), ["rev-list", "--first-parent", "--parents", "-n", String(limit), head], asCommitted(path));
  let newest: ChangedFile[] | null = null;
  for (const line of listed.trim().split("\n")) {
    const [commit, parent] = line.split(" ");
    let files = await changedFiles(path, { from: parent ?? null, to: commit! });
    newest ??= files;
    if (changedArguments(files, cwdRel).args.length === 0) continue;
    if (commit !== head) {
      const since = new Map((await changedFiles(path, { from: commit!, to: head })).map((file) => [file.path, file]));
      files = files.map((file) => since.get(file.path) ?? file);
      if (changedArguments(files, cwdRel).args.length === 0) continue;
    }
    return { commit: commit!, files };
  }
  return { commit: null, files: newest ?? [] };
}

/** The arguments for a command that runs in `cwdRel` (`""` for the root),
 * and the changed files it is not given, with why. */
export function changedArguments(files: readonly ChangedFile[], cwdRel: string): { args: string[]; skipped: LeftOutFile[] } {
  const folder = cwdRel === "" ? "" : `${cwdRel}/`;
  const args: string[] = [];
  const skipped: LeftOutFile[] = [];
  for (const file of files) {
    const why = file.absent
      ?? (!file.path.startsWith(folder) ? "outside" : file.leadsTo === undefined || (file.leadsTo !== null && `${file.leadsTo}/`.startsWith(folder)) ? null : "link");
    if (why === null) args.push(`./${file.path.slice(folder.length)}`);
    else skipped.push({ path: file.path, why });
  }
  return { args, skipped };
}

/** What an argument takes of a command line, at most, with the space or the
 * zero byte after it. Windows writes the arguments as one string: an
 * argument may get quotes around it, and a backslash before each quote and
 * backslash in it. */
export function argumentBytes(arg: string, platform: NodeJS.Platform = process.platform): number {
  const plain = Buffer.byteLength(arg, "utf8") + 1;
  return platform === "win32" ? plain + 2 + (arg.match(/["\\]/g)?.length ?? 0) : plain;
}

/** The command lines that together hand every file over, each within
 * `maxBytes` (a file too long for any line gets one of its own). No files,
 * no command line. */
export function expandChanged(cmd: readonly string[], files: readonly string[], maxBytes: number = maxCommandBytes(), platform: NodeJS.Platform = process.platform): string[][] {
  const at = cmd.indexOf(CHANGED_FILES_ARG);
  const size = (arg: string) => argumentBytes(arg, platform);
  const fixed = cmd.reduce((sum, arg, index) => (index === at ? sum : sum + size(arg)), 0);
  const batches: string[][] = [];
  let used = 0;
  for (const file of files) {
    if (batches.length === 0 || used + size(file) > maxBytes) {
      batches.push([]);
      used = fixed;
    }
    batches.at(-1)!.push(file);
    used += size(file);
  }
  return batches.map((batch) => [...cmd.slice(0, at), ...batch, ...cmd.slice(at + 1)]);
}
