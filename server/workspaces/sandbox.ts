// The sandbox around commands Hattera itself runs that execute code a worker
// wrote: a project's checks, "Try it" and the setup of a work copy (the
// sandbox plan's 3.3). confine.ts holds the policy as pure rules; this
// prepares one run of it and cleans up after.
//
// Writable is the work copy and a temp folder made for the run. In the work
// copy the names that decide what runs later outside any sandbox are not,
// at any depth and whether they are there or not: git's, the engines', an
// editor's, a shell's (tool-config-files.ts, and protected-files.ts for the
// ways around a name). A test has no need to write to git either: a commit
// there would be one no worker made.
//
// Before a run:
// - files in the work copy that are also a file outside it (a hard link, as
//   some package managers make to a shared store) become the work copy's own.
//   The system decides by the name a file is opened with, so a write to the
//   name inside would change the file outside. Inside the sandbox no such
//   link can be made, so it is done once for a work copy, and again after its
//   setup.
// - the sandbox is started once with nothing to do. A machine that has the
//   tool may still refuse it (user namespaces off; osascript blocked by a
//   company's rules; Hattera itself in a sandbox, since they do not nest),
//   and that must not look like a check that failed.
// After it, every process still in the run's sandbox is ended, and what it did
// to a protected file is undone by taking the file out (`ended`).
// Anything that goes wrong here refuses the run, with the reason.
//
// What it does not do is in the plan's section 7 and in the page's own text;
// the ones to know here:
// - a command can use any port of this machine but Hattera's (a database the
//   tests use, but also a proxy, if the owner runs one). On Linux it has no
//   port but its own;
// - on macOS a command can see the names and numbers of the owner's other
//   processes, though not their arguments or environment.
import { execFile } from "node:child_process";
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { childEnv, DIRECT } from "../child-env.ts";
import { ulid } from "../hdb/ulid.ts";
import { confine, confineMachine, openNetworkProblem, within, type CommandStart, type ConfineMachine, type ConfineNetwork, type ConfinePolicy } from "./confine.ts";
import { GitError, runGit } from "./git.ts";
import { hiddenPlaces, SYSTEM_PLACES } from "./hidden-places.ts";
import { PROCESSES_IN_SANDBOX, SWAP_FOR_CLONE } from "./mac-scripts.ts";
import { changesSince, protectedFiles, type ProtectedFiles } from "./protected-files.ts";
import { projectPlaces, toolchain, type Toolchain } from "./readable-places.ts";
import { canonicalPath, pathOnDisk } from "./real-path.ts";
import { PACKAGES_CACHES, PACKAGES_FOLDER, TOOL_CONFIG_NAMES } from "./tool-config-files.ts";
import { WorkspaceError } from "./workspaces.ts";
import { ownerAccount, posixShell } from "../terminal/env.ts";
import type { SandboxPreparing, SandboxView } from "../../shared/projects.ts";

const run = promisify(execFile);
const START_TIMEOUT_MS = 60_000;
/** What PROCESSES_IN_SANDBOX says when it did not get to an end. */
const NOT_ENDED = "not ended";
/** The name xcrun looks for in a temp folder. */
const XCRUN_CACHE = "xcrun_db";
/** How long one answer of the owner's login shell is good for. */
const TOOLS_KEPT_MS = 5 * 60 * 1000;
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const SCAN_OUTPUT_BYTES = 256 * 1024 * 1024;

/** What a command left when it ended. */
export interface LeftBehind {
  /** Programs still running in the sandbox, now ended. */
  programs: string[];
  /** Protected files of the work copy that are new or not as they were, new
   * folders of packages, and changed files that git ignores and that say what
   * a common command runs; now taken out. */
  planted: string[];
  /** Programs kept starting faster than they could be ended: the work copy
   * may still change. No command of Hattera's runs there until they are
   * gone, which the next one looks for first. */
  unsettled?: true;
}

export interface SandboxRun {
  /** The command, started confined in the folder `cwd`: the program itself,
   * found on the run's PATH, without a login shell around it. */
  start(argv: readonly string[], cwd: string): CommandStart;
  /** What it starts with: the environment asked for, the owner's PATH and
   * tools, and temp and cache folders in the run's own. */
  env: NodeJS.ProcessEnv;
  /** Ends what a command left running. After it nothing of the run can
   * change the work copy. */
  ended(): Promise<LeftBehind>;
  /** Removes the run's temp folder, and what may still run. Never throws:
   * the command has ended, and how is what counts. */
  close(): Promise<void>;
}

