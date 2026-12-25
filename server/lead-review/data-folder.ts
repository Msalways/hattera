// Hattera's protected places, decided by where a path really lands (A3).
//
// The above-level text rule (hard-stops.ts ABOVE_LEVEL_TEXT) stops a request
// that names `.hattera`. Text alone misses a path that reaches a protected
// place without naming it: a symlink (also one whose target does not exist
// yet), a `..` from a folder beside it, a `cd` into a link, a firmlink alias
// (`/System/Volumes/Data/...`), a different case. This module says where
// each path a request names lands, and the hard stop adds an above-level
// stop when it lands somewhere protected. It only ever adds stops.
//
// Protected places, most specific first:
// - git folders: each registered project's git folder (whatever its name,
//   `.pgit` too) and each Hattera worktree's `.git` file. Writing there
//   changes what git runs, also for the owner. Protected even inside the
//   requester's own workspace.
// - the requester's own workspace: free. Only the workspace of its own live
//   delegated run, or its own chat's worktree, from the stored records.
// - the requester's own desk (its bot workspace and its threads' folders,
//   server/workspace.ts): free, though it lives in the data folder. A file
//   there with more than one name (a hard link) is protected: it may be
//   another name of a data file.
// - the worktree roots: every other run's worktree and review checkout, and
//   git's empty hooks setting of Hattera's own merges.
// - the data folders: Hattera's settings, keys and database.
//
// Where a path lands (resolvePhysical): it is walked one component at a
// time with lstat, from its root. A symlink is read with readlink and its
// target walked in its place (at most MAX_LINKS). `..` steps to the parent
// of the folder reached so far, which is already physical. A component that
// does not exist (ENOENT) and everything after it are taken as named: a
// file about to be made, or a dangling link's target; a `..` after one is
// refused. A name longer than its folder allows (ENAMETOOLONG for the name
// itself, nameTooLong) is one too: nothing has it, and nothing can be made
// with it. Any other error (no permission, a file where a folder should be,
// a path too long as a whole) is unknown, and unknown is a stop.
//
// Inside is decided by identity (device and inode), not by text: each
// existing folder on the way is compared with the protected places' own
// folders. A firmlink, a bind mount, a different case or Unicode form all
// land on the same folder. Only a place that does not exist yet is compared
// by its name. A volume that gives its files no identity makes every path
// through it unknown.
//
// What it protects: the paths a request names, as the request names them,
// against the places above, when the lead review reads an approval request
// (Approve for me). It is a narrowing of what a lead may approve on the
// owner's behalf, not a boundary: there is no OS sandbox around engine runs
// today, so nothing here stops what the engine does without asking.
//
// What stays open (the residual risk):
// - a variable assembled in an ordinary folder (`D=/x/.hatt; cat ${D}era`,
//   `$'\x2f'`): an unknown word stops only in a sensitive folder, after a
//   lost move, or with no folder from the engine;
// - tools that make links or files from content (`git apply`, `tar x`,
//   `unzip`, `ln` from a script) and anything a script or a program runs
//   (`node x.js`, a test, a build);
// - the time between the check and the act: a link swapped in, a hard link
//   made before the check (seen only by a write's link count), a mount made
//   later;
// - links below an expansion's literal folder, and any shell construct not
//   modelled here (functions, aliases, here-strings, process tricks the
//   opaque rules in hard-stops.ts do not name).
// The fix is an OS sandbox around engine runs: rnd/engine-sandbox-plan.md
// (planned).
import { lstatSync, opendirSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { movedTo } from "./line-folders.ts";
import { posix, win32 } from "node:path";

/** The file system calls resolution makes; tests pass their own. */
export interface ResolveFs {
  lstat(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean; dev: number | bigint; ino: number | bigint; nlink: number | bigint };
  readlink(path: string): string;
  /** At most `limit` + 1 names of a folder, so a caller can tell a folder
   * over the limit without reading all of it. */
  readdir?(path: string, limit: number): string[];
}

function boundedReaddir(path: string, limit: number): string[] {
  const names: string[] = [];
  const dir = opendirSync(path);
  try {
    for (let entry = dir.readSync(); entry && names.length <= limit; entry = dir.readSync()) names.push(entry.name);
  } finally {
    dir.closeSync();
  }
  return names;
}

// bigint: a file id above 2^53 is rounded as a number, and two folders share it
export const realFs: ResolveFs = { lstat: (path) => lstatSync(path, { bigint: true }), readlink: (path) => readlinkSync(path), readdir: boundedReaddir };

/** More links than any real path follows: a loop, or an attempt to hide. */
const MAX_LINKS = 40;

type Paths = typeof posix;
const pathsFor = (platform: NodeJS.Platform): Paths => (platform === "win32" ? win32 : posix);
/** Components of a path: on POSIX only `/` separates (a `\` is part of a
 * name), on Windows both do. */
const partsOf = (path: string, platform: NodeJS.Platform) => path.split(platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean);
/** Where an absolute path starts in `text`, or -1: on Windows also a drive
 * (`-oC:\x`, not the `s:` of `https://x`) or a `\`. */
const rootIn = (text: string, platform: NodeJS.Platform) => (platform === "win32" ? text.search(/[A-Za-z]:(?:\\|\/(?!\/))|[\\/]/) : text.indexOf("/"));
/** The items of a list of paths. On Windows a `;` parts them too, and the `:`
 * of a drive (`/bin:C:\x`) does not. */
const listItems = (text: string, platform: NodeJS.Platform) => text.split(platform === "win32" ? /;|(?<!(?:^|[:;])[A-Za-z]):|:(?![\\/])/ : ":");
const errorCode = (error: unknown) => (error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "error");
/** null when the volume gives no identity (0 for every file). */
const idOf = (stat: { dev: number | bigint; ino: number | bigint }) => (stat.ino ? `${stat.dev}:${stat.ino}` : null);
const NO_ID = "no identity on this volume at";

export interface Landed {
  /** The physical path: existing part with every link followed, then the
   * part that does not exist yet, as named. */
  path: string;
  /** Identity of each existing folder on the way, the root first, the path
   * itself last when it exists. */
  ids: string[];
  /** The path exists. */
  exists: boolean;
  /** It exists and is not a folder. */
  file: boolean;
  /** Its link count, when it exists. */
  nlink: number;
}

export type Resolved = Landed | { unknown: string };

/** The system refused `path`, right below the existing `folder`, as too
 * long: whether for the last name in it, and not for its whole length.
 *
 * A name too long for its folder names nothing there, now or later, so it
 * is as absent as any name not there. A path too long as a whole may name a
 * file that a shorter one (from a folder nearer to it) reaches. The limits
 * differ by system and by file system, so the system is asked: when it
 * takes a path to the same folder of the same length (`folder/././.`), the
 * length was not what it refused. Windows takes such a path apart before it
 * looks, so there it is never told apart. */
function nameTooLong(folder: string, path: string, fs: ResolveFs, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  const missing = Buffer.byteLength(path) - Buffer.byteLength(folder);
  try {
    fs.lstat(folder + "/.".repeat(Math.ceil(missing / 2)));
    return true;
  } catch {
    return false;
  }
}

/** Where an absolute path lands on disk, every symlink followed; or why
 * that cannot be told. */
export function resolvePhysical(path: string, fs: ResolveFs = realFs, platform: NodeJS.Platform = process.platform): Resolved {
  const p = pathsFor(platform);
  if (!p.isAbsolute(path)) return { unknown: "a relative path with no folder to start from" };
  if (path.includes("\0")) return { unknown: "a NUL in the path" };
  const start = (absolute: string): { stack: Array<{ path: string; id: string }>; pending: string[] } | { unknown: string } => {
    const root = p.parse(absolute).root;
    try {
      const id = idOf(fs.lstat(root));
      return id === null ? { unknown: `${NO_ID} ${root}` } : { stack: [{ path: root, id }], pending: partsOf(absolute.slice(root.length), platform) };
    } catch (error) {
      return { unknown: `${errorCode(error)} at ${root}` };
    }
  };
  const first = start(path);
  if ("unknown" in first) return first;
  let { stack, pending } = first;
  const missing: string[] = [];
  let last: { nlink: number; directory: boolean } | null = null;
  let links = 0;
  const here = () => p.join(stack[stack.length - 1].path, ...missing);
  while (pending.length) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      if (missing.length) return { unknown: "`..` after a folder that does not exist" };
      if (stack.length > 1) stack.pop();
      last = null;
      continue;
    }
    if (missing.length) {
      missing.push(part);
      continue;
    }
    const next = p.join(stack[stack.length - 1].path, part);
    let stat: ReturnType<ResolveFs["lstat"]>;
    try {
      stat = fs.lstat(next);
    } catch (error) {
      if (errorCode(error) !== "ENOENT" && !(errorCode(error) === "ENAMETOOLONG" && nameTooLong(stack[stack.length - 1].path, next, fs, platform))) return { unknown: `${errorCode(error)} at ${next}` };
      missing.push(part);
      last = null;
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
      if (p.isAbsolute(target)) {
        const restarted = start(target);
        if ("unknown" in restarted) return restarted;
        stack = restarted.stack;
        pending = [...restarted.pending, ...pending];
      } else {
        pending = [...partsOf(target, platform), ...pending];
      }
      last = null;
      continue;
    }
    if (pending.length && !stat.isDirectory()) return { unknown: `${next} is not a folder` };
    const id = idOf(stat);
    if (id === null) return { unknown: `${NO_ID} ${next}` };
    stack.push({ path: next, id });
    last = { nlink: Number(stat.nlink), directory: stat.isDirectory() };
  }
  const exists = missing.length === 0;
  return { path: here(), ids: stack.map((entry) => entry.id), exists, file: exists && last !== null && !last.directory, nlink: exists && last ? last.nlink : 0 };
}

