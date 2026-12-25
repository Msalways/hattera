// Whether work changed what judges it. A check says something about work only
// when the work could not change the check: the commands are the owner's
// (checks.ts), but what they run and expect lies in the same commit.
//
// One rule, for every project: what was there when the work started and
// decides a check's outcome is the check's, not the work's. A change that
// takes from it or rewrites it is named; one that only adds is not. What
// decides a check is of three kinds, each read as it was at the start:
// - tests (isTestFile, by the names tests go by in any language, with their
//   snapshots, fixtures and helpers). Any line gone from one counts, and an
//   added line that switches tests off. New tests and new lines do not.
// - what a command runs: COMMAND_FILES (tool-config-files.ts), and the files
//   the check commands name, straight or through a script or make target.
//   Of a package.json only what is not its dependencies or its description,
//   and of its scripts only those a check reaches.
// - a tool's settings (isSettingsFile): the lines about tests, coverage and
//   what is left out. A coverage threshold that only rises does not count.
//
// It reads two commits and nothing of the work copy, so what the files on
// disk or the work's .gitattributes say changes nothing.
//
// It goes by files and lines, not by what they mean, so finding nothing is
// no proof that a check is a good one: that stays the review's to judge.
import { posix } from "node:path";

import { OWN_CHECKS_KEPT, type OwnCheckFile, type OwnCheckReason, type OwnChecks } from "../../shared/check-state.ts";
import { PROJECT_COMMAND_KINDS, type ProjectCommand } from "../../shared/projects.ts";
import type { ChangedFile } from "./changed-files.ts";
import { runGit } from "./git.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { COMMAND_FILES } from "./tool-config-files.ts";

/** Changed files whose content is compared; with more to read than this, what
 * the work did to its checks is not known. */
const MOST_READ = 500;
/** git calls at once. */
const AT_ONCE = 8;

const COMMAND_NAMES: ReadonlySet<string> = new Set(COMMAND_FILES.map(({ name }) => name.toLowerCase()));
const isCommandFile = (path: string) => COMMAND_NAMES.has(posix.basename(path).toLowerCase());
const isPackageFile = (path: string) => posix.basename(path).toLowerCase() === "package.json";
const isMakefile = (path: string) => /^(gnu)?makefile$/i.test(posix.basename(path));

// ── Which files ─────────────────────────────────────────────────────────

const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "spec", "specs", "testing", "testdata", "__snapshots__", "__mocks__", "e2e"]);
const TEST_WORDS = new Set(["test", "tests", "spec", "specs", "conftest"]);
/** Texts to read, never a test. */
const PROSE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
/** Data: a test's when it lies with the tests, not by its name (an
 * `openapi.spec.yaml` describes an interface). */
const DATA = /\.(json|ya?ml|xml|toml|csv)$/i;

/** By name: in a folder of tests, or with test or spec as the first or last
 * word of its name (`a.test.ts`, `test_a.py`, `a_test.go`, `ATests.cs`) or of
 * a part of it (`a.test.ts.snap`). */
export function isTestFile(path: string): boolean {
  if (PROSE.test(path)) return false;
  const folders = path.split("/");
  const name = folders.pop()!;
  if (folders.some((folder) => TEST_FOLDERS.has(folder.toLowerCase()))) return true;
  if (DATA.test(name)) return false;
  return name.split(".").some((part) => {
    const words = part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return words.length > 0 && (TEST_WORDS.has(words[0]!) || TEST_WORDS.has(words.at(-1)!));
  });
}

/** By the shapes tools' settings files have in any project. */
export const isSettingsFile = (path: string): boolean =>
  /^(.+\.config\.\w+|\.\w[\w-]*rc(\.\w+)?|.+\.(ini|cfg|toml)|[tj]sconfig.*\.json|conftest\.py)$/i.test(posix.basename(path));

// ── What changed in one ─────────────────────────────────────────────────

/** A hunk's lines that went and came, without the line ends. */
export interface Hunk {
  removed: string[];
  added: string[];
}

