// Whether work changed what judges it. A check says something about work only
// when the work could not change the check: the commands are the owner's
// (checks.ts), but what they run and expect lies in the same commit.
//
// The rule: what was there when the work started and decides a check's
// outcome is the check's, not the work's. A change that takes from it or
// rewrites it is named; one that only adds is not. What it recognises, each
// read as it was at the start:
// - tests, by the names and folders tests commonly go by (isTestFile), with
//   the snapshots, fixtures and helpers beside them. A line of code gone from
//   one counts, and an added line that switches tests off in a known way.
//   Layout, comments and the new place of a moved import do not.
// - the project's setup, which prepares every work copy its checks run in:
//   its file, what that runs, and the scripts an install runs by itself.
// - what a command runs: COMMAND_FILES (tool-config-files.ts), and the files
//   the check commands name, straight or through a script or make target. Of
//   a package.json and a Makefile only what a check reaches.
// - what a program a check starts reads: a file named after the program, or
//   one such a file loads, whatever changed in it.
// - other tools' settings (isSettingsFile): the lines about tests, coverage
//   and what is left out.
//
// Work that touched any of it, also only by adding to a test, is run again
// with all of that as it was (check-rerun.ts), so what counts is whether it
// passes the checks it started with, not how its change to them looks.
//
// What neither sees: tests the rule does not recognise as tests (inside
// source files, or under other names); anything in the source that behaves
// differently under test; a new dependency that is none of the checks'
// programs, which can still change what a check does; and a lock file changed
// together with the dependencies a package.json lists, which stays as the work
// left it. That is the review's.
//
// The other way round, a source file that a check command names is taken for
// a part of the check: it is put back too, so work on it can read as not
// passing the checks it started with. The same goes for source that lies in a
// folder named as tests' folders are: work on it alone reads as work on the
// checks alone, which is never a pass by itself.
import { posix } from "node:path";

import { OWN_CHECKS_KEPT, type OwnCheckFile, type OwnCheckReason, type OwnChecks } from "../../shared/check-state.ts";
import { PROJECT_COMMAND_KINDS, type ProjectCommand } from "../../shared/projects.ts";
import { changedFiles, type ChangedFile } from "./changed-files.ts";
import { runGit } from "./git.ts";
import { SETUP_FILE, setupCommand } from "./git-kind.ts";
import type { WorkCopyGit } from "./own-git.ts";
import { COMMAND_FILES } from "./tool-config-files.ts";
import type { WorkBase } from "./work-base.ts";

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

const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "testing", "testdata", "__snapshots__", "__mocks__", "e2e"]);
/** Folders of tests that as often hold written specifications. */
const SPEC_FOLDERS = new Set(["spec", "specs"]);
const TEST_WORDS = new Set(["test", "tests", "spec", "specs", "conftest"]);
/** Texts to read, unless they lie with the tests, where one is what a test
 * expects. */
const PROSE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
/** Data: a test's when it lies with the tests, not by its name (an
 * `openapi.spec.yaml` describes an interface). */
const DATA = /\.(json|ya?ml|xml|toml|csv)$/i;

const wordsOfName = (part: string): string[] => part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);

/** Named as a test: test or spec is the first or last word of its name
 * (`a.test.ts`, `test_a.py`, `a_test.go`, `ATests.cs`) or of a part of it
 * (`a.test.ts.snap`). */
function namedAsTest(path: string): boolean {
  const name = posix.basename(path);
  if (PROSE.test(name) || DATA.test(name)) return false;
  return name.split(".").some((part) => {
    const words = wordsOfName(part).map((word) => word.toLowerCase());
    return words.length > 0 && (TEST_WORDS.has(words[0]!) || TEST_WORDS.has(words.at(-1)!));
  });
}

/** By its name, or by lying in a folder of tests. */
export function isTestFile(path: string): boolean {
  const folders = path.split("/").slice(0, -1).map((folder) => folder.toLowerCase());
  return folders.some((folder) => TEST_FOLDERS.has(folder)) || (!PROSE.test(path) && folders.some((folder) => SPEC_FOLDERS.has(folder))) || namedAsTest(path);
}