export type Place = "protected" | "free" | "unknown";
type Kind = "git" | "own" | "desk" | "root" | "data";
/** At the same folder, the stricter kind decides first. */
const PRECEDENCE: Kind[] = ["git", "own", "desk", "root", "data"];
/** Folder names git keeps a repository in: a path through one, outside the
 * requester's own workspace, is protected even when no record names it (an
 * unregistered clone's hooks run for whoever uses it next). */
const GIT_FOLDER_NAMES = new Set([".git", ".pgit"]);
/** A path through a folder named `.git`, `.pgit` or `<name>.git` (a bare
 * repository), or ending at a `.git` or `.pgit` (a worktree's `.git` file). */
const inGitFolder = (parts: string[]) => parts.some((part, index) => GIT_FOLDER_NAMES.has(part) || (index < parts.length - 1 && part.length > 4 && part.endsWith(".git")));

export interface GuardOptions {
  /** Hattera's data folders: the one this server uses, and the product's
   * default ones in the home folder. */
  dataFolders: readonly string[];
  /** The requester's own desk folders, inside a data folder by design. */
  desks?: readonly string[];
  /** Where Hattera's worktrees live (root.ts): new ones and older ones. */
  worktreeRoots?: readonly string[];
  /** The requester's own workspaces, from the stored records. */
  ownWorkspaces?: readonly string[];
  /** Registered projects' git folders and worktrees' `.git` files. */
  gitPlaces?: readonly string[];
  /** Set when the places could not be read: every path is unknown. */
  unavailable?: string;
  home?: string;
  fs?: ResolveFs;
  platform?: NodeJS.Platform;
}