export interface SandboxRequest {
  /** The work copy. */
  folder: string;
  /** The project's own folder, and its git folder in it, where a work copy's
   * git lives. Of the project only that is readable, and installed packages
   * the work copy has links to: what else is there, ignored files with
   * passwords among it, is the owner's to open. */
  project: { folder: string; gitDirName: string } | null;
  /** What the owner opened to this project's commands. Read only. */
  readable: readonly string[];
  network: ConfineNetwork;
  env: NodeJS.ProcessEnv;
  /** Which of these files of the work copy, relative to it, the clean check
   * after a command does not see (GitKind.unseen). Null where there is no
   * such check: a setup, or a folder without git. */
  unseen: ((paths: string[]) => Promise<string[]>) | null;
  /** The run fills the work copy (setup): it may write installed packages,
   * and what is known of its files is not true afterwards. */
  fills?: boolean;
}

export interface Sandbox {
  /** Whether this machine can confine a command, tried for real. */
  view(): Promise<SandboxView>;
  /** Prepares a run; throws a WorkspaceError that says why it cannot. */
  open(request: SandboxRequest): Promise<SandboxRun>;
  /** What a setup installed in the work copy, folders in it, which no check
   * may change from now on. Kept in Hattera's data folder. */
  installed(folder: string, folders: readonly string[]): void;
  /** How far a work copy of the project is with making its files its own, or
   * null when none is. */
  preparing(project: string): SandboxPreparing | null;
}

export interface SandboxDeps {
  /** Hattera's data folder. */
  dataDir: string;
  /** Hattera's own ports. When they are not known nothing is confined: a
   * command could then reach them. */
  ports?: readonly number[];
  home?: string;
  /** The folder the runs' temp folders are made in, hidden otherwise. */
  temp?: string;
  machine?: ConfineMachine;
  /** Asks the owner's login shell; tests pass their own answer. */
  tools?: (env: NodeJS.ProcessEnv) => Promise<Toolchain>;
  /** Folders to look for a tool in after those that shell names, as a
   * command outside the sandbox has them (checks.ts). They are on PATH only:
   * which of them can be read is still readable-places.ts's to say. */
  foundTools?: () => string;
}

/** The ports of this Hattera: its own, its webhooks' and its companion's
 * two, which pass requests on to it (companion/src/index.ts). */
