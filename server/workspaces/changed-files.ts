// The files a check command's `{changed}` argument stands for (invariant 13):
// read from git, never from a model.
//
// - Each file is an argument of its own, relative to the command's folder,
//   with `./` in front, so a file name can never be read as an option.
// - A deleted file, a submodule and a file outside the command's folder are
//   left out, and named as left out.
// - A list too long for one command line is split over several runs of the
//   command. Nothing is ever dropped to make it fit.
import { CHANGED_FILES_ARG } from "../../shared/projects.ts";
import { runGit } from "./git.ts";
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
  /** Whether there is a file to hand over: false when it was deleted, and
   * for a submodule. */
  present: boolean;
}

/** What one command line may hold, in bytes, all arguments together. On
 * POSIX, under the 128 KiB Linux allows a single argument, since a package
 * script joins its arguments into one shell string; on Windows, under the
 * 8,191 characters a `.cmd` shim takes. */
export const maxCommandBytes = (platform: NodeJS.Platform = process.platform): number => (platform === "win32" ? 7_000 : 96 * 1024);

const SUBMODULE_MODE = "160000";

/** `git diff-tree -r --raw --no-renames -z`: a `:oldmode newmode old new X`
 * field and a path field per file. */
export function parseRawDiff(output: string): ChangedFile[] {
  const fields = output.split("\0");
  const files: ChangedFile[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , , status] = fields[at]!.split(" ");
    files.push({ path: fields[at + 1]!, present: status !== "D" && mode !== SUBMODULE_MODE });
  }
  return files;
}

/** The files that changed over the range, in the worktree at `path`. */
export async function changedFiles(path: string, range: ChangedRange): Promise<ChangedFile[]> {
  const commits = range.from === null ? ["--root", range.to] : [range.from, range.to];
  return parseRawDiff(await runGit(worktreeAdminDir(path), ["diff-tree", "-r", "--raw", "--no-renames", "--no-commit-id", "-z", ...commits], { cwd: path, workTree: path }));
}

/** The files a try hands a command that runs in `cwdRel`: those of the
 * latest commit, from `head` back along first parents (a merge counts as all
 * it brought in), that has one for it. A file gone by `head` is not there to
 * hand over. With none in `limit` commits, `commit` is null and the files
 * are the newest commit's, for the record of what was left out. */
export async function latestChangeFor(path: string, head: string, cwdRel: string, limit: number): Promise<{ commit: string | null; files: ChangedFile[] }> {
  const listed = await runGit(worktreeAdminDir(path), ["rev-list", "--first-parent", "--parents", "-n", String(limit), head], { cwd: path, workTree: path });
  let newest: ChangedFile[] | null = null;
  for (const line of listed.trim().split("\n")) {
    const [commit, parent] = line.split(" ");
    let files = await changedFiles(path, { from: parent ?? null, to: commit! });
    newest ??= files;
    if (changedArguments(files, cwdRel).args.length === 0) continue;
    if (commit !== head) {
      const gone = new Set((await changedFiles(path, { from: commit!, to: head })).filter((file) => !file.present).map((file) => file.path));
      files = files.map((file) => (gone.has(file.path) ? { ...file, present: false } : file));
      if (changedArguments(files, cwdRel).args.length === 0) continue;
    }
    return { commit: commit!, files };
  }
  return { commit: null, files: newest ?? [] };
}

/** The arguments for a command that runs in `cwdRel` (`""` for the root),
 * and the changed files it is not given. */
export function changedArguments(files: readonly ChangedFile[], cwdRel: string): { args: string[]; skipped: string[] } {
  const folder = cwdRel === "" ? "" : `${cwdRel}/`;
  const args: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (file.present && file.path.startsWith(folder)) args.push(`./${file.path.slice(folder.length)}`);
    else skipped.push(file.path);
  }
  return { args, skipped };
}

/** The command lines that together hand every file over, each within
 * `maxBytes` (a file too long for any line gets one of its own). No files,
 * no command line. */
export function expandChanged(cmd: readonly string[], files: readonly string[], maxBytes: number = maxCommandBytes()): string[][] {
  const at = cmd.indexOf(CHANGED_FILES_ARG);
  const size = (arg: string) => Buffer.byteLength(arg, "utf8") + 1;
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