export interface PlaceOptions {
  /** A recursive read or copy: a path that holds a data folder or a
   * worktree root is protected too. */
  contains?: boolean;
  /** A write: an existing file with more than one name (a hard link, maybe
   * to a data file) is protected wherever it is. */
  write?: boolean;
}

export interface DataFolderGuard {
  /** Where an absolute path lands. */
  place(path: string, options?: PlaceOptions): Place;
  /** The folder is one where an unknowable path must stop: a data folder,
   * a desk, a worktree root (the requester's own workspace too), or one
   * that cannot be resolved. */
  sensitive(folder: string): boolean;
  /** At most `limit` + 1 names in a folder (resolved on disk), or null when
   * they cannot be read. */
  list(folder: string, limit: number): string[] | null;
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

interface Prepared {
  kind: Kind;
  /** Physical name, for a place that does not exist yet. */
  name: string;
  /** Where it is cannot be told, so nor can what holds it. */
  unresolved?: true;
  /** Its own identity, when it exists. */
  id: string | null;
  /** Identities of its existing folders on the way, itself included. */
  chain: Set<string>;
}

export function dataFolderGuard(options: GuardOptions): DataFolderGuard {
  const fs = options.fs ?? realFs;
  const platform = options.platform ?? process.platform;
  const p = pathsFor(platform);
  const home = options.home ?? homedir();
  const fold = (text: string) => (platform === "darwin" || platform === "win32" ? text.toLowerCase() : text).normalize("NFC");
  const depthOf = (path: string) => partsOf(path, platform).length;
  const lexicallyWithin = (folder: string, path: string) => {
    const rel = p.relative(fold(folder), fold(path));
    return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
  };
  const prepare = (kind: Kind, folders: readonly string[] = []): Prepared[] => folders.filter((folder) => p.isAbsolute(folder)).map((folder) => {
    const found = resolvePhysical(folder, fs, platform);
    if ("unknown" in found) return { kind, name: folder, unresolved: true as const, id: null, chain: new Set<string>() };
    return { kind, name: found.path, id: found.exists ? found.ids[found.ids.length - 1] : null, chain: new Set(found.ids) };
  });
  const places = [
    ...prepare("git", options.gitPlaces), ...prepare("own", options.ownWorkspaces), ...prepare("desk", options.desks),
    ...prepare("root", options.worktreeRoots), ...prepare("data", options.dataFolders),
  ];

  /** The most specific place a landed path is in, or null. */
  function locate(landed: Landed): Prepared | null {
    let best: { place: Prepared; depth: number } | null = null;
    for (const place of places) {
      let depth = -1;
      if (place.id) depth = landed.ids.lastIndexOf(place.id);
      else if (lexicallyWithin(place.name, landed.path)) depth = depthOf(place.name);
      if (depth < 0) continue;
      if (!best || depth > best.depth || (depth === best.depth && PRECEDENCE.indexOf(place.kind) < PRECEDENCE.indexOf(best.place.kind))) best = { place, depth };
    }
    return best?.place ?? null;
  }

  /** It holds a data folder or a worktree root. */
  function holdsProtected(landed: Landed): boolean {
    return places.some((place) => (place.kind === "data" || place.kind === "root") && (
      (landed.exists && place.chain.has(landed.ids[landed.ids.length - 1])) || lexicallyWithin(landed.path, place.name)));
  }

  return {
    home,
    platform,
    list(folder, limit) {
      if (options.unavailable || !fs.readdir) return null;
      const found = resolvePhysical(folder, fs, platform);
      if ("unknown" in found) return null;
      // Nothing is below a name that does not exist, or below a file.
      if (!found.exists || found.file) return [];
      try {
        return fs.readdir(found.path, limit);
      } catch {
        return null;
      }
    },
    place(path, placeOptions = {}) {
      if (options.unavailable) return "unknown";
      const found = resolvePhysical(path, fs, platform);
      if ("unknown" in found) return "unknown";
      if (placeOptions.contains && holdsProtected(found)) return "protected";
      const where = locate(found);
      if (where && where.kind !== "own" && where.kind !== "desk") return "protected";
      if (where?.kind !== "own" && inGitFolder(partsOf(found.path, platform))) return "protected";
      const linked = found.file && found.nlink > 1;
      if (linked && (placeOptions.write || where?.kind === "desk")) return "protected";
      if (placeOptions.contains && places.some((place) => place.unresolved && (place.kind === "data" || place.kind === "root"))) return "unknown";
      return "free";
    },
    sensitive(folder) {
      if (options.unavailable) return true;
      const found = resolvePhysical(folder, fs, platform);
      if ("unknown" in found) return true;
      return locate(found) !== null;
    },
  };
}

// ── a shell command's paths ──────────────────────────────────────────────

export type ShellToken =
  | { type: "op"; value: string }
  | {
    type: "word";
    /** The word with its quotes taken off. */
    value: string;
    /** Index in `value` of the first character the shell would expand (an
     * unquoted `$`, backtick, glob or brace, or a `$`/backtick in double
     * quotes); -1 when none. */
    expands: number;
    /** Indexes in `value` of every character the shell would expand. */
    specials: number[];
    /** It starts with an unquoted `~`. */
    tilde: boolean;
    /** Indexes in `value` of an unquoted `~` the shell expands: at the
     * start, or right after an unquoted `=` or `:` (`NAME=~/x:~/y`). */
    tildes: number[];
    /** It holds an unquoted glob character (`*`, `?`, `[`). */
    glob: boolean;
    /** It holds an unquoted brace (`{`), which expands to any text. */
    brace: boolean;
    /** Its variable or command expansions (`$`, backtick): none, only
     * inside double quotes, or at least one bare. */
    vars: "none" | "quoted" | "bare";
  };

type WordToken = Extract<ShellToken, { type: "word" }>;
const OPERATOR = /[\s;&|()<>]/;

/** A shell command as words and operators, quotes taken off and comments
 * (an unquoted `#` starting a word) dropped; null when a quote does not
 * close. */
export function shellTokens(command: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let value = "";
  let specials: number[] = [];
  let tilde = false;
  let tildes: number[] = [];
  /** The last character of `value` was neither quoted nor escaped. */
  let lastUnquoted = false;
  let glob = false;
  let brace = false;
  let vars: "none" | "quoted" | "bare" = "none";
  let started = false;
  let quote: "'" | '"' | null = null;
  const end = () => {
    if (started) tokens.push({ type: "word", value, expands: specials[0] ?? -1, specials, tilde, tildes, glob, brace, vars });
    value = "";
    specials = [];
    tilde = false;
    tildes = [];
    glob = false;
    brace = false;
    vars = "none";
    started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else {
        value += ch;
        lastUnquoted = false;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && command[i + 1] === "\n") i++;
      else if (ch === "\\" && /[$`"\\]/.test(command[i + 1] ?? "")) {
        // Before any other character it stays: `"C:\data"`.
        value += command[++i];
        lastUnquoted = false;
      } else {
        if (ch === "$" || ch === "`") {
          specials.push(value.length);
          if (vars === "none") vars = "quoted";
        }
        value += ch;
        lastUnquoted = false;
      }
      continue;
    }
    if (!started && ch === "#") {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 === command.length) {
      // The shell drops one with nothing after it.
    } else if (ch === "\\" && command[i + 1] === "\n") {
      // The shell joins the two lines before it reads words.
      i++;
    } else if (ch === "\\" && i + 1 < command.length) {
      value += command[++i];
      lastUnquoted = false;
      started = true;
    } else if (OPERATOR.test(ch)) {
      end();
      if (!/\s/.test(ch) || ch === "\n") tokens.push({ type: "op", value: ch });
    } else {
      if (!started && ch === "~") tilde = true;
      if (ch === "~" && (!started || (lastUnquoted && /[=:]$/.test(value)))) tildes.push(value.length);
      // `$'...'` has escapes of its own: where it ends is not read here.
      if (ch === "$" && command[i + 1] === "'") return null;
      if ("$`*?[{".includes(ch)) specials.push(value.length);
      if (ch === "$" || ch === "`") vars = "bare";
      else if ("*?[".includes(ch)) glob = true;
      else if (ch === "{") brace = true;
      value += ch;
      lastUnquoted = true;
      started = true;
    }
  }
  if (quote) return null;
  end();
  return tokens;
}