export function hatteraPorts(port: number, webhookPort: number, env: NodeJS.ProcessEnv): number[] {
  const set = (value: string | undefined, otherwise: number) => (value !== undefined && /^\d+$/.test(value) ? Number(value) : otherwise);
  return [...new Set([port, webhookPort, set(env.OMB_COMPANION_PORT, 8810), set(env.OMB_CONTROL_PORT, 8811)])];
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Something has this name, a link to nothing too. */
function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The folder the project's own git settings point its hooks at, when it is
 * in the work copy: git runs what is in it at the owner's next commit. */
async function hooksFolders(folder: string, project: { folder: string; gitDirName: string }): Promise<string[]> {
  let named: string;
  try {
    // Asked of the project's own git folder: a worker cannot write there.
    named = (await runGit(join(project.folder, project.gitDirName), ["config", "--local", "--type=path", "--get", "core.hooksPath"])).trim();
  } catch (error) {
    // Exit 1 is git's "not set"; 128, no repository there.
    if (error instanceof GitError && (error.exitCode === 1 || error.exitCode === 128)) return [];
    throw error;
  }
  const path = resolve(folder, named);
  return named !== "" && path !== folder && within(path, folder) ? [path] : [];
}

const CACHE_NAMES = PACKAGES_CACHES.map(({ name }) => name);

/** The folders of node's packages among them that are folders of the work
 * copy, not links to another place's. */
const packageFolders = (paths: readonly string[]) => paths.filter((path) => basename(path).toLowerCase() === PACKAGES_FOLDER && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true);

/** Whether anything at or in the path changed, in any way, after `stamp`. */
async function holdsNewer(path: string, stamp: string): Promise<boolean> {
  return (await run("/usr/bin/find", [path, "-cnewer", stamp, "-print", "-quit"], { timeout: SCAN_TIMEOUT_MS, env: childEnv({ pass: DIRECT }) })).stdout !== "";
}

/** Where pnpm keeps the owner's packages, or null. */
function pnpmStore(env: NodeJS.ProcessEnv, home: string): string | null {
  return [...(env.PNPM_HOME ? [join(env.PNPM_HOME, "store")] : []), join(home, "Library", "pnpm", "store"), join(home, ".local", "share", "pnpm", "store")].find(existsSync) ?? null;
}

export const refusal = (why: string) => `this project's commands run in a sandbox only, and this one could not be started in one: ${why}`;

/** The temp folder and the caches of ordinary tools, in the run's folder:
 * the home folder cannot be written, so each tool has to be told.
 *
 * A cache is also where a tool finds what it downloaded earlier (pnpm the
 * very version of itself a project asks for), and without a network it cannot
 * download that again. So with none, only those are moved that a tool must
 * write and can do without; the others are read where they are. */
export function sandboxEnv(base: NodeJS.ProcessEnv, temp: string, home: string, network: ConfineNetwork, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const cache = (name: string) => join(temp, "cache", name);
  const owners = base.XDG_CACHE_HOME ?? join(home, ".cache");
  return {
    ...base,
    TMPDIR: temp, TMP: temp, TEMP: temp,
    npm_config_cache: cache("npm"),
    // The owner's own holds registry tokens and cannot be read, which npm
    // and pnpm take for an error; a file that is not there is none.
    npm_config_userconfig: join(temp, "npmrc"),
    // It asks the registry whether npm itself is out of date, and waits.
    npm_config_update_notifier: "false",
    PIP_CACHE_DIR: cache("pip"),
    UV_CACHE_DIR: cache("uv"),
    GOCACHE: cache("go-build"),
    // The owner's git settings are closed; a work copy's identity is given to
    // git by the environment.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // Its installer writes git hooks, which are protected; without this a
    // setup of a project that uses it fails.
    HUSKY: "0",
    ...(network === "open" ? {
      XDG_CACHE_HOME: join(temp, "cache"),
      // The second for pnpm before version 11.
      pnpm_config_store_dir: cache("pnpm-store"),
      npm_config_store_dir: cache("pnpm-store"),
      YARN_CACHE_FOLDER: cache("yarn"),
      YARN_GLOBAL_FOLDER: cache("yarn-berry"),
      BUN_INSTALL_CACHE_DIR: cache("bun"),
      // Programs the owner downloaded, which these tools look for under
      // XDG_CACHE_HOME: read where they are.
      COREPACK_HOME: base.COREPACK_HOME ?? join(owners, "node", "corepack"),
      ...(platform === "linux" ? { PLAYWRIGHT_BROWSERS_PATH: base.PLAYWRIGHT_BROWSERS_PATH ?? join(owners, "ms-playwright") } : {}),
    } : {}),
    // git status would try to refresh the index, which it may not write.
    GIT_OPTIONAL_LOCKS: "0",
  };
}

/** Files copied at once. */
const COPIES_AT_ONCE = 32;

/** The files in `folder`, but for what is in `keep`, that are also a file
 * outside it. */
async function linkedOutside(folder: string, keep: readonly string[]): Promise<string[]> {
  const { stdout } = await run("/usr/bin/find", [folder, "!", "-type", "d", "-links", "+1", "-print0"], { timeout: SCAN_TIMEOUT_MS, maxBuffer: SCAN_OUTPUT_BYTES, encoding: "utf8", env: childEnv({ pass: DIRECT }) });
  const linked = new Map<string, { names: string[]; links: number }>();
  await each(stdout.split("\0").filter((name) => name && !keep.some((kept) => within(name, kept))), async (name) => {
    const at = await lstat(name);
    // A link cannot be written, only replaced.
    if (at.isSymbolicLink()) return;
    if (!at.isFile()) throw new Error(`${name} is not a plain file, and it is also one outside the work copy`);
    const id = `${at.dev}:${at.ino}`;
    const entry = linked.get(id) ?? { names: [], links: at.nlink };
    entry.names.push(name);
    linked.set(id, entry);
  });
  // Those with all their names in the folder stay as they are.
  return [...linked.values()].filter((entry) => entry.names.length < entry.links).flatMap((entry) => entry.names);
}

/** Fewer linked files than this in a folder are copied one by one. */
const WORTH_A_CLONE = 50;

/** Puts clones in the place of the folders at the top of `folder` that hold
 * many of `names`. Whether it did, or could not, is for the next look to
 * find out: a disk that cannot clone is no failure. */
async function cloneFolders(starter: string, folder: string, names: readonly string[]): Promise<void> {
  const count = new Map<string, number>();
  for (const name of names) {
    const [top, ...rest] = name.slice(folder.length + 1).split("/");
    if (rest.length) count.set(top!, (count.get(top!) ?? 0) + 1);
  }
  const pairs = [...count].filter(([, many]) => many >= WORTH_A_CLONE).map(([top]) => [join(folder, top), join(folder, `.hattera-${ulid()}`)]);
  if (pairs.length === 0) return;
  try {
    await run(starter, ["-l", "JavaScript", "-e", SWAP_FOR_CLONE, ...pairs.flat()], { timeout: SCAN_TIMEOUT_MS, env: childEnv({ pass: DIRECT }) });
  } catch (error) {
    console.warn(`[sandbox] ${folder}: copying file by file, since the disk made no clone: ${(error as { stderr?: string }).stderr?.trim() || text(error).split("\n")[0]!}`);
  } finally {
    for (const [, old] of pairs) if (isThere(old!)) await removeTree(old!);
  }
}

/** Makes each file in `folder` that is also a file outside it the folder's
 * own: a copy takes its name. Returns how many; tells `progress` meanwhile.
 * `starter`: macOS's osascript, which clones whole folders at once. */
export async function ownHardLinks(folder: string, keep: readonly string[], progress?: (at: SandboxPreparing) => void, starter?: string): Promise<number> {
  const all = await linkedOutside(folder, keep);
  if (all.length === 0) return 0;
  progress?.({ done: 0, files: all.length });
  let names = all;
  if (starter !== undefined && all.length >= WORTH_A_CLONE) {
    await cloneFolders(starter, folder, all);
    names = await linkedOutside(folder, keep);
  }
  let done = Math.max(0, all.length - names.length);
  progress?.({ done, files: all.length });
  await each(names, async (name) => {
    const was = await lstat(name);
    const copy = join(dirname(name), `.hattera-${ulid()}`);
    try {
      await copyFile(name, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      // A copy the disk makes by reference has both already.
      const is = await lstat(copy);
      if (is.mtimeMs !== was.mtimeMs) await utimes(copy, was.atime, was.mtime);
      if (is.mode !== was.mode) await chmod(copy, was.mode & 0o777);
      await rename(copy, name);
    } catch (error) {
      await rm(copy, { force: true });
      throw error;
    }
    done += 1;
    progress?.({ done, files: all.length });
  });
  return all.length;
}

/** Works through the items, COPIES_AT_ONCE at a time. After a failure no
 * more is begun, and it rejects once what was begun has ended. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | null = null;
  const lane = async () => {
    while (next < items.length && failed === null) await work(items[next++]!).catch((error: unknown) => { failed ??= { error }; });
  };
  await Promise.all(Array.from({ length: Math.min(COPIES_AT_ONCE, items.length) }, lane));
  if (failed !== null) throw (failed as { error: unknown }).error;
}

/** pnpm's store as a command without a network can use it. The packages are
 * the owner's, by link; the store's index is a copy, since SQLite reads a
 * database in a folder it cannot write only while someone else has it open. */
export async function pnpmStoreView(store: string, into: string): Promise<void> {
  for (const version of await readdir(store, { withFileTypes: true })) {
    if (!version.isDirectory()) continue;
    await mkdir(join(into, version.name), { recursive: true });
    for (const entry of await readdir(join(store, version.name))) {
      const from = join(store, version.name, entry);
      const to = join(into, version.name, entry);
      if (entry.startsWith("index.db")) await copyFile(from, to, constants.COPYFILE_FICLONE).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      else await symlink(from, to);
    }
  }
}

/** Deletes a folder whatever a command left in it, read-only folders too.
 * Links are not followed. */
async function removeTree(folder: string): Promise<void> {
  const open = async (path: string): Promise<void> => {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await open(join(path, entry.name));
  };
  await open(folder);
  await rm(folder, { recursive: true, force: true });
}

export function createSandbox(deps: SandboxDeps): Sandbox {
  const home = deps.home ?? homedir();
  const tempRoot = canonicalPath(deps.temp ?? tmpdir());
  const machine: ConfineMachine = deps.ports === undefined ? { tool: null, reason: "Hattera's own port is not known here" } : deps.machine ?? confineMachine(process.platform, existsSync);

  let works = false;

  /** Work copies whose files are their own. */
  const own = new Set<string>();
  const preparing = new Map<string, Map<string, SandboxPreparing>>();
  /** One answer of the login shell for a while: a try opens a run for every
   * command. */
  let tools: { at: number; answer: Promise<Toolchain> } | null = null;
  const askTools = (env: NodeJS.ProcessEnv): Promise<Toolchain> => {
    if (tools === null || Date.now() - tools.at > TOOLS_KEPT_MS) {
      const answer = deps.tools ? deps.tools(env) : toolchain(posixShell(ownerAccount()), env, home, join(deps.dataDir, "apple-tools", XCRUN_CACHE));
      tools = { at: Date.now(), answer };
      answer.catch(() => { tools = null; });
    }
    return tools.answer;
  };

  async function ownFiles(folder: string, keep: readonly string[], project: string): Promise<void> {
    if (own.has(folder)) return;
    const here = preparing.get(project) ?? new Map<string, SandboxPreparing>();
    preparing.set(project, here);
    try {
      await ownHardLinks(folder, keep, (at) => here.set(folder, at), machine.tool === "sandbox-exec" ? machine.starter : undefined);
      own.add(folder);
    } finally {
      here.delete(folder);
      if (here.size === 0 && preparing.get(project) === here) preparing.delete(project);
    }
  }

  /** Work copies something of an earlier run may still change, and by which
   * folders its programs are known. */
  const unsettledIn = new Map<string, { temp: string; outer: string; before: ProtectedFiles; hooks: readonly string[]; packages: readonly string[] | null; unseen: SandboxRequest["unseen"]; stamp: string }>();

  /** Takes out of the work copy, into `into`, what a command changed that
   * would decide what runs later (LeftBehind.planted), and gives the names.
   * What it wrote in the caches of installed packages goes as well, without
   * a word: tools do so in every run. */
  async function takeOut(folder: string, before: ProtectedFiles, hooks: readonly string[], packages: readonly string[] | null, unseen: SandboxRequest["unseen"], stamp: string, into: string): Promise<string[]> {
    const changes = changesSince(before, await protectedFiles(folder, hooks));
    const changed = [...changes.files, ...(packages === null ? [] : [...changes.packages, ...(unseen === null || changes.commands.length === 0 ? [] : (await unseen(changes.commands.map((path) => relative(folder, path)))).map((path) => join(folder, path)))])];
    const caches = packageFolders(packages ?? []).flatMap((at) => CACHE_NAMES.map((name) => join(at, name))).filter(isThere);
    const written = [];
    for (const cache of caches) if (await holdsNewer(cache, stamp)) written.push(cache);
    for (const [index, path] of [...changed, ...written].entries()) if (isThere(path)) await rename(path, join(into, `planted-${index}-${ulid()}`));
    return changed.map((path) => relative(folder, path));
  }

  const installedFile = join(deps.dataDir, "sandbox-installed.json");
  const readInstalled = (): Record<string, string[]> => {
    if (!existsSync(installedFile)) return {};
    return JSON.parse(readFileSync(installedFile, "utf8")) as Record<string, string[]>;
  };
  const installedIn = (folder: string): string[] => (readInstalled()[folder] ?? []).map((name) => join(folder, name)).filter(isThere);

  /** Ends every program of the sandbox of these folders. On Linux a run's
   * processes end with it: they have a process space of their own. */
  async function endPrograms(temp: string, outer: string): Promise<{ left: string[]; settled: boolean }> {
    if (machine.tool !== "sandbox-exec") return { left: [], settled: true };
    const { stdout } = await run(machine.starter, ["-l", "JavaScript", "-e", PROCESSES_IN_SANDBOX, temp, outer, "kill"], { timeout: START_TIMEOUT_MS, env: childEnv({ pass: DIRECT }) });
    const lines = stdout.split("\n").filter(Boolean);
    return { left: lines.filter((line) => line !== NOT_ENDED), settled: !lines.includes(NOT_ENDED) };
  }

  /** Refuses a work copy that something of an earlier run may still change,
   * once more trying to end it. */
  async function settle(folder: string): Promise<void> {
    const at = unsettledIn.get(folder);
    if (at === undefined) return;
    if (!(await endPrograms(at.temp, at.outer)).settled) throw new Error("programs an earlier command left running here keep starting anew, so this work copy may change at any time; restart the computer to be rid of them");
    // What it did to the protected files meanwhile was never looked at.
    await takeOut(folder, at.before, at.hooks, at.packages, at.unseen, at.stamp, at.outer);
    unsettledIn.delete(folder);
    await removeTree(at.outer);
  }

  async function open(request: SandboxRequest): Promise<SandboxRun> {
    if (machine.tool === null) throw new Error(machine.reason);
    // As the disk spells it: the system judges by that.
    const folder = pathOnDisk(request.folder);
    await settle(folder);
    const hooks = request.project === null ? [] : await hooksFolders(folder, request.project);
    const before = await protectedFiles(folder, hooks);
    if (before.links.length) {
      throw new Error(`${before.links.map((path) => relative(folder, path)).join(", ")} ${before.links.length === 1 ? "is a link" : "are links"}, and ${before.links.length === 1 ? "configures" : "configure"} git, an engine or a shell. Such a name may only be a link straight to another such file of this work copy (as CLAUDE.md to AGENTS.md); make each a file of its own`);
    }
    const keep = [...new Set([...TOOL_CONFIG_NAMES.map((name) => join(folder, name)), ...before.paths, ...hooks])];
    const packages = request.fills ? null : [...new Set([...before.packages, ...installedIn(folder)])];
    const outer = await mkdtemp(join(tempRoot, "hattera-run-"));
    const temp = join(outer, "t");
    // What a check changes from here on is newer than this file.
    const stamp = join(outer, "stamp");
    /** Something was started since its programs were last looked for. */
    let started = false;
    let unsettled = false;
    const programs = async (): Promise<string[]> => {
      const { left, settled } = await endPrograms(temp, outer);
      unsettled = !settled;
      started = false;
      return left;
    };
    const close = async () => {
      if (request.fills) own.delete(folder);
      const failed = (what: string) => (error: unknown) => console.error(`[sandbox] ${what} of a confined run (${outer}): ${(error as { stderr?: string }).stderr?.trim() || text(error).split("\n")[0]!}`);
      if (started || unsettled) {
        // What cannot be ended, or not be looked for, may still be there.
        await programs().catch((error: unknown) => { unsettled = true; failed("what was left running could not be ended")(error); });
        if (unsettled) {
          // Its folders stay, by which its programs are found again.
          unsettledIn.set(folder, { temp, outer, before, hooks, packages, unseen: request.unseen, stamp });
          return;
        }
      }
      try {
        // Under another name nothing that is left could write to it.
        const gone = join(outer, "gone");
        await rename(temp, gone);
        await removeTree(gone);
        await rm(outer, { recursive: true, force: true });
      } catch (error) {
        failed("the temp folder could not be removed")(error);
      }
    };
    await mkdir(join(temp, "cache"), { recursive: true });
    await writeFile(stamp, "");
    try {
      if (request.fills) own.delete(folder);
      const { env: owners, readable, xcrunCache } = await askTools(request.env);
      const base = { ...request.env, ...owners };
      const found = deps.foundTools?.();
      if (found) base.PATH = [base.PATH, found].filter(Boolean).join(delimiter);
      const store = request.network === "local" ? pnpmStore(base, home) : null;
      if (store !== null) await pnpmStoreView(store, join(temp, "cache", "pnpm-store"));
      // What Apple's tool finder has found, asked outside (apple-tools.ts).
      if (xcrunCache !== undefined) await copyFile(xcrunCache, join(temp, XCRUN_CACHE)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      const env = { ...sandboxEnv(base, temp, home, request.network), ...(store !== null ? { pnpm_config_store_dir: join(temp, "cache", "pnpm-store") } : {}) };
      const policy: ConfinePolicy = {
        writable: [folder, temp], keep, keepNames: { folder, names: TOOL_CONFIG_NAMES, except: PACKAGES_FOLDER },
        packages: packages === null ? null : { within: folder, name: PACKAGES_FOLDER, folders: packages, caches: CACHE_NAMES }, hidden: hiddenPlaces(home, [deps.dataDir], tempRoot),
        readable: [...readable, ...request.readable.map((path) => canonicalPath(path)), ...(request.project === null ? [] : await projectPlaces(folder, request.project)), ...(machine.tool === "sandbox-exec" ? SYSTEM_PLACES.map(({ path }) => path) : [])],
        network: request.network, closedPorts: deps.ports!,
      };
      const start = (argv: readonly string[], cwd: string): CommandStart => {
        // The shell only finds the program on PATH, and says so with its usual
        // exit codes when it cannot. It reads no startup file.
        const confined = confine(machine, { file: "/bin/sh", args: ["-c", 'exec "$@"', "hattera-check", ...argv] }, policy, cwd);
        if (!confined.ok) throw new WorkspaceError(409, refusal(confined.reason));
        started = true;
        return confined.start;
      };
      // A mount needs something to cover, so there the caches are made first.
      if (machine.tool === "bwrap") for (const at of packageFolders(packages ?? [])) for (const cache of CACHE_NAMES) await mkdir(join(at, cache), { recursive: true });
      await ownFiles(folder, keep, request.project?.folder ?? folder);
      const nothing = start(["/bin/sh", "-c", ":"], folder);
      // Hattera's own, and it starts nothing.
      started = false;
      await run(nothing.file, nothing.args, { cwd: folder, env, timeout: START_TIMEOUT_MS }).catch((error: Error & { stderr?: string }) => {
        throw new Error(`${machine.tool} did not start: ${(error.stderr || error.message).trim().split("\n")[0]!.slice(0, 300)}`);
      });
      const ended = async (): Promise<LeftBehind> => {
        const left = await programs();
        // While something may still change them, there is no use in looking.
        if (unsettled) return { programs: left, planted: [], unsettled: true };
        return { programs: left, planted: await takeOut(folder, before, hooks, packages, request.unseen, stamp, temp) };
      };
      return { start, env, ended, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  return {
    installed(folder, folders) {
      const at = pathOnDisk(folder);
      // Work copies that are gone leave the list with the next one's entry.
      const known = Object.fromEntries(Object.entries(readInstalled()).filter(([path]) => path !== at && existsSync(path)));
      const temporary = `${installedFile}.${ulid()}`;
      mkdirSync(deps.dataDir, { recursive: true });
      writeFileSync(temporary, JSON.stringify(folders.length ? { ...known, [at]: folders } : known), { mode: 0o600 });
      renameSync(temporary, installedFile);
    },
    preparing(project) {
      const all = [...(preparing.get(project)?.values() ?? [])];
      return all.length ? { done: all.reduce((sum, at) => sum + at.done, 0), files: all.reduce((sum, at) => sum + at.files, 0) } : null;
    },
    async open(request) {
      try {
        return await open(request);
      } catch (error) {
        throw error instanceof WorkspaceError ? error : new WorkspaceError(409, refusal(text(error)));
      }
    },
    async view() {
      if (machine.tool === null) return { available: false, reason: machine.reason };
      // What worked once is not tried again; what did not may be put right
      // while Hattera runs.
      if (!works) {
        const folder = await mkdtemp(join(tempRoot, "hattera-try-"));
        try {
          await (await open({ folder, project: null, readable: [], network: "local", env: { PATH: "/usr/bin:/bin", HOME: home }, unseen: null })).close();
          works = true;
        } catch (error) {
          return { available: false, reason: text(error) };
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      }
      return { available: true, openNetwork: openNetworkProblem(machine.tool) === null };
    },
  };
}
