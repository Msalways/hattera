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
// What this does not do (the residual risk): it checks before the engine
// acts, so a path changed between the check and the write (a link swapped
// in) is not seen; a hard link made before the check is seen only in a desk
// (the link count) and not elsewhere; a mount made later is not seen; a
// shell expansion is judged by its literal folder, without following links
// below it or a `..` inside it. The real boundary is an OS sandbox around
// the engine; this guard narrows what a lead may approve, it does not make
// the data folder unreachable.
import { lstatSync, readdirSync, readlinkSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** The file system calls resolution makes; tests pass their own. */
export interface ResolveFs {
  lstat(path: string): Pick<Stats, "isSymbolicLink" | "isDirectory" | "dev" | "ino" | "nlink">;
  readlink(path: string): string;
  readdir?(path: string): string[];
}

const realFs: ResolveFs = { lstat: (path) => lstatSync(path), readlink: (path) => readlinkSync(path), readdir: (path) => readdirSync(path) };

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

export interface DataFolderGuard {
  /** Where an absolute path lands. With `contains`, a path that holds a
   * data folder or a worktree root (a recursive read or copy of a parent)
   * is protected too. */
  place(path: string, options?: { contains?: boolean }): Place;
  /** The folder is one where an unknowable path must stop: a data folder,
   * a desk, a worktree root (the requester's own workspace too), or one
   * that cannot be resolved. */
  sensitive(folder: string): boolean;
  /** The names in a folder (resolved on disk), or null when they cannot be
   * read. */
  list(folder: string): string[] | null;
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
    list(folder) {
      if (options.unavailable || !fs.readdir) return null;
      const found = resolvePhysical(folder, fs, platform);
      if ("unknown" in found) return null;
      if (!found.exists) return [];
      try {
        return fs.readdir(found.path);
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
      if (!where) return "free";
      if (where.kind === "desk") return found.file && found.nlink > 1 ? "protected" : "free";
      return where.kind === "own" ? "free" : "protected";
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

const OPERATOR = /[\s;&|()<>]/;

/** A shell command as words and operators, quotes taken off and comments
 * (an unquoted `#` starting a word) dropped; null when a quote does not
 * close. */
export function shellTokens(command: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let value = "";
  let expands = -1;
  let tilde = false;
  let glob = false;
  let brace = false;
  let vars: "none" | "quoted" | "bare" = "none";
  let started = false;
  let quote: "'" | '"' | null = null;
  const end = () => {
    if (started) tokens.push({ type: "word", value, expands, tilde, glob, brace, vars });
    value = "";
    expands = -1;
    tilde = false;
    glob = false;
    brace = false;
    vars = "none";
    started = false;
  };
  const expansion = () => {
    if (expands < 0) expands = value.length;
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
          expansion();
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
      if ("$`*?[{".includes(ch)) expansion();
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

/** Commands that read, copy or change a whole folder: a path that holds a
 * protected folder is protected for them. Always, or with a recursive
 * option. */
export const RECURSIVE_COMMANDS: ReadonlySet<string> = new Set(["tar", "zip", "7z", "rsync", "find", "rg", "ag", "fd", "tree", "du", "ditto"]);
export const RECURSIVE_WITH_OPTION: ReadonlySet<string> = new Set(["cp", "rm", "grep", "egrep", "chmod", "chown", "chgrp", "ls", "scp"]);
const RECURSIVE_OPTION = /^(?:-[A-Za-z]*[rRa][A-Za-z]*|--recursive|--archive|--dereference-recursive)$/;

export type CommandPlace = { place: Place; why: string };

/** A glob with no folder in it as a regular expression over one name. */
export function globPattern(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") source += ".*";
    else if (ch === "?") source += ".";
    else if (ch === "[") {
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
const from = (base: string, word: string) => `${base.replace(/[\\/]+$/, "")}/${word}`;

/** Where a shell command's paths land.
 *
 * The command's folder is the one the engine reports (`cwd`). Claude Code's
 * Bash keeps a `cd` from one call to the next, so the reported folder may
 * not be where the shell is; it is the best fact there is. Without one, a
 * word that reads as a relative path (a `/`, or a leading `.`) is unknown.
 *
 * Every literal word is read as a path (most name nothing and land beside
 * the folder they are read from), and so are: what follows a word's first
 * `=` and each `:` item of it (`--file=x`, `PATH=a:b`), and the part of an
 * option word from its first `/` (`-o/x`, `-I/x`). `~`, `$HOME` and `$PWD`
 * are known. A word with any other expansion is read by its literal folder
 * (up to its last `/` before the expansion), as a folder whose contents it
 * may reach; with no literal folder it is unknown. An unknown word stops
 * when the command runs somewhere sensitive (guard.sensitive) or nowhere
 * known. A `cd`, `pushd` or `git -C` adds a folder relative words are also
 * read from, since a pipe or a subshell may or may not keep the move. */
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
  const bases = known ? [cwd] : [];
  let unknownWord: string | null = null;
  // Each segment's command (after any `NAME=value` assignments), and
  // whether it reads or copies whole folders, known before its words are.
  const segments: Array<{ name: string | null; recursive: boolean }> = [];
  {
    let current = { name: null as string | null, recursive: false };
    segments.push(current);
    for (const token of tokens) {
      if (token.type === "op") {
        current = { name: null, recursive: false };
        segments.push(current);
      } else if (current.name === null && !/^[A-Za-z_]\w*=/.test(token.value)) {
        current.name = p.basename(token.value);
        current.recursive = RECURSIVE_COMMANDS.has(current.name);
      } else if (current.name !== null && RECURSIVE_WITH_OPTION.has(current.name) && RECURSIVE_OPTION.test(token.value)) {
        current.recursive = true;
      }
    }
  }
  let at = 0;

  const check = (path: string, contains: boolean, word: string): CommandPlace | null => {
    const targets = p.isAbsolute(path) ? [path] : bases.map((base) => from(base, path));
    if (!targets.length && (/[\\/]/.test(path) || path.startsWith("."))) unknownWord ??= word;
    for (const target of targets) {
      const place = guard.place(target, { contains });
      if (place !== "free") return { place, why: place === "protected" ? `${word} lands in a protected folder` : `where ${word} lands cannot be told` };
    }
    return null;
  };

  for (const [index, token] of tokens.entries()) {
    if (token.type === "op") {
      at += 1;
      continue;
    }
    const { name, recursive } = segments[at];
    const next = tokens[index + 1];
    const nextWord = next?.type === "word" ? next : null;
    if (token.value === "popd" && token.expands < 0) unknownWord ??= "popd";
    if ((token.value === "cd" || token.value === "pushd") && token.expands < 0) {
      if (!nextWord || nextWord.value === "-" || nextWord.value.startsWith("-")) unknownWord ??= `${token.value} to a folder it does not name`;
    }

    // The literal value, with `~`, `$HOME` and `$PWD` put in.
    let value = token.value;
    let expands = token.expands;
    if (token.tilde) {
      if (value === "~" || value.startsWith("~/")) {
        value = guard.home + value.slice(1);
        expands = expands < 0 ? -1 : expands + guard.home.length - 1;
      } else {
        unknownWord ??= token.value;
        continue;
      }
    }
    const known$ = /^\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?![\w]))/.exec(value);
    if (expands === 0 && known$) {
      const name = known$[1] ?? known$[2];
      const put = name === "HOME" ? guard.home : known ? cwd : null;
      if (!put) {
        unknownWord ??= token.value;
        continue;
      }
      value = put + value.slice(known$[0].length);
      const rest = token.value.slice(known$[0].length);
      const later = rest.search(/[$`*?[{]/);
      expands = later < 0 ? -1 : put.length + later;
    }
    // A glob with no folder in it (no `/`, no variable, no brace): its
    // matches are entries of the command's folder. Each entry it matches is
    // placed (an entry may be a link out); one starting with `.` may also
    // match `.` and `..`.
    if (expands >= 0 && token.glob && !token.brace && token.vars === "none" && !token.tilde && !/[\\/]/.test(value)) {
      if (!bases.length) {
        unknownWord ??= token.value;
        continue;
      }
      const pattern = globPattern(value);
      for (const base of bases) {
        const entries = guard.list(base);
        if (entries === null) return { place: "unknown", why: `the entries ${token.value} matches cannot be listed` };
        const matched = entries.filter((entry) => pattern.test(entry) && (value.startsWith(".") || !entry.startsWith(".")));
        if (value.startsWith(".")) matched.push(".", "..");
        for (const entry of matched) {
          const place = guard.place(from(base, entry), { contains: recursive });
          if (place !== "free") return { place, why: place === "protected" ? `${token.value} matches ${entry}, in a protected folder` : `where ${entry} lands cannot be told` };
        }
      }
      continue;
    }
    // Text with a variable only inside double quotes, and nothing of a
    // path about it (no `/`, no leading `~` or `.`): a message such as
    // `git commit -m "costs $5"`, never a path.
    if (expands >= 0 && token.vars === "quoted" && !token.glob && !token.brace && !/[\\/]/.test(value) && !/^[~.]/.test(value)) continue;
    if (expands >= 0) {
      const literal = value.slice(0, expands);
      const slash = Math.max(literal.lastIndexOf("/"), guard.platform === "win32" ? literal.lastIndexOf("\\") : -1);
      if (slash < 0) {
        unknownWord ??= token.value;
        continue;
      }
      // Anything under the literal folder may be reached.
      const found = check(literal.slice(0, slash + 1) || "/", true, token.value);
      if (found) return found;
      continue;
    }

    const parts = [value];
    const eq = value.indexOf("=");
    if (eq >= 0) parts.push(...value.slice(eq + 1).split(":"));
    const slash = value.indexOf("/");
    if (value.startsWith("-") && slash > 0) parts.push(value.slice(slash));
    for (const part of parts) {
      if (!part) continue;
      const found = check(part, recursive, token.value);
      if (found) return found;
    }
    // A move: relative words after it are read from there too.
    const moving = (token.value === "cd" || token.value === "pushd" || (token.value === "-C" && name === "git")) && nextWord && nextWord.expands < 0 && !nextWord.tilde;
    if (moving && nextWord.value !== "-") bases.push(...(p.isAbsolute(nextWord.value) ? [nextWord.value] : bases.map((base) => from(base, nextWord.value))));
  }
  if (unknownWord !== null && sensitive) return { place: "unknown", why: `where ${unknownWord} lands cannot be told, and it runs ${known ? "in a protected or private folder" : "in a folder the engine did not give"}` };
  return { place: "free", why: "every path lands outside the protected folders" };
}