/** A command's text as its lines are read: a `\\` before a newline joins two
 * of them, also inside a word, and any other newline ends a command as `;`
 * does, also in quotes, where a program may run the text. For rules that look
 * for text. */
export function asReadLines(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (command[++i] !== "\n") out += ch + (command[i] ?? "");
    } else if (!quote && ch === "#" && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
      // A comment runs to the newline whatever stands before that.
      const end = command.indexOf("\n", i);
      out += command.slice(i, end < 0 ? undefined : end);
      i = (end < 0 ? command.length : end) - 1;
    } else {
      if (ch === quote) quote = null;
      else if (!quote && (ch === "'" || ch === '"')) quote = ch;
      out += ch === "\n" ? ";\n" : ch;
    }
  }
  return out;
}

/** Shell words, quotes taken off; null when a quote does not close. */
export function shellWords(command: string): string[] | null {
  const tokens = shellTokens(command);
  return tokens ? tokens.flatMap((token) => (token.type === "word" ? [token.value] : [])) : null;
}

/** The only commands for which a path that holds a protected folder is not
 * protected: they do not read or copy a folder's contents (`ls` only
 * without `-R`). Every other command may (`diff -r`, `mdfind -onlyin`,
 * `pax`, `cpio`, `git add -A`, a script), so for it a path that holds a data
 * folder or a worktree root is protected, and so is its working folder. */