/** The part of a file's name that makes a runner collect it: `sum.test.ts`
 * and `add.test.ts` have the same, `sum_test.ts` and `sum.ts` others. */
export function testMark(path: string): string {
  const extension = posix.extname(path);
  const stem = posix.basename(path, extension);
  const mark = stem.replace(/([a-z0-9])([A-Z])/g, "$1\0$2").replace(/([A-Z])([A-Z][a-z])/g, "$1\0$2")
    .replace(/[A-Za-z0-9]+/g, (word) => (TEST_WORDS.has(word.toLowerCase()) ? word : "*")).replaceAll("\0", "");
  return `${mark.replace(/\*(?:[-_ ]?\*)+/g, "*")}${extension}`;
}

/** By the shapes tools' settings files have in any project. */
export const isSettingsFile = (path: string): boolean =>
  /^(.+\.config\.\w+|\.\w[\w-]*rc(\.\w+)?|.+\.(ini|cfg|toml)|[tj]sconfig.*\.json|conftest\.py)$/i.test(posix.basename(path));

/** What fixes the versions of dependencies: written by tools at every
 * change of one. */
const DEPENDENCY_LIST = /(^|[-._])lock([-._]|$)|\.lockb?$|\.sum$|lockfile|shrinkwrap|^go\.mod$|^cargo\.toml$/i;
/** The package a program comes from, where it has another name. */
const COMES_FROM: Readonly<Record<string, readonly string[]>> = { tsc: ["typescript"], "vue-tsc": ["typescript"] };
/** Programs whose file is not named after them. */
const READS: Readonly<Record<string, readonly string[]>> = {
  mvn: ["pom"], mvnw: ["pom"], gradlew: ["gradle"], tsc: ["tsconfig", "jsconfig"], "vue-tsc": ["tsconfig", "jsconfig"], vitest: ["vite"],
};
/** They run any file; one of their name says nothing about a check. */
const INTERPRETER = /^(node|python\d?|ruby|perl|php|env|git|(ba|z|da|k|fi)?sh)$/;

/** Whether the file goes by the name of one of the programs: `justfile`,
 * `noxfile.py`, `build.gradle`, `karma.conf.js`, `.mocharc.yml`. */
export function isProgramFile(path: string, programs: ReadonlySet<string>): boolean {
  const name = posix.basename(path).toLowerCase();
  if (DEPENDENCY_LIST.test(name) || PROSE.test(name)) return false;
  // `build.gradle` is gradle's; `main.go` is only written in go, and `make.ts`
  // is code that is called so: a code file's name has to say more.
  const parts = name.split(/[._-]/).filter(Boolean);
  if (SLASH_COMMENTS.test(name) || HASH_COMMENTS.test(name)) {
    parts.pop();
    if (parts.length === 1 && programs.has(parts[0]!)) return false;
  }
  return parts.some((part) => programs.has(part) || programs.has(part.replace(/(file|rc)$/, "")));
}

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
    else if (hunks.length && line.startsWith("-")) hunks.at(-1)!.removed.push(line.slice(1));
    else if (hunks.length && line.startsWith("+")) hunks.at(-1)!.added.push(line.slice(1));
  }
  return hunks;
}

const HASH_COMMENTS = /\.(py|rb|sh|exs?|pl|r|jl)$/i;
const SLASH_COMMENTS = /\.([mc]?[jt]sx?|go|zig|rs|java|kts?|cs|swift|scala|dart|groovy|c|h|cc|cpp|hpp|mm?|php|vue|svelte)$/i;
/** A comment a tool acts on is no mere comment. */
const DIRECTIVE = /@|\b(pragma|noqa|nosec|eslint|istanbul|coverage)\b|type:\s*ignore/i;

function isComment(line: string, path: string): boolean {
  const text = line.trim();
  if (DIRECTIVE.test(text)) return false;
  if (HASH_COMMENTS.test(path)) return text.startsWith("#") && !text.startsWith("#!");
  return SLASH_COMMENTS.test(path) && (text.startsWith("//") || /^\*( |$|\/)/.test(text) || /^\/\*.*\*\/$/.test(text));
}

