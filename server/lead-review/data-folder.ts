// Hattera's data folder, protected by where a path really lands (A3).
//
// The above-level text rule (hard-stops.ts ABOVE_LEVEL_TEXT) stops a request
// that names `.hattera`. Text alone misses a path that reaches the data
// folder without naming it: a symlink (also one whose target does not exist
// yet), a `..` from a working folder inside or beside it, a `cd` into a
// link. This module says where each path a request names lands on disk, and
// the hard stop adds an above-level stop when it lands in a data folder.
// It only ever adds stops; it never lets through what a text rule stops.
//
// Resolution (resolvePhysical): the path is walked one component at a time
// with lstat, from its root. A symlink is read with readlink and its target
// walked in its place (at most MAX_LINKS of them). `..` steps to the parent
// of the folder reached so far, which is already physical. A component that
// does not exist (ENOENT) and everything after it are taken as named: a file
// about to be made, or a dangling link's target; a `..` after one is
// refused, since `missing/..` is not something a shell or a write can rely
// on. Any other error (no permission, a file where a folder should be, a
// loop) is unknown, and unknown is a stop.
//
// The requester's own desk (its bot workspace and its threads' folders,
// server/workspace.ts) lives in the data folder by design; a path that lands
// there is not a data-folder stop. Where it lands is still decided after
// every link is followed, so a link in a desk that leads out of it is a
// stop, and the text rules read the request as they always did.
import { lstatSync, readlinkSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, relative } from "node:path";

/** The file system calls resolution makes; tests pass their own. */
export interface ResolveFs {
  lstat(path: string): Pick<Stats, "isSymbolicLink" | "isDirectory">;
  readlink(path: string): string;
}

const realFs: ResolveFs = { lstat: (path) => lstatSync(path), readlink: (path) => readlinkSync(path) };

/** More links than any real path follows: a loop, or an attempt to hide. */
const MAX_LINKS = 40;

export type Resolved = { path: string } | { unknown: string };

const parts = (path: string) => path.split(/[\\/]+/).filter(Boolean);
const errorCode = (error: unknown) => (error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "error");

/** Where an absolute path lands on disk, every symlink followed; or why
 * that cannot be told. */
export function resolvePhysical(path: string, fs: ResolveFs = realFs): Resolved {
  if (!isAbsolute(path)) return { unknown: "a relative path with no folder to start from" };
  if (path.includes("\0")) return { unknown: "a NUL in the path" };
  let current = parse(path).root;
  let pending = parts(path.slice(current.length));
  let missing = false;
  let links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      if (missing) return { unknown: "`..` after a folder that does not exist" };
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (missing) {
      current = next;
      continue;
    }
    let stat: Pick<Stats, "isSymbolicLink" | "isDirectory">;
    try {
      stat = fs.lstat(next);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return { unknown: `${errorCode(error)} at ${next}` };
      missing = true;
      current = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (++links > MAX_LINKS) return { unknown: `more than ${MAX_LINKS} links` };
      let target: string;
      try {
        target = fs.readlink(next);
      } catch (error) {
        return { unknown: `${errorCode(error)} reading the link ${next}` };
      }
      // The target replaces the link: from its root when absolute, from the
      // link's own folder when relative.
      if (isAbsolute(target)) current = parse(target).root;
      pending = [...parts(isAbsolute(target) ? target.slice(parse(target).root.length) : target), ...pending];
      continue;
    }
    if (pending.length && !stat.isDirectory()) return { unknown: `${next} is not a folder` };
    current = next;
  }
  return { path: current };
}

/** Whether `path` is `folder` or inside it. On macOS and Windows file names
 * compare without case, as their usual volumes do. */