export const NON_RECURSIVE_COMMANDS: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "pwd", "stat", "test", "[", "ls", "file", "realpath", "readlink", "basename", "dirname"]);
/** Commands that touch no path of their own: the working folder rule is
 * skipped for them (they run from home without reading it), though each of
 * their words is still placed. `printf` only without a `>` redirect, and
 * `command` only as `command -v` or `-V`. */
export const NO_PATH_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf", "true", "false", "date", "whoami", "id", "uname", "hostname", "sleep", "seq", "expr", "which", "type", "command -v"]);
/** Words that come before a segment's command without being it. */
export const PREFIX_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "builtin", "nohup", "{", "}", "fi", "done"]);
const LS_RECURSIVE = /^(?:-[A-Za-z]*R[A-Za-z]*|--recursive)$/;
/** Options whose value is a message, never a path (git's). */
const MESSAGE_OPTIONS = new Set(["-m", "--message"]);
/** Commands whose arguments are text, when they write nowhere but out. */
const TEXT_COMMANDS = new Set(["echo", "printf"]);
/** Commands whose last path word is where they write. */
const COPY_COMMANDS = new Set(["cp", "mv", "install", "rsync", "ln"]);
/** Listing caps: names read from one folder, and from all folders of one
 * request. Above either, the word is unknown. */
export const GLOB_FOLDER_LIMIT = 2_000;
export const GLOB_REQUEST_LIMIT = 10_000;

export type CommandPlace = { place: Place; why: string };

/** One glob component (no `/`) as a regular expression over a name, only
 * the characters the shell would expand being special. */
export function globPattern(glob: string, specials?: ReadonlySet<number>): RegExp {
  const special = (index: number) => !specials || specials.has(index);
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && special(i)) source += ".*";
    else if (ch === "?" && special(i)) source += ".";
    else if (ch === "[" && special(i)) {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        source += "\\[";
        continue;
      }
      const inner = glob.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\");
      source += `[${inner}]`;
      i = close;
    } else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "s");
}

/** `word` read from `base`, left unnormalised: resolvePhysical takes each
 * `..` after the links before it are followed. */
const from = (base: string, word: string) => (word === "" ? base : `${base.replace(/[\\/]+$/, "")}/${word}`);

/** One component of a glob word: literal, or a pattern to list. */
type GlobPart = { literal: string } | { pattern: RegExp; dot: boolean };

/** What a word is, for placing it. */
type Read =
  | { kind: "text" }
  | { kind: "unknown" }
  | { kind: "paths"; paths: string[] }
  | { kind: "under"; folder: string }
  | { kind: "glob"; absolute: boolean; parts: GlobPart[] }
  | { kind: "unlisted" };

/** A bracket expression that holds a `[`, or begins with its `]`. */
export const ODD_CLASS = /^\[[!^]?(?:\]|[^\]]*\[)/;

const FOLDER_OPTIONS: Readonly<Record<string, RegExp>> = {
  git: /^-C()$/, env: /^(?:-C|--chdir(?:=|$))(.*)$/s, make: /^(?:-C|--directory(?:=|$))(.*)$/s, tar: /^(?:-C|--(?:directory|cd)(?:=|$))(.*)$/s,
  npm: /^(?:-C|--prefix(?:=|$))(.*)$/s, pnpm: /^(?:-C|--dir(?:=|$))(.*)$/s, yarn: /^--cwd(?:=|$)(.*)$/s,
};

/** The folder an option makes its program act in: the one it holds, `""` when
 * the next word is it, null when it is no such option. */
export function folderOption(program: string, word: string): string | null {
  const options = FOLDER_OPTIONS[/^(?:g|bsd)(?:make|tar|env)$/.test(program) ? program.replace(/^(?:g|bsd)/, "") : program];
  return options?.exec(word)?.[1] ?? null;
}

interface Segment {
  /** Its command, after assignments and prefix words; `command -v` for
   * that form. Null for assignments alone. */
  name: string | null;
  /** Token index of the command word. */
  nameAt: number;
  /** A path that holds a protected folder is protected for it. */
  recursive: boolean;
  /** It runs from its folder without reading it (NO_PATH_COMMANDS). */
  noPath: boolean;
  /** It redirects out (`>`). */
  redirects: boolean;
  /** Token indexes of the words it writes to. */
  writes: Set<number>;
}