const STRINGS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const STRINGS_AND_SPACE = new RegExp(`(${STRINGS.source})|\\s+`, "g");
/** Code without its layout: no space but in strings, no comma a list ends in. */
const squash = (text: string) => text.replace(STRINGS_AND_SPACE, (_all, string?: string) => string ?? "").replace(/,(?=[)\]}]|$)/g, "");

const IMPORT = /^\s*(import|from|use|using|require|#include|(const|let|var)\s.*\brequire\()/;
const wordsIn = (line: string) => line.match(/[^\s,;{}()]+/g) ?? [];

/** Whether a line that imports still does, with more names. */
function grown(before: string, after: string): boolean {
  if (!IMPORT.test(before) || !IMPORT.test(after)) return false;
  const there = new Set(wordsIn(after));
  return wordsIn(before).every((word) => there.has(word));
}

/** Whether the lines differ only in the paths of files that moved. */
function onlyMoved(before: string, after: string, moved: (from: string, to: string) => boolean): boolean {
  if (before.replace(STRINGS, '""') !== after.replace(STRINGS, '""')) return false;
  const [was, is] = [before.match(STRINGS) ?? [], after.match(STRINGS) ?? []];
  return was.every((path, index) => path === is[index] || moved(path.slice(1, -1), is[index]!.slice(1, -1)));
}

/** What a test file's lines are compared as. */
export interface TestText {
  path: string;
  /** Whether a path the file names was that of a file that is gone, and the
   * other is that of one that is new. */
  moved?(from: string, to: string): boolean;
}

/** Whether a line of code went and did not come back: as it was, somewhere
 * else, or grown. */
function losesCode(hunks: readonly Hunk[], { path, moved = () => false }: TestText): boolean {
  const isCode = HASH_COMMENTS.test(path) || SLASH_COMMENTS.test(path);
  // What a test expects may be a text whose layout matters.
  const text = isCode ? squash : (line: string) => line;
  const lines = (from: string[]) => from.filter((line) => line.trim() !== "" && !(isCode && isComment(line, path))).map((line) => text(line));
  const left = hunks.map((hunk) => ({ removed: lines(hunk.removed), added: lines(hunk.added), raw: hunk }))
    .filter(({ removed, added }) => !isCode || squash(removed.join("")) !== squash(added.join("")));
  const added = left.flatMap((hunk) => hunk.added);
  const rawAdded = left.flatMap(({ raw }) => raw.added);
  return left.some(({ removed, raw }) => {
    const gone = removed.filter((line) => {
      const at = added.indexOf(line);
      if (at !== -1) added.splice(at, 1);
      return at === -1;
    });
    if (gone.length === 0) return false;
    return raw.removed.some((line) => gone.includes(text(line)) && !rawAdded.some((other) => grown(line, other) || onlyMoved(line, other, moved)));
  });
}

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
export function testChange(hunks: readonly Hunk[], text: TestText): OwnCheckReason | null {
  if (losesCode(hunks, text)) return "edited";
  return hunks.some(switchesOff) ? "switched_off" : null;
}

/** A coverage threshold, named as every coverage tool names it. */
const THRESHOLD = /threshold|coverage|fail[-_ ]?under|\b(?:lines|branches|functions|statements)\b["']?\s*[:=]\s*\d/i;
const ABOUT_CHECKS = /(?<!la)test|spec\b|exclude|include|ignore|skip|omit|strict|disable|retry|retries|max[-_ ]?warnings/i;
/** Numbers on their own, not a part of a version or a name. */
const NUMBER = /(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g;
const numbersOf = (line: string) => (line.match(NUMBER) ?? []).map(Number);

/** Whether the change of a settings file no check's program is known to read
 * is about checks. */
export function settingsChange(hunks: readonly Hunk[]): boolean {
  return hunks.some((hunk) => {
    const added = hunk.added.map((line) => line.trimEnd());
    const gone = hunk.removed.map((line) => line.trimEnd()).filter((line) => {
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

/** In a package.json, what says nothing about a check, or is compared on its
 * own (packageChange). */
const NOT_ABOUT_CHECKS = new Set(["name", "version", "description", "keywords", "author", "contributors", "license", "homepage", "repository", "bugs", "funding", "private", "main", "module", "types", "typings",
  "exports", "files", "bin", "browser", "publishConfig", "scripts", "dependencies", "devDependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies", "bundledDependencies"]);
const DEPENDENCIES = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

const words = (text: string): string[] => text.split(/[\s"'`;&|()<>=,]+/).filter(Boolean);

const lastPart = (name: string) => name.slice(name.lastIndexOf("/") + 1).toLowerCase();
const KINDS = PROJECT_COMMAND_KINDS.filter((kind) => kind !== "build");
/** Words between a runner and the program it starts. */
const NOT_A_PROGRAM: ReadonlySet<string> = new Set([...PROJECT_COMMAND_KINDS, "run", "exec", "x", "dlx", "install", "ci", "i"]);
const PROGRAMS_IN_A_COMMAND = 3;
/** Scripts an install runs by itself, with those before and after each. */
const RUN_BY_INSTALL = ["install", "prepare", "prepublish"] as const;

/** The programs one command starts: its first word, and the plain words that
 * follow, since a runner names its program there (`pnpm exec vitest run`). It
 * ends at a path or an option, whose value is none. */
function programsOf(command: readonly string[], scripts: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const word of command) {
    if (/^\w+=/.test(word) && found.length === 0) continue;
    if (word === "-m" || word === "-y" || word === "--yes" || word === "--") continue;
    if (found.length === PROGRAMS_IN_A_COMMAND || word.startsWith("-")) break;
    if (found.length > 0 && (/\.\w+$/.test(word) || (word.includes("/") && !word.startsWith("@")))) break;
    if (found.length === 0 || (!NOT_A_PROGRAM.has(word) && !scripts.has(word))) found.push(lastPart(word).replace(/@.*$/, "").replace(/\.(cmd|exe|sh|bat)$/, ""));
  }
  return found.filter((program) => /^[a-z][\w-]*$/.test(program) && !INTERPRETER.test(program));
}

const commandsIn = (text: string): string[][] => text.split(/&&|\|\||[;|&\n]/).map((part) => part.trim().replace(/^[@-]+/, "").split(/\s+/).map((word) => word.replace(/^["']|["']$/g, "")).filter(Boolean)).filter((command) => command.length > 0);

interface PackageFile {
  scripts: Record<string, string>;
  /** What each of its dependencies is, by the last part of its name. */
  dependencies: Map<string, string>;
  bins: Record<string, string>;
  rest: string;
}

const strings = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(typeof value === "object" && value !== null ? value : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

function packageOf(text: string): PackageFile | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const dependencies = new Map<string, string>();
    for (const section of DEPENDENCIES) {
      for (const [name, version] of Object.entries(strings(parsed[section]))) dependencies.set(lastPart(name), `${dependencies.get(lastPart(name)) ?? ""}${name} ${version};`);
    }
    const bins = typeof parsed.bin === "string" ? { [lastPart(String(parsed.name ?? ""))]: parsed.bin } : strings(parsed.bin);
    const rest = Object.entries(parsed).filter(([key]) => !NOT_ABOUT_CHECKS.has(key)).sort(([a], [b]) => (a < b ? -1 : 1));
    return { scripts: strings(parsed.scripts), dependencies, bins, rest: JSON.stringify(rest) };
  } catch {
    return null;
  }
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

const same = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, text]) => b[name] === text);

/** Whether a package.json's change can change a check that starts at `start`
 * and starts `programs`: a script it reaches, where one of the programs
 * comes from, or a tool's settings kept there. */
export function packageChange(before: string, after: string, start: readonly string[], programs: ReadonlySet<string>): boolean {
  const [was, is] = [packageOf(before), packageOf(after)];
  if (was === null || is === null) return true;
  return was.rest !== is.rest || !same(reached(was.scripts, start), reached(is.scripts, start))
    || [...programs].some((program) => [program, ...(COMES_FROM[program] ?? [])].some((name) => was.dependencies.get(name) !== is.dependencies.get(name)) || was.bins[program] !== is.bins[program]);
}

interface Makefile {
  /** Each target with its own recipe. */
  recipes: Record<string, string>;
  /** Each target with what it depends on and its recipe. */
  targets: Record<string, string>;
  /** Variables, includes and patterns: they can change any target. */
  rest: string;
  first: string | null;
}

function makefileOf(text: string): Makefile {
  const made: Makefile = { recipes: {}, targets: {}, rest: "", first: null };
  let names: string[] = [];
  for (const line of text.replaceAll("\\\n", " ").split("\n")) {
    if (line.startsWith("\t") && names.length) {
      for (const name of names) {
        made.recipes[name] = `${made.recipes[name] ?? ""}${line}\n`;
        made.targets[name] = `${made.targets[name] ?? ""}${line}\n`;
      }
      continue;
    }
    if (line.trim() === "" || line.startsWith("#")) continue;
    const rule = /^([^\s:=#][^:=#]*):(?!=)(.*)$/.exec(line);
    names = rule && !rule[1]!.includes("%") ? rule[1]!.trim().split(/\s+/) : [];
    if (!names.length) made.rest += `${line}\n`;
    for (const name of names) {
      made.targets[name] = `${made.targets[name] ?? ""}: ${rule![2]!.trim()}\n`;
      if (!name.startsWith(".")) made.first ??= name;
    }
  }
  return made;
}

/** Whether a Makefile's change can change a check: a target it reaches, with
 * what that depends on, the one a plain `make` takes, or what holds for all. */
export function makeChange(before: string, after: string, start: readonly string[]): boolean {
  const [was, is] = [makefileOf(before), makefileOf(after)];
  const from = (file: Makefile) => reached(file.targets, [...start, ...(file.first ? [file.first] : [])]);
  return was.rest !== is.rest || !same(from(was), from(is));
}

/** Files a settings file loads: the texts on its lines that load something. */
const LOADS = /\b(?:from|import|require|extends|presets?|\w*setup\w*|config\w*)\b/i;
const loadedBy = (text: string): string[] => text.split("\n").filter((line) => LOADS.test(line)).flatMap((line) => (line.match(STRINGS) ?? []).map((found) => found.slice(1, -1)));
const ENDINGS = ["", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.js"];

// ── The work's change ───────────────────────────────────────────────────

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) results.push(...await Promise.all(items.slice(at, at + AT_ONCE).map(work)));
  return results;
}

const inFolder = (folder: string, path: string) => posix.normalize(posix.join(folder, path));
const folderOf = (path: string) => (posix.dirname(path) === "." ? "" : posix.dirname(path));

/** Loaded for every test because of where it lies or what it is called. */
const loadedByPlace = (path: string) => /(^|\/)__mocks__\//.test(path) || /(^|\/)conftest\.py$/i.test(path);
const withoutEnding = (path: string) => path.replace(/\.[^./]+$/, "");

interface Judged {
  files: OwnCheckFile[];
  /** Every changed file that judges the work, named or not: what a run with
   * the checks as they were puts back. */
  judging: string[];
  /** Files were changed, and every one of them judges the work. */
  only: boolean;
  unread?: string;
}

/** What the work between two commits did to what judges it. `changed` is that
 * range's files (changedFiles). */
async function judge(git: WorkCopyGit, range: { from: string; to: string }, changed: readonly ChangedFile[], commands: readonly ProjectCommand[]): Promise<Judged> {
  if (changed.length === 0) return { files: [], judging: [], only: false };
  const read = (commit: string, path: string) => runGit(git.gitDir, ["show", "--no-textconv", `${commit}:${path}`], git.options());
  const list = async (args: string[]) => (await runGit(git.gitDir, args, git.options())).split("\0").filter(Boolean);
  const hunksOf = async (before: string, after: string) => parseHunks(await runGit(git.gitDir,
    ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--ignore-cr-at-eol", "-U0", "--inter-hunk-context=0", `${range.from}:${before}`, `${range.to}:${after}`], git.options()));

  const added = new Set(await list(["diff-tree", "-r", "--no-renames", "--diff-filter=A", "--name-only", "-z", range.from, range.to]));
  const gone = new Set(changed.filter((file) => file.absent === "deleted").map((file) => file.path));
  const there = new Set(await list(["ls-tree", "-r", "--full-tree", "--name-only", "-z", range.from]));

  // What the check commands run, as it was at the start. A build makes what is
  // checked, so what it names is the work's own.
  const start: string[] = [...KINDS];
  const named = new Set<string>();
  const programs = new Set<string>();
  /** The folders a command runs in, and those above them. */
  const folders = new Set<string>([""]);
  const started: string[][] = [];
  for (const command of commands.filter((found) => found.kind !== "build")) {
    for (let folder = command.cwdRel; folder !== "" && folder !== "."; folder = posix.dirname(folder)) folders.add(folder);
    const said = command.cmd.flatMap(words);
    start.push(...said);
    started.push([...command.cmd]);
    for (const word of said) named.add(inFolder(command.cwdRel, word));
  }
  // The setup prepares the work copy the checks run in, so it is one of them.
  let setup: string[] = [];
  if (there.has(SETUP_FILE)) {
    try {
      setup = setupCommand(await read(range.from, SETUP_FILE), process.platform) ?? [];
    } catch {
      // One that cannot be read runs nothing; a change to it is named below.
    }
    start.push(...RUN_BY_INSTALL, ...setup.flatMap(words));
    started.push(setup);
    for (const word of setup.flatMap(words)) named.add(inFolder("", word));
  }
  const scripts = new Set<string>();
  const inFolders = [...there].filter((path) => folders.has(folderOf(path)));
  for (const path of inFolders.filter((file) => isPackageFile(file) || isMakefile(file))) {
    const text = await read(range.from, path);
    const known = isMakefile(path) ? makefileOf(text).recipes : packageOf(text)?.scripts ?? {};
    for (const name of Object.keys(known)) scripts.add(name);
    for (const body of Object.values(reached(known, start))) {
      started.push(...commandsIn(body));
      for (const word of words(body)) {
        start.push(word);
        named.add(inFolder(folderOf(path), word));
      }
    }
  }
  for (const program of started.flatMap((command) => programsOf(command, scripts))) {
    programs.add(program);
    for (const other of READS[program] ?? []) programs.add(other);
  }
  // A program reads its file where it runs: a command's folder, or a package's.
  const places = new Set([...folders, ...[...there].filter(isCommandFile).map(folderOf)]);
  const programFile = (path: string) => places.has(folderOf(path)) && isProgramFile(path, programs);
  /** What the programs' files load. */
  const loaded = new Set<string>();
  const toRead = [...there].filter((path) => programFile(path) && !isCommandFile(path) && !namedAsTest(path));
  for (let path = toRead.pop(); path !== undefined && loaded.size < MOST_READ; path = toRead.pop()) {
    for (const text of loadedBy(await read(range.from, path))) {
      const found = ENDINGS.map((ending) => inFolder(folderOf(path!), `${text}${ending}`)).find((candidate) => there.has(candidate));
      if (found === undefined || loaded.has(found)) continue;
      loaded.add(found);
      // On from there only through settings: what a setup file loads is as
      // often the code the tests are about.
      if (isSettingsFile(found)) toRead.push(found);
    }
  }

  /** New, and like one a command names or a program loads but for its ending:
   * it may be taken for that one. */
  const known = new Set([...named, ...loaded].filter((path) => there.has(path)).map(withoutEnding));
  const standsFor = (path: string) => known.has(withoutEnding(path));

  /** `from` was a file's path as `file` writes it, and that file moved. */
  const movedFor = (file: string) => (from: string, to: string): boolean => {
    if (!from.startsWith(".") || !to.startsWith(".")) return false;
    const paths = (text: string) => ENDINGS.map((ending) => inFolder(folderOf(file), `${text.replace(/\.[cm]?js$/, "")}${ending}`)).concat(inFolder(folderOf(file), text));
    return paths(from).some((path) => gone.has(path)) && paths(to).some((path) => added.has(path));
  };

  // A test that only got another name a runner still collects, in its
  // folder, is still that test.
  const renamed = new Map<string, string>();
  if ([...gone].some(isTestFile)) {
    const fields = await list(["diff-tree", "-r", "-M", "--diff-filter=R", "--name-status", "-z", range.from, range.to]);
    for (let at = 0; at + 2 < fields.length; at += 3) renamed.set(fields[at + 1]!, fields[at + 2]!);
  }

  async function reasonFor({ path }: ChangedFile): Promise<OwnCheckReason | null> {
    const isTest = isTestFile(path);
    if (path === SETUP_FILE) return "command";
    if (added.has(path)) {
      // New: it judges nothing the work did not bring, unless a command or a
      // program that was there before now reads it.
      if (loadedByPlace(path) || standsFor(path)) return "added";
      if (isPackageFile(path) && setup.length > 0 && !folders.has(folderOf(path))) {
        const made = packageOf(await read(range.to, path));
        return made === null || Object.keys(reached(made.scripts, RUN_BY_INSTALL)).length > 0 ? "command" : null;
      }
      if (isCommandFile(path)) return folders.has(folderOf(path)) ? "command" : null;
      if (namedAsTest(path)) return null;
      if (programFile(path)) return "settings";
      return isSettingsFile(path) && settingsChange([{ removed: [], added: (await read(range.to, path)).split("\n") }]) ? "settings" : null;
    }
    if (named.has(path) && !namedAsTest(path)) return "command";
    if (gone.has(path)) {
      if (isCommandFile(path)) return "command";
      if (programFile(path) || loaded.has(path)) return "settings";
      if (!isTest) return isSettingsFile(path) && settingsChange([{ removed: (await read(range.from, path)).split("\n"), added: [] }]) ? "settings" : null;
      const now = renamed.get(path);
      if (now === undefined) return "deleted";
      if (folderOf(now) !== folderOf(path) || testMark(now) !== testMark(path)) return "moved";
      return testChange(await hunksOf(path, now), { path, moved: movedFor(path) });
    }
    if (isCommandFile(path)) {
      if (!isPackageFile(path) && !isMakefile(path)) return "command";
      const [before, after] = [await read(range.from, path), await read(range.to, path)];
      return (isPackageFile(path) ? packageChange(before, after, start, programs) : makeChange(before, after, start)) ? "command" : null;
    }
    if (!namedAsTest(path) && (programFile(path) || loaded.has(path))) return "settings";
    const hunks = await hunksOf(path, path);
    if (isSettingsFile(path) && settingsChange(hunks)) return "settings";
    return isTest ? testChange(hunks, { path, moved: movedFor(path) }) : null;
  }

  const relevant = changed.filter(({ path }) => path === SETUP_FILE || isTestFile(path) || isSettingsFile(path) || isCommandFile(path) || named.has(path) || programFile(path) || loaded.has(path) || (added.has(path) && standsFor(path)));
  if (relevant.length > MOST_READ) return { files: [], judging: [], only: false, unread: `${relevant.length} changed files would have to be read` };
  const files = (await inBatches(relevant, async (file): Promise<OwnCheckFile[]> => {
    const why = await reasonFor(file);
    return why === null ? [] : [{ path: file.path, why }];
  })).flat();
  const why = new Set(files.map((file) => file.path));
  // Of the files that are about more than the checks, only one that changed
  // for them: new code may need the rest.
  const judging = relevant.map((file) => file.path).filter((path) => why.has(path) || isTestFile(path)
    || (!isCommandFile(path) && (named.has(path) || programFile(path) || loaded.has(path))));
  // What a package.json asks for is in the lock files beside it; where no list
  // of dependencies changed, no new code needs another version than there was.
  const packages = new Set(judging.filter(isPackageFile).flatMap((path) => [folderOf(path), ""]));
  const dependenciesAt = async (commit: string, path: string, present: boolean) => (present ? [...packageOf(await read(commit, path))?.dependencies ?? [["", "unread"]]].sort().join() : "");
  let asks = changed.some((file) => /^(go\.mod|cargo\.toml)$/i.test(posix.basename(file.path)));
  for (const { path } of changed.filter((file) => isPackageFile(file.path))) {
    asks ||= await dependenciesAt(range.from, path, !added.has(path)) !== await dependenciesAt(range.to, path, !gone.has(path));
  }
  const locks = changed.map((file) => file.path).filter((path) => (packages.has(folderOf(path)) || !asks) && DEPENDENCY_LIST.test(posix.basename(path)));
  const all = new Set([...judging, ...locks]);
  return { files, judging: [...all], only: changed.every((file) => all.has(file.path)) };
}

const listed = (files: readonly OwnCheckFile[]): OwnChecks | null => (files.length ? { count: files.length, files: files.slice(0, OWN_CHECKS_KEPT) } : null);

/** What a run's work did to its own checks, and for each changed file that
 * judges it, the commit that has it as it was when the work started (null: it
 * was not there). */
export interface WorkOnChecks {
  own: OwnChecks | null;
  putBack: Map<string, string | null>;
  /** Whether everything this run changed is itself part of what judges it (a
   * new test too), or everything the whole piece of work did; missing when
   * that could not be told. */
  onlyChecks?: boolean;
}

/** What to name when the work does not pass the checks it started with: what
 * it did to them, and every other file that was put back for that run. */
export function withPutBack(own: OwnChecks | null, putBack: WorkOnChecks["putBack"]): OwnChecks {
  const seen = new Set(own?.files.map((file) => file.path));
  const more = [...putBack].filter(([path]) => !seen.has(path)).map(([path, commit]): OwnCheckFile =>
    ({ path, why: DEPENDENCY_LIST.test(posix.basename(path)) ? "command" : commit === null ? "new" : "extended" }));
  return listed([...(own?.files ?? []), ...(own && own.count > own.files.length ? [] : more)]) ?? { count: 0, files: [] };
}

/** Measured from where the work started and, for what an earlier run left in
 * the work copy, from where the run did (work-base.ts). */
export async function workOnChecks(git: WorkCopyGit, from: WorkBase, to: string, commands: readonly ProjectCommand[]): Promise<WorkOnChecks> {
  const between = (base: string, end: string) => changedFiles(git, { from: base, to: end });
  const pathsOf = (files: readonly ChangedFile[]) => new Set(files.map((file) => file.path));
  /** Files that are as they are in one of the merged-in commits, which had
   * changed them since `base`: others' work. */
  const others = async (base: string, merged: readonly string[]) => {
    const found = new Set<string>();
    for (const commit of merged) {
      const mine = pathsOf(await between(commit, to));
      for (const path of pathsOf(await between(base, commit))) if (!mine.has(path)) found.add(path);
    }
    return found;
  };
  const since = async (base: string, merged: readonly string[]) => {
    const files = await between(base, to);
    const theirs = merged.length ? await others(base, merged) : new Set<string>();
    return judge(git, { from: base, to }, files.filter((file) => !theirs.has(file.path)), commands);
  };
  const unread = (why: string): WorkOnChecks => ({ own: { count: 0, files: [], unread: why }, putBack: new Map() });
  const has = async (commit: string, paths: readonly string[]) => {
    const found = new Set<string>();
    for (let at = 0; at < paths.length; at += 200) {
      const names = await runGit(git.gitDir, ["ls-tree", "--full-tree", "--name-only", "-z", commit, "--", ...paths.slice(at, at + 200).map((path) => `:(literal)${path}`)], git.options());
      for (const name of names.split("\0").filter(Boolean)) found.add(name);
    }
    return found;
  };
  const whole = await since(from.base, from.merged);
  if (whole.unread !== undefined) return unread(whole.unread);
  const mine = from.start === null ? null : await since(from.start, [from.base, ...from.merged]);
  if (mine?.unread !== undefined) return unread(mine.unread);
  const files = new Map([...whole.files, ...(mine?.files ?? [])].map((file) => [file.path, file]));
  const paths = [...new Set([...whole.judging, ...(mine?.judging ?? [])])];
  const atBase = await has(from.base, paths);
  const putBack = new Map<string, string | null>(paths.map((path) => [path, atBase.has(path) ? from.base : null]));
  if (from.start !== null) {
    // What an earlier run added to the checks is this one's to pass too, but
    // not what it took from them, nor a file it brought that is no test.
    const before = await judge(git, { from: from.base, to: from.start }, await between(from.base, from.start), commands);
    if (before.unread !== undefined) return unread(before.unread);
    const taken = new Set(before.files.map((file) => file.path));
    for (const path of await has(from.start, paths)) {
      if (!taken.has(path) && (atBase.has(path) || (namedAsTest(path) && !loadedByPlace(path)))) putBack.set(path, from.start);
    }
  }
  // What is named and put back is of the whole piece of work. What a run is
  // credited with is its own part: source an earlier run left does not count.
  return { own: listed([...files.values()]), putBack, onlyChecks: whole.only || mine?.only === true };
}