function within(folder: string, path: string, platform: NodeJS.Platform): boolean {
  const fold = (text: string) => (platform === "darwin" || platform === "win32" ? text.toLowerCase() : text).normalize("NFC");
  const rel = relative(fold(folder), fold(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export type Place = "protected" | "free" | "unknown";

export interface DataFolderGuard {
  /** Where an absolute path lands: in a data folder outside the
   * requester's desk, elsewhere, or somewhere that cannot be told. */
  place(path: string): Place;
}

export interface GuardOptions {
  /** Hattera's data folders: the one this server uses, and the product's
   * default ones in the home folder. */
  dataFolders: readonly string[];
  /** The requester's own desk folders, inside a data folder by design. */
  desks?: readonly string[];
  fs?: ResolveFs;
  platform?: NodeJS.Platform;
}

export function dataFolderGuard(options: GuardOptions): DataFolderGuard {
  const fs = options.fs ?? realFs;
  const platform = options.platform ?? process.platform;
  // A folder that cannot be resolved is compared as named; one that does
  // not exist resolves to its own name.
  const physical = (folder: string) => {
    const found = resolvePhysical(folder, fs);
    return "path" in found ? [found.path, folder] : [folder];
  };
  const data = options.dataFolders.filter(isAbsolute).flatMap(physical);
  const desks = (options.desks ?? []).filter(isAbsolute).flatMap(physical);
  return {
    place(path) {
      const found = resolvePhysical(path, fs);
      if ("unknown" in found) return "unknown";
      if (!data.some((folder) => within(folder, found.path, platform))) return "free";
      return desks.some((desk) => within(desk, found.path, platform)) ? "free" : "protected";
    },
  };
}

// ── a shell command's paths ──────────────────────────────────────────────

/** Anything that makes a command's paths unknowable from its text: an
 * expansion, a glob, a home folder, code run from a string, git told to
 * work on another repository. */
const UNKNOWABLE: RegExp[] = [
  /[$`*?[\]{}]/,
  /(?:^|[\s=:;&|(])~/,
  /\b(?:eval|exec|source)\b/,
  /\b(?:ba|z|da|k|c|tc|fi)?sh\s+-\w*c\b/,
  /\bgit\b[^;&|]*\s(?:-C\b|--git-dir\b|--work-tree\b|--exec-path\b)/,
  /\bxargs\b/,
];

const OPERATOR = /[\s;&|()<>]/;

/** Shell words, quotes taken off; null when the quoting does not close. An
 * operator (`;`, `&`, `|`, `(`, `)`, `<`, `>`) or a line break ends a word. */
export function shellWords(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      started = true;
    } else if (OPERATOR.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

export type CommandPlace = { place: Place; why: string };

/** `word` read from `base`, left unnormalised: resolvePhysical takes each
 * `..` after the links before it are followed (`link/..` is the parent of
 * the link's target, not `.`). */
const from = (base: string, word: string) => `${base.replace(/[\\/]+$/, "")}/${word}`;

/** Where a shell command's paths land. Every word is read as a path (most
 * name nothing on disk and land beside the folder they are read from), and
 * so is what follows a word's first `=` (`--file=x`, `VAR=x`). A relative
 * word is read from the command's folder and from every folder a `cd` or
 * `pushd` in it moves to, since a pipe or a subshell may or may not keep the
 * move. A command whose paths cannot be told from its text is judged by its
 * folder alone. */
export function placeCommand(command: string, cwd: string | undefined, guard: DataFolderGuard): CommandPlace {
  const folder = cwd && isAbsolute(cwd) ? guard.place(cwd) : null;
  if (folder === "protected") return { place: "protected", why: "runs in Hattera's data folder" };
  if (folder === "unknown") return { place: "unknown", why: "its working folder cannot be resolved" };
  const words = UNKNOWABLE.some((pattern) => pattern.test(command)) ? null : shellWords(command);
  if (!words) return { place: "free", why: "its paths cannot be told from its text; judged by its folder" };
  const bases = cwd && isAbsolute(cwd) ? [cwd] : [];
  const check = (word: string): CommandPlace | null => {
    const targets = isAbsolute(word) ? [word] : bases.map((base) => from(base, word));
    for (const target of targets) {
      const place = guard.place(target);
      if (place !== "free") return { place, why: place === "protected" ? `${word} lands in Hattera's data folder` : `where ${word} lands cannot be told` };
    }
    return null;
  };
  for (const [index, word] of words.entries()) {
    if (word === "popd") return { place: "unknown", why: "popd moves to a folder the command does not name" };
    if (word === "cd" || word === "pushd") {
      const to = words[index + 1];
      if (to === undefined || to === "-" || to.startsWith("-")) return { place: "unknown", why: `${word} moves to a folder the command does not name` };
      const moved = isAbsolute(to) ? [to] : bases.map((base) => from(base, to));
      bases.push(...moved);
    }
    for (const part of word.includes("=") ? [word, word.slice(word.indexOf("=") + 1)] : [word]) {
      if (!part) continue;
      const found = check(part);
      if (found) return found;
    }
  }
  return { place: "free", why: "every path lands outside Hattera's data folder" };
}