/** Where a shell command's paths land.
 *
 * The command's folder is the one the engine reports (`cwd`). Claude Code's
 * Bash keeps a `cd` from one call to the next, so the reported folder may
 * not be where the shell is; it is the best fact there is. Without one, a
 * word that reads as a relative path (a `/`, or a leading `.`) is unknown.
 *
 * Each word:
 * - a literal word is read as a path (most name nothing and land beside the
 *   folder they are read from), and so are what follows its first `=`, each
 *   `:` item of that, and an option's attached path from its first `/`
 *   (`-o/x`); `~` at the start, or after an `=` or `:`, is home;
 * - `$HOME` and `$PWD` at its start are known;
 * - a glob with no other expansion is listed, level by level: every name
 *   matched, dot names too, `.` and `..` for a pattern starting with `.`,
 *   each match placed. Above GLOB_FOLDER_LIMIT names in a folder or
 *   GLOB_REQUEST_LIMIT in the request, it is unknown;
 * - a word with a variable, a command substitution or a brace is read by its
 *   literal folder (up to its last `/` before the expansion) as a folder
 *   whose whole contents it may reach; with no literal folder it is unknown.
 *   One exception: a variable only inside double quotes, in a word with no
 *   `/` and no leading `~` or `.`, is text when it is the value of git's
 *   `-m` or `--message`, or an argument of `echo` or `printf` in a segment
 *   that redirects nowhere (`git commit -m "costs $5"`);
 * - an unknown word stops when the command runs somewhere sensitive
 *   (guard.sensitive) or in no folder the engine gave.
 *
 * Moves: every `cd`, `pushd` or `popd` word in a segment is a move, wherever
 * it stands (after `if`, `then`, `builtin`, ...), and so is `git -C`. A move
 * to a literal folder adds it as a folder later relative words are also
 * read from (a pipe or a subshell may or may not keep it); a bare `cd` or
 * `cd --` moves home. A move to a folder that cannot be told (it expands,
 * `cd -`, `popd`, a bare `pushd`) loses the folder: every later relative
 * word is unknown, and every later command not in NO_PATH_COMMANDS is
 * unknown wherever it runs.
 *
 * For every command but NON_RECURSIVE_COMMANDS and NO_PATH_COMMANDS, a
 * path, and the folder it runs in or moves to, that holds a data folder or a
 * worktree root is protected. A write (the target of `>`, of `cp`, `mv`,
 * `install`, `rsync`, `ln`, every file `tee` names, `dd of=`) to a file
 * with more than one name is protected. */