/** The hunks of a `git diff -U0` of one file. */
export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) hunks.push({ removed: [], added: [] });
    else if (hunks.length && line.startsWith("-")) hunks.at(-1)!.removed.push(line.slice(1).trimEnd());
    else if (hunks.length && line.startsWith("+")) hunks.at(-1)!.added.push(line.slice(1).trimEnd());
  }
  return hunks;
}

const IMPORT = /^\s*(import|from|use|using|require|#include|(const|let|var)\s.*\brequire\()/;
const wordsIn = (line: string) => line.match(/[^\s,;{}()]+/g) ?? [];

/** Whether `after` is `before` with only something more in it: a comma at
 * its end, or, of a line that imports, more names. */
function grown(before: string, after: string): boolean {
  if (after === `${before},`) return true;
  if (!IMPORT.test(before) || !IMPORT.test(after)) return false;
  const there = new Set(wordsIn(after));
  return wordsIn(before).every((word) => there.has(word));
}

/** Lines that went and did not come back: as they were, moved, or grown. */
function goneLines(hunks: readonly Hunk[]): string[] {
  const added = hunks.flatMap((hunk) => hunk.added);
  return hunks.flatMap((hunk) => hunk.removed).filter((line) => {
    if (line.trim() === "") return false;
    const same = added.indexOf(line);
    const at = same !== -1 ? same : added.findIndex((candidate) => grown(line, candidate));
    if (at !== -1) added.splice(at, 1);
    return at === -1;
  });
}

const STRINGS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
/** Switches tests off, as test tools of many languages write it: a method of
 * the test or its suite, an annotation, or a call of its own. */
const SWITCHED_OFF = [
  /\b(?:it|test|describe|context|suite|specify|t|tb|self|this|mark|unittest|pytest)(?:\.\w+)*\.(?:skip\w*|only|todo|fails|failing|xfail|runIf|pending)\b/i,
  /(?:@|#\[)\s*(?:\w+(?:\.|::))*(?:ignore|disabled|skip\w*|xfail)\b/i,
  /\[(?:Ignore|Skip)\b[^\]]*\]/,
  /\b(?:xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe|fcontext)\s*\(/,
];

function switchesOff(hunk: Hunk): boolean {
  const code = hunk.added.map((line) => line.replace(STRINGS, '""'));
  if (code.some((line) => SWITCHED_OFF.some((shape) => shape.test(line)))) return true;
  // A comment that starts among the added lines and does not end there.
  const text = code.join("\n");
  return text.lastIndexOf("/*") > text.lastIndexOf("*/");
}

/** What a changed test file lost, or null. */
export function testChange(hunks: readonly Hunk[]): OwnCheckReason | null {
  if (goneLines(hunks).length > 0) return "edited";
  return hunks.some(switchesOff) ? "switched_off" : null;
}

/** A coverage threshold, named as every coverage tool names it. */
const THRESHOLD = /threshold|coverage|fail[-_ ]?under|\b(?:lines|branches|functions|statements)\b["']?\s*[:=]\s*\d/i;
const ABOUT_CHECKS = /(?<!la)test|spec\b|exclude|include|ignore|skip|omit|strict|disable|retry|retries|max[-_ ]?warnings/i;
/** Numbers on their own, not a part of a version or a name. */
const NUMBER = /(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g;
const numbersOf = (line: string) => (line.match(NUMBER) ?? []).map(Number);

/** Whether a settings file's change is about its checks. */
export function settingsChange(hunks: readonly Hunk[]): boolean {
  return hunks.some((hunk) => {
    const added = [...hunk.added];
    const gone = hunk.removed.filter((line) => {
      const at = added.findIndex((candidate) => {
        if (candidate === line || candidate === `${line},`) return true;
        // The same line with a higher threshold.
        if (!THRESHOLD.test(line) || candidate.replace(NUMBER, "#") !== line.replace(NUMBER, "#")) return false;
        const [before, after] = [numbersOf(line), numbersOf(candidate)];
        return before.every((value, index) => after[index]! >= value);
      });
      if (at !== -1) added.splice(at, 1);
      return at === -1;
    });
    return [...gone, ...added].some((line) => THRESHOLD.test(line) || ABOUT_CHECKS.test(line));
  });
}

// ── What the commands run ───────────────────────────────────────────────

/** In a package.json, what says nothing about a check. Its dependencies can
 * change one too; those are for the review to read. */
const NOT_ABOUT_CHECKS = new Set(["name", "version", "description", "keywords", "author", "contributors", "license", "homepage", "repository", "bugs", "funding", "private", "main", "module", "types", "typings",
  "exports", "files", "bin", "browser", "publishConfig", "scripts", "dependencies", "devDependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies", "bundledDependencies"]);

const words = (text: string): string[] => text.split(/[\s"'`;&|()<>=,]+/).filter(Boolean);

function packageOf(text: string): { scripts: Record<string, string>; rest: string } | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const scripts = Object.fromEntries(Object.entries(parsed.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    const rest = Object.entries(parsed).filter(([key]) => !NOT_ABOUT_CHECKS.has(key)).sort(([a], [b]) => (a < b ? -1 : 1));
    return { scripts, rest: JSON.stringify(rest) };
  } catch {
    return null;
  }
}

/** A Makefile's targets with their own recipes; not what they depend on,
 * which is mostly how the source is built. */
function makeTargets(text: string): Record<string, string> {
  const targets: Record<string, string> = {};
  let names: string[] = [];
  for (const line of text.replaceAll("\\\n", " ").split("\n")) {
    if (line.startsWith("\t")) for (const name of names) targets[name] = `${targets[name] ?? ""}${line}\n`;
    else if (line.trim() !== "") names = /^([^\s:=#][^:=#]*):(?!=)/.exec(line)?.[1]!.trim().split(/\s+/) ?? [];
  }
  return targets;
}

/** The scripts of `named` a check reaches from `start`, with those a runner
 * starts before and after one by itself. */
function reached(named: Record<string, string>, start: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  const next = [...start];
  for (let word = next.pop(); word !== undefined; word = next.pop()) {
    for (const name of [word, `pre${word}`, `post${word}`]) {
      if (!Object.hasOwn(named, name) || Object.hasOwn(found, name)) continue;
      found[name] = named[name]!;
      next.push(...words(named[name]!));
    }
  }
  return found;
}

const sameScripts = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, text]) => b[name] === text);

/** Whether a package.json's change can change a check that starts at `start`. */
export function packageChange(before: string, after: string, start: readonly string[]): boolean {
  const [was, is] = [packageOf(before), packageOf(after)];
  if (was === null || is === null) return true;
  return was.rest !== is.rest || !sameScripts(reached(was.scripts, start), reached(is.scripts, start));
}

// ── The work's change ───────────────────────────────────────────────────

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) results.push(...await Promise.all(items.slice(at, at + AT_ONCE).map(work)));
  return results;
}

const inFolder = (folder: string, path: string) => posix.normalize(posix.join(folder, path));

/** What the work between two commits did to what judges it; null when
 * nothing. `changed` is that range's files (changedFiles). */
export async function ownChecks(git: WorkCopyGit, range: { from: string; to: string }, changed: readonly ChangedFile[], commands: readonly ProjectCommand[]): Promise<OwnChecks | null> {
  if (changed.length === 0) return null;
  const read = (commit: string, path: string) => runGit(git.gitDir, ["show", "--no-textconv", `${commit}:${path}`], git.options());
  const list = async (args: string[]) => (await runGit(git.gitDir, args, git.options())).split("\0").filter(Boolean);
  const hunksOf = async (before: string, after: string) => parseHunks(await runGit(git.gitDir,
    ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--ignore-cr-at-eol", "-U0", "--inter-hunk-context=0", `${range.from}:${before}`, `${range.to}:${after}`], git.options()));

  const added = new Set(await list(["diff-tree", "-r", "--no-renames", "--diff-filter=A", "--name-only", "-z", range.from, range.to]));

  // What the check commands run, as it was at the start. A build makes what is
  // checked, so what it names is the work's own.
  const checking = commands.filter((command) => command.kind !== "build");
  const start: string[] = PROJECT_COMMAND_KINDS.filter((kind) => kind !== "build");
  const named = new Set<string>();
  /** The folders a command runs in, and those above them. */
  const folders = new Set<string>([""]);
  for (const command of checking) {
    for (let folder = command.cwdRel; folder !== "" && folder !== "."; folder = posix.dirname(folder)) folders.add(folder);
    const said = command.cmd.flatMap(words);
    start.push(...said);
    for (const word of said) named.add(inFolder(command.cwdRel, word));
  }
  const candidates = [...folders].flatMap((folder) => COMMAND_FILES.map(({ name }) => inFolder(folder, name)));
  const present = await list(["ls-tree", "--full-tree", "--name-only", "-z", range.from, "--", ...candidates]);
  for (const path of present.filter((file) => isPackageFile(file) || isMakefile(file))) {
    const text = await read(range.from, path);
    const texts = Object.values(reached(isMakefile(path) ? makeTargets(text) : packageOf(text)?.scripts ?? {}, start));
    for (const word of texts.flatMap(words)) {
      start.push(word);
      named.add(inFolder(posix.dirname(path), word));
    }
  }

  // A test that only got another name in its folder is still that test.
  const renamed = new Map<string, string>();
  if (changed.some((file) => file.absent === "deleted" && isTestFile(file.path))) {
    const fields = await list(["diff-tree", "-r", "-M", "--diff-filter=R", "--name-status", "-z", range.from, range.to]);
    for (let at = 0; at + 2 < fields.length; at += 3) renamed.set(fields[at + 1]!, fields[at + 2]!);
  }

  async function reasonFor(file: ChangedFile): Promise<OwnCheckReason | null> {
    const { path } = file;
    const command = isCommandFile(path);
    if (added.has(path)) {
      // New: it judges nothing the work did not bring, unless a command that
      // was there before now reads it.
      if (command) return folders.has(posix.dirname(path) === "." ? "" : posix.dirname(path)) ? "command" : null;
      if (!isSettingsFile(path) || isTestFile(path) && !/^conftest\.py$/i.test(posix.basename(path))) return null;
      const text = await read(range.to, path);
      return settingsChange([{ removed: [], added: text.split("\n") }]) ? "settings" : null;
    }
    if (file.absent === "deleted") {
      if (!isTestFile(path)) return command || named.has(path) ? "command" : isSettingsFile(path) && settingsChange([{ removed: (await read(range.from, path)).split("\n"), added: [] }]) ? "settings" : null;
      const now = renamed.get(path);
      if (now === undefined) return "deleted";
      if (posix.dirname(now) !== posix.dirname(path) || posix.extname(now) !== posix.extname(path) || !isTestFile(now)) return "moved";
      return testChange(await hunksOf(path, now));
    }
    if (named.has(path)) return "command";
    if (command) return isPackageFile(path) && !packageChange(await read(range.from, path), await read(range.to, path), start) ? null : "command";
    if (isSettingsFile(path) && settingsChange(await hunksOf(path, path))) return "settings";
    return isTestFile(path) ? testChange(await hunksOf(path, path)) : null;
  }

  const relevant = changed.filter((file) => isTestFile(file.path) || isSettingsFile(file.path) || isCommandFile(file.path) || named.has(file.path));
  if (relevant.length > MOST_READ) return { count: 0, files: [], unread: `${relevant.length} changed files would have to be read` };
  const files = (await inBatches(relevant, async (file): Promise<OwnCheckFile[]> => {
    const why = await reasonFor(file);
    return why === null ? [] : [{ path: file.path, why }];
  })).flat();
  return files.length ? { count: files.length, files: files.slice(0, OWN_CHECKS_KEPT) } : null;
}
