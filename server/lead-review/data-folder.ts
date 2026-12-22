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
// refused. Any other error (no permission, a file where a folder should be,
// a name too long) is unknown, and unknown is a stop.
//
// Inside is decided by identity (device and inode), not by text: each
// existing folder on the way is compared with the protected places' own
// folders. A firmlink, a bind mount, a different case or Unicode form all
// land on the same folder. Only a place that does not exist yet is compared
// by its name.
//
// What it protects: the paths a request names, as the request names them,
// against the places above, when the lead review reads an approval request
// (Approve for me). What it does not: there is no OS sandbox around engine
// runs today, so nothing here stops what the engine does without asking,
// or what code it runs does (a script, a test, `node x.js`, `git apply` or
// `tar x` of content that makes links). Within a request it does not see:
// a path changed between the check and the write (a link swapped in); a
// hard link made before the check, except by a write tool's or redirect's
// link count; a mount made later; what a shell variable set elsewhere holds
// (`$X`, `${D}era`, `$'\x2f'`), which is judged by its literal folder and
// stops only in a sensitive folder; links below an expansion's literal
// folder. It narrows what a lead may approve on the owner's behalf; it does
// not make the data folder unreachable.
import { lstatSync, opendirSync, readlinkSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** The file system calls resolution makes; tests pass their own. */
export interface ResolveFs {
  lstat(path: string): Pick<Stats, "isSymbolicLink" | "isDirectory" | "dev" | "ino" | "nlink">;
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

const realFs: ResolveFs = { lstat: (path) => lstatSync(path), readlink: (path) => readlinkSync(path), readdir: boundedReaddir };

/** More links than any real path follows: a loop, or an attempt to hide. */
const MAX_LINKS = 40;

type Paths = typeof posix;
const pathsFor = (platform: NodeJS.Platform): Paths => (platform === "win32" ? win32 : posix);
/** Components of a path: on POSIX only `/` separates (a `\` is part of a
 * name), on Windows both do. */
const partsOf = (path: string, platform: NodeJS.Platform) => path.split(platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean);
const errorCode = (error: unknown) => (error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "error");
const idOf = (stat: { dev: number; ino: number }) => `${stat.dev}:${stat.ino}`;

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

/** Where an absolute path lands on disk, every symlink followed; or why
 * that cannot be told. */
export function resolvePhysical(path: string, fs: ResolveFs = realFs, platform: NodeJS.Platform = process.platform): Resolved {
  const p = pathsFor(platform);
  if (!p.isAbsolute(path)) return { unknown: "a relative path with no folder to start from" };
  if (path.includes("\0")) return { unknown: "a NUL in the path" };
  const start = (absolute: string): { stack: Array<{ path: string; id: string }>; pending: string[] } | { unknown: string } => {
    const root = p.parse(absolute).root;
    try {
      return { stack: [{ path: root, id: idOf(fs.lstat(root)) }], pending: partsOf(absolute.slice(root.length), platform) };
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
      if (errorCode(error) !== "ENOENT") return { unknown: `${errorCode(error)} at ${next}` };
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
    stack.push({ path: next, id: idOf(stat) });
    last = { nlink: stat.nlink, directory: stat.isDirectory() };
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
    if ("unknown" in found) return { kind, name: folder, id: null, chain: new Set<string>() };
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
      if (!found.exists) return [];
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
      if (where?.kind !== "own" && partsOf(found.path, platform).some((part) => GIT_FOLDER_NAMES.has(part))) return "protected";
      const linked = found.file && found.nlink > 1;
      if (linked && (placeOptions.write || where?.kind === "desk")) return "protected";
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
  let glob = false;
  let brace = false;
  let vars: "none" | "quoted" | "bare" = "none";
  let started = false;
  let quote: "'" | '"' | null = null;
  const end = () => {
    if (started) tokens.push({ type: "word", value, expands: specials[0] ?? -1, specials, tilde, glob, brace, vars });
    value = "";
    specials = [];
    tilde = false;
    glob = false;
    brace = false;
    vars = "none";
    started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else value += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) value += command[++i];
      else {
        if (ch === "$" || ch === "`") {
          specials.push(value.length);
          if (vars === "none") vars = "quoted";
        }
        value += ch;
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
    } else if (ch === "\\" && i + 1 < command.length) {
      value += command[++i];
      started = true;
    } else if (OPERATOR.test(ch)) {
      end();
      if (!/\s/.test(ch) || ch === "\n") tokens.push({ type: "op", value: ch });
    } else {
      if (!started && ch === "~") tilde = true;
      if ("$`*?[{".includes(ch)) specials.push(value.length);
      if (ch === "$" || ch === "`") vars = "bare";
      else if ("*?[".includes(ch)) glob = true;
      else if (ch === "{") brace = true;
      value += ch;
      started = true;
    }
  }
  if (quote) return null;
  end();
  return tokens;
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
const LS_RECURSIVE = /^(?:-[A-Za-z]*R[A-Za-z]*|--recursive)$/;
/** Options whose value is a message, never a path. */
const MESSAGE_OPTIONS = new Set(["-m", "--message", "-F"]);
/** Commands whose arguments are text, when they write nowhere but out. */
const TEXT_COMMANDS = new Set(["echo", "printf"]);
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

/** What a word is, for placing it. */
type Read =
  | { kind: "text" }
  | { kind: "unknown" }
  | { kind: "paths"; paths: string[] }
  | { kind: "under"; folder: string }
  | { kind: "glob"; folder: string; pattern: RegExp; dot: boolean; rest: string; restExpands: boolean };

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
 *   (`-o/x`);
 * - `~`, `$HOME` and `$PWD` at its start are known;
 * - a glob with no other expansion is listed: the folder before its first
 *   glob component (the command's folder when none), every name in it
 *   matched, dot names too, `.` and `..` for a pattern starting with `.`,
 *   each match placed with what follows it. Above GLOB_FOLDER_LIMIT names
 *   in a folder or GLOB_REQUEST_LIMIT in the request, it is unknown;
 * - a word with a variable, a command substitution or a brace is read by its
 *   literal folder (up to its last `/` before the expansion) as a folder
 *   whose whole contents it may reach; with no literal folder it is unknown.
 *   One exception: a variable only inside double quotes, in a word with no
 *   `/` and no leading `~` or `.`, is text when it is the value of a message
 *   option (`-m`, `--message`, `-F`) or an argument of `echo` or `printf` in
 *   a segment that redirects nowhere (`git commit -m "costs $5"`);
 * - an unknown word stops when the command runs somewhere sensitive
 *   (guard.sensitive) or in no folder the engine gave.
 *
 * A `cd`, `pushd` or `git -C` to a literal folder adds a folder relative
 * words are also read from (a pipe or a subshell may or may not keep the
 * move). One to a folder that expands, and any `popd`, bare `cd` or `cd -`,
 * makes every later relative word unknown.
 *
 * For every command but NON_RECURSIVE_COMMANDS, a path, and the folder it
 * runs in, that holds a data folder or a worktree root is protected. The
 * target of a `>` redirect is a write: a file there with more than one
 * name is protected. */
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

  // Each segment's command (after any `NAME=value` assignments), whether it
  // may read whole folders, and whether it redirects out.
  interface Segment { name: string | null; recursive: boolean; redirects: boolean }
  const segments: Segment[] = [];
  {
    let current: Segment = { name: null, recursive: true, redirects: false };
    let lsRecursive = false;
    const close = () => {
      if (current.name === "ls") current.recursive = lsRecursive;
      segments.push(current);
    };
    for (const [index, token] of tokens.entries()) {
      if (token.type === "op") {
        if (token.value === ">") current.redirects = true;
        else if (token.value !== "<") {
          close();
          current = { name: null, recursive: true, redirects: false };
          lsRecursive = false;
        }
        // A redirect does not end the segment; `>` stays one with its word.
        void index;
      } else if (current.name === null && !/^[A-Za-z_]\w*=/.test(token.value)) {
        current.name = p.basename(token.value);
        current.recursive = !NON_RECURSIVE_COMMANDS.has(current.name);
      } else if (LS_RECURSIVE.test(token.value)) {
        lsRecursive = true;
      }
    }
    close();
  }

  const bases: string[] = known ? [cwd] : [];
  /** A move to a folder this cannot tell: relative words are unknown. */
  let lost = false;
  let unknownWord: string | null = null;
  const listed = new Map<string, string[] | null>();
  let budget = GLOB_REQUEST_LIMIT;
  const why = (place: Place, word: string): CommandPlace =>
    ({ place, why: place === "protected" ? `${word} lands in a protected folder` : `where ${word} lands cannot be told` });

  /** The absolute paths `path` names, from every folder known now; records
   * an unknown word when it is relative and the folder is not known. */
  const targets = (path: string, word: string): string[] => {
    if (p.isAbsolute(path)) return [path];
    if (lost || !bases.length) {
      if (lost || /[\\/]/.test(path) || path.startsWith(".")) unknownWord ??= word;
      if (lost) return bases.map((base) => from(base, path));
      return [];
    }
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
    let names = budget > 0 ? guard.list(folder, Math.min(GLOB_FOLDER_LIMIT, budget)) : null;
    if (names && names.length > Math.min(GLOB_FOLDER_LIMIT, budget)) names = null;
    if (names) budget -= names.length;
    listed.set(folder, names);
    return names;
  };

  /** A word as the shell reads it. */
  const read = (token: WordToken, textContext: boolean): Read => {
    let value = token.value;
    let specials = token.specials;
    const shift = (cut: number, put: string) => {
      value = put + value.slice(cut);
      specials = specials.filter((index) => index >= cut).map((index) => index - cut + put.length);
    };
    if (token.tilde) {
      if (value !== "~" && !value.startsWith("~/")) return { kind: "unknown" };
      shift(1, guard.home);
    }
    const knownVar = /^\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?!\w))/.exec(value);
    if (specials[0] === 0 && knownVar) {
      const put = (knownVar[1] ?? knownVar[2]) === "HOME" ? guard.home : known && !lost && bases.length === 1 ? cwd : null;
      if (!put) return { kind: "unknown" };
      shift(knownVar[0].length, put);
    }
    if (!specials.length) {
      const parts = [value];
      const eq = value.indexOf("=");
      if (eq >= 0) parts.push(...value.slice(eq + 1).split(":"));
      const slash = value.indexOf("/");
      if (value.startsWith("-") && slash > 0) parts.push(value.slice(slash));
      return { kind: "paths", paths: parts.filter(Boolean) };
    }
    const at = new Set(specials);
    const expandsBeyondGlob = specials.some((index) => value[index] === "$" || value[index] === "`" || value[index] === "{");
    if (expandsBeyondGlob) {
      const quotedOnly = token.vars === "quoted" && !token.glob && !token.brace;
      if (textContext && quotedOnly && !/[\\/]/.test(value) && !/^[~.]/.test(value)) return { kind: "text" };
      const literal = value.slice(0, specials[0]);
      const slash = Math.max(literal.lastIndexOf("/"), guard.platform === "win32" ? literal.lastIndexOf("\\") : -1);
      return slash < 0 ? { kind: "unknown" } : { kind: "under", folder: literal.slice(0, slash + 1) };
    }
    // A glob: the folder before its first glob component, the pattern of
    // that component, and what follows it.
    const first = specials[0];
    const start = value.lastIndexOf("/", first) + 1;
    const endAt = value.indexOf("/", first);
    const component = value.slice(start, endAt < 0 ? undefined : endAt);
    const componentSpecials = new Set([...at].filter((index) => index >= start && index < start + component.length).map((index) => index - start));
    const rest = endAt < 0 ? "" : value.slice(endAt + 1);
    return {
      kind: "glob", folder: value.slice(0, start), pattern: globPattern(component, componentSpecials), dot: component.startsWith("."),
      rest, restExpands: specials.some((index) => endAt >= 0 && index > endAt),
    };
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
      case "glob": {
        const folders = found.folder ? targets(found.folder, token.value) : lost ? (unknownWord ??= token.value, []) : bases.length ? bases : (unknownWord ??= token.value, []);
        for (const folder of folders) {
          const names = list(folder);
          if (names === null) return { place: "unknown", why: `the names ${token.value} matches cannot be listed` };
          const matched = names.filter((name) => found.pattern.test(name));
          if (found.dot) matched.push(".", "..");
          for (const name of matched) {
            const path = from(from(folder, name), found.rest);
            const place = guard.place(path, { contains: segment.recursive || found.restExpands, write });
            if (place !== "free") return { place, why: place === "protected" ? `${token.value} matches ${name}, in a protected folder` : `where ${name} lands cannot be told` };
          }
        }
        return null;
      }
    }
  };

  let at = 0;
  let wordInSegment = 0;
  let redirectNext = false;
  let previous: string | null = null;
  // The folder each command runs in, for every command that may read it
  // whole.
  for (const base of bases) {
    if (segments.some((segment) => segment.recursive && segment.name !== null)) {
      const place = guard.place(base, { contains: true });
      if (place !== "free") return { place, why: place === "protected" ? "runs in a folder that holds a protected one" : "its working folder cannot be resolved" };
    }
  }
  for (const [index, token] of tokens.entries()) {
    if (token.type === "op") {
      if (token.value === ">") redirectNext = true;
      else if (token.value !== "<") {
        at += 1;
        wordInSegment = 0;
        previous = null;
      }
      continue;
    }
    const segment = segments[at];
    const write = redirectNext;
    redirectNext = false;
    const position = wordInSegment;
    wordInSegment += 1;
    const isMessage = previous !== null && MESSAGE_OPTIONS.has(previous) && segment.name === "git";
    const isText = (segment.name !== null && TEXT_COMMANDS.has(segment.name) && !segment.redirects && !write && position > 0) || isMessage;
    const stop = placeWord(token, segment, isText, write);
    if (stop) return stop;

    // A move: relative words after it are read from there too, or from
    // nowhere known when its folder expands.
    const name = segment.name;
    const moves = (position === 0 && (token.value === "cd" || token.value === "pushd" || token.value === "popd")) || (name === "git" && token.value === "-C");
    if (moves) {
      const next = tokens[index + 1];
      const target = next?.type === "word" ? next : null;
      if (token.value === "popd" || !target || target.value === "-" || target.value.startsWith("-")) {
        lost = true;
        unknownWord ??= `${token.value} to a folder it does not name`;
      } else {
        const found = read(target, false);
        if (found.kind === "paths") {
          const folder = found.paths[0];
          const moved = p.isAbsolute(folder) ? [folder] : lost ? [] : bases.map((base) => from(base, folder));
          // A command after the move may read its new folder whole.
          if (segments.slice(at + 1).some((later) => later.recursive && later.name !== null)) {
            const stop = placeAll(moved, { contains: true }, target!.value);
            if (stop) return stop;
          }
          bases.push(...moved);
          if (!p.isAbsolute(folder) && !bases.length) lost = true;
        } else {
          lost = true;
          unknownWord ??= target.value;
        }
      }
    }
    previous = token.value;
  }
  if (unknownWord !== null && sensitive) return { place: "unknown", why: `where ${unknownWord} lands cannot be told, and it runs ${known ? "in a protected or private folder" : "in a folder the engine did not give"}` };
  return { place: "free", why: "every path lands outside the protected folders" };
}