export function placeCommand(command: string, cwd: string | undefined, guard: DataFolderGuard): CommandPlace {
  const p = pathsFor(guard.platform);
  const known = cwd !== undefined && p.isAbsolute(cwd);
  if (known) {
    const folder = guard.place(cwd);
    if (folder === "protected") return { place: "protected", why: "runs in a protected folder" };
    if (folder === "unknown") return { place: "unknown", why: "its working folder cannot be resolved" };
  }
  const sensitive = !known || guard.sensitive(cwd);
  const tokens = shellTokens(command);
  if (!tokens) return sensitive ? { place: "unknown", why: "a quote that does not close" } : { place: "free", why: "a quote that does not close; judged by its folder" };

  // The segments: each one's command, whether it may read whole folders,
  // whether it redirects out, and which of its words it writes to.
  const segments: Segment[] = [];
  const segmentOf: number[] = [];
  {
    let words: number[] = [];
    let redirects = false;
    const close = () => {
      let at = 0;
      while (at < words.length) {
        const value = (tokens[words[at]] as WordToken).value;
        if (/^[A-Za-z_]\w*=/.test(value) || PREFIX_WORDS.has(value)) at += 1;
        else break;
      }
      const nameAt = at < words.length ? words[at] : -1;
      let name = nameAt >= 0 ? p.basename((tokens[nameAt] as WordToken).value) : null;
      const args = words.slice(at + 1).map((index) => tokens[index] as WordToken);
      if (name === "command" && args[0] && (args[0].value === "-v" || args[0].value === "-V")) name = "command -v";
      const noPath = name !== null && NO_PATH_COMMANDS.has(name) && !(name === "printf" && redirects);
      const lsRecursive = args.some((token) => LS_RECURSIVE.test(token.value));
      const recursive = name !== null && !noPath && !(NON_RECURSIVE_COMMANDS.has(name) && !(name === "ls" && lsRecursive));
      const writes = new Set<number>();
      const pathArgs = words.slice(at + 1).filter((index) => !(tokens[index] as WordToken).value.startsWith("-"));
      if (name !== null && COPY_COMMANDS.has(name) && pathArgs.length >= 2) writes.add(pathArgs[pathArgs.length - 1]);
      if (name === "tee") for (const index of pathArgs) writes.add(index);
      if (name === "dd") for (const index of words) if ((tokens[index] as WordToken).value.startsWith("of=")) writes.add(index);
      segments.push({ name, nameAt, recursive, noPath, redirects, writes });
      words = [];
      redirects = false;
    };
    for (const [index, token] of tokens.entries()) {
      segmentOf[index] = segments.length;
      if (token.type === "op") {
        if (token.value === ">") redirects = true;
        else if (token.value !== "<") close();
      } else {
        words.push(index);
      }
    }
    close();
  }

  const bases: string[] = known ? [cwd] : [];
  /** A move to a folder this cannot tell. */
  let lost = false;
  /** After it, a command that touches paths ran somewhere unknown. */
  let lostCommand: string | null = null;
  let unknownWord: string | null = null;
  const listed = new Map<string, string[] | null>();
  let budget = GLOB_REQUEST_LIMIT;
  const why = (place: Place, word: string): CommandPlace =>
    ({ place, why: place === "protected" ? `${word} lands in a protected folder` : `where ${word} lands cannot be told` });

  /** The absolute paths `path` names, from every folder known now; records
   * an unknown word when it is relative and the folder is not known. */
  const targets = (path: string, word: string): string[] => {
    if (p.isAbsolute(path)) return [path];
    if (lost || (!bases.length && (/[\\/]/.test(path) || path.startsWith(".")))) unknownWord ??= word;
    return bases.map((base) => from(base, path));
  };
  const placeAll = (paths: string[], options: PlaceOptions, word: string): CommandPlace | null => {
    for (const path of paths) {
      const place = guard.place(path, options);
      if (place !== "free") return why(place, word);
    }
    return null;
  };
  /** The names of a folder, read once per request and capped. */
  const list = (folder: string): string[] | null => {
    if (listed.has(folder)) return listed.get(folder)!;
    const limit = Math.min(GLOB_FOLDER_LIMIT, budget);
    let names = limit > 0 ? guard.list(folder, limit) : null;
    if (names && names.length > limit) names = null;
    if (names) budget -= names.length;
    listed.set(folder, names);
    return names;
  };

  /** A word as the shell reads it. */
  const read = (token: WordToken, textContext: boolean): Read => {
    let value = token.value;
    let specials = token.specials;
    let tildes = token.tildes;
    const put = (at: number, cut: number, text: string) => {
      const move = (index: number) => (index >= at + cut ? index - cut + text.length : index);
      value = value.slice(0, at) + text + value.slice(at + cut);
      specials = specials.filter((index) => index < at || index >= at + cut).map(move);
      tildes = tildes.filter((index) => index < at || index >= at + cut).map(move);
    };
    if (token.tilde && value !== "~" && !value.startsWith("~/")) return { kind: "unknown" };
    // `~` at the start, or after `=` or `:`, from the last so indexes hold.
    for (const index of [...tildes].sort((a, b) => b - a)) {
      const next = value[index + 1];
      if (next === undefined || next === "/" || next === ":") put(index, 1, guard.home);
      else if (index === 0) return { kind: "unknown" };
    }
    const knownVar = /^\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?!\w))/.exec(value);
    if (specials[0] === 0 && knownVar) {
      const text = (knownVar[1] ?? knownVar[2]) === "HOME" ? guard.home : known && !lost && bases.length === 1 ? cwd : null;
      if (!text) return { kind: "unknown" };
      put(0, knownVar[0].length, text);
    }
    if (!specials.length) {
      const parts = [value];
      const eq = value.indexOf("=");
      if (eq >= 0) parts.push(...listItems(value.slice(eq + 1), guard.platform));
      const slash = rootIn(value, guard.platform);
      if (value.startsWith("-") && slash > 0) parts.push(value.slice(slash));
      return { kind: "paths", paths: parts.filter(Boolean) };
    }
    const at = new Set(specials);
    if (specials.some((index) => value[index] === "$" || value[index] === "`" || value[index] === "{")) {
      const quotedOnly = token.vars === "quoted" && !token.glob && !token.brace;
      if (textContext && quotedOnly && !/[\\/]/.test(value) && !/^[~.]/.test(value)) return { kind: "text" };
      const literal = value.slice(0, specials[0]);
      const slash = Math.max(literal.lastIndexOf("/"), guard.platform === "win32" ? literal.lastIndexOf("\\") : -1);
      return slash < 0 ? { kind: "unknown" } : { kind: "under", folder: literal.slice(0, slash + 1) };
    }
    // A glob, component by component. `[[:alpha:]]`, `[]a]`: where such a
    // class ends is not read here.
    if (value !== "[" && value !== "[[" && specials.some((index) => value[index] === "[" && ODD_CLASS.test(value.slice(index)))) return { kind: "unlisted" };
    const absolute = p.isAbsolute(value);
    const parts: GlobPart[] = [];
    // The root is where the listing starts (`C:\`), no name to look for.
    let offset = p.parse(value).root.length;
    for (const component of value.slice(offset).split(guard.platform === "win32" ? /[\\/]/ : "/")) {
      const local = new Set([...at].filter((index) => index >= offset && index < offset + component.length).map((index) => index - offset));
      if (component !== "") parts.push(local.size ? { pattern: globPattern(component, local), dot: component.startsWith(".") } : { literal: component });
      offset += component.length + 1;
    }
    return { kind: "glob", absolute, parts };
  };

  /** Every path a glob names, level by level; null when a folder on the
   * way cannot be listed within the caps. */
  const expand = (starts: string[], parts: GlobPart[]): string[] | null => {
    let paths = starts;
    for (const part of parts) {
      if ("literal" in part) {
        paths = paths.map((path) => from(path, part.literal));
        continue;
      }
      const next: string[] = [];
      for (const folder of paths) {
        const names = list(folder);
        if (names === null) return null;
        for (const name of names) if (part.pattern.test(name)) next.push(from(folder, name));
        if (part.dot) next.push(from(folder, "."), from(folder, ".."));
      }
      paths = next;
    }
    return paths;
  };

  /** Places one word; a stop, or null. */
  const placeWord = (token: WordToken, segment: Segment, textContext: boolean, write: boolean): CommandPlace | null => {
    const found = read(token, textContext);
    const options: PlaceOptions = { contains: segment.recursive, write };
    switch (found.kind) {
      case "text":
        return null;
      case "unknown":
        unknownWord ??= token.value;
        return null;
      case "paths":
        for (const path of found.paths) {
          const stop = placeAll(targets(path, token.value), options, token.value);
          if (stop) return stop;
        }
        return null;
      case "under":
        return placeAll(targets(found.folder, token.value), { contains: true, write }, token.value);
      case "unlisted":
        return { place: "unknown", why: `the names ${token.value} matches cannot be listed` };
      case "glob": {
        let starts: string[];
        if (found.absolute) starts = [p.parse(token.value).root || "/"];
        else {
          if (lost || !bases.length) unknownWord ??= token.value;
          starts = bases;
        }
        const paths = expand(starts, found.parts);
        // Written to as it stands, or not at all: not what is listed.
        if (paths === null || (write && !paths.length)) return { place: "unknown", why: `the names ${token.value} matches cannot be listed` };
        for (const path of paths) {
          const place = guard.place(path, options);
          if (place !== "free") return { place, why: place === "protected" ? `${token.value} matches ${path}, in a protected folder` : `where ${path} lands cannot be told` };
        }
        return null;
      }
    }
  };

  /** The folders a move to `folder` adds (line-folders.ts), or null. */
  const movesTo = (folder: string): string[] | null => {
    if (p.isAbsolute(folder)) return movedTo("", folder, p);
    return lost ? null : bases.flatMap((base) => movedTo(base, folder, p));
  };

  /** A move's target: the folders it adds, or null when it cannot be told. */
  const moveTarget = (index: number): string[] | null => {
    const word = tokens[index];
    const keyword = (word as WordToken).value;
    if (keyword === "popd") return null;
    let next = index + 1;
    // `cd -P`, `cd -L`, `cd -e`, `cd -@` take no value.
    while (keyword !== "git" && tokens[next]?.type === "word" && /^-[PLe@]+$/.test((tokens[next] as WordToken).value)) next += 1;
    if (keyword !== "git" && tokens[next]?.type === "word" && (tokens[next] as WordToken).value === "--") next += 1;
    const target = tokens[next]?.type === "word" ? tokens[next] as WordToken : null;
    if (!target) return keyword === "cd" ? [guard.home] : null;
    if (target.value === "-" ) return null;
    const found = read(target, false);
    if (found.kind !== "paths") return null;
    const folder = found.paths[0];
    if (folder === undefined) return null;
    return movesTo(folder);
  };

  // The folder the command runs in, for every command that may read it
  // whole.
  if (segments.some((segment) => segment.recursive)) {
    for (const base of bases) {
      const place = guard.place(base, { contains: true });
      if (place !== "free") return { place, why: place === "protected" ? "runs in a folder that holds a protected one" : "its working folder cannot be resolved" };
    }
  }
  /** Targets of a move, placed with it from the folders before it. */
  const placed = new Set<number>();
  for (const [index, token] of tokens.entries()) {
    if (token.type === "op" || placed.has(index)) continue;
    const segment = segments[segmentOf[index]];
    const previousToken = tokens[index - 1];
    const write = (previousToken?.type === "op" && previousToken.value === ">") || segment.writes.has(index);
    if (index === segment.nameAt && lost && !segment.noPath) lostCommand ??= segment.name;
    const previous = previousToken?.type === "word" ? previousToken.value : null;
    const isMessage = previous !== null && MESSAGE_OPTIONS.has(previous) && segment.name === "git";
    const isText = (segment.name !== null && TEXT_COMMANDS.has(segment.name) && !segment.redirects && !write && index > segment.nameAt) || isMessage;
    const stop = placeWord(token, segment, isText, write);
    if (stop) return stop;

    // A move, wherever it stands in the segment.
    const isMove = token.specials.length === 0 && (token.value === "cd" || token.value === "pushd" || token.value === "popd");
    const into = segment.name === null ? null : folderOption(segment.name, token.value);
    if (isMove || into !== null) {
      const moved = into !== null ? (() => {
        // Attached (`-Cdir`), or the next word.
        if (into !== "") return token.specials.length ? null : movesTo(into);
        const target = tokens[index + 1];
        if (target?.type !== "word") return null;
        const found = read(target, false);
        const folder = found.kind === "paths" ? found.paths[0] : undefined;
        return folder === undefined ? null : movesTo(folder);
      })() : token.value === "pushd" && tokens[index + 1]?.type !== "word" ? null : moveTarget(index);
      if (moved === null) {
        lost = true;
        unknownWord ??= `${token.value} to a folder it does not name`;
      } else {
        const landed = placeAll(moved, {}, token.value);
        if (landed) return landed;
        if (isMove) {
          let target = index + 1;
          while (tokens[target]?.type === "word" && /^-(?:[PLe@]+|-)$/.test((tokens[target] as WordToken).value)) target += 1;
          placed.add(target);
        }
        // A command after the move may read its new folder whole.
        if (segments.slice(segmentOf[index] + 1).some((later) => later.recursive) || segment.recursive) {
          const stop = placeAll(moved, { contains: true }, token.value);
          if (stop) return stop;
        }
        bases.push(...moved);
      }
    }
  }
  if (lostCommand !== null) return { place: "unknown", why: `${lostCommand} runs after a move to a folder that cannot be told` };
  if (unknownWord !== null && sensitive) return { place: "unknown", why: `where ${unknownWord} lands cannot be told, and it runs ${known ? "in a protected or private folder" : "in a folder the engine did not give"}` };
  return { place: "free", why: "every path lands outside the protected folders" };
}
