// The sandbox around commands Hattera itself runs that execute code a worker
// wrote: a project's checks, "Try it" and the setup of a work copy (the
// sandbox plan's 3.3). confine.ts holds the policy as pure rules; this
// prepares one run of it and cleans up after.
//
// Writable is the work copy, without its git folder, and a temp folder made
// for the run. A test has no need to write to git: a commit there would be
// one no worker made, and the settings and hooks there name programs that git
// starts later, outside any sandbox.
//
// Before a run:
// - files in the work copy that are also a file outside it (a hard link, as
//   some package managers make to a shared store) become the work copy's own.
//   The system decides by the name a file is opened with, so a write to the
//   name inside would change the file outside. Inside the sandbox no such
//   link can be made.
// - the sandbox is started once with nothing to do. A machine that has the
//   tool may still refuse it (user namespaces off; Hattera itself in a
//   sandbox, since they do not nest), and that must not look like a check
//   that failed.
// Anything that goes wrong here refuses the run, with the reason.
//
// What it does not do is in the plan's section 7 and in the page's own text;
// the ones to know here:
// - a command can use any port of this machine but Hattera's (a database the
//   tests use, but also a proxy, if the owner runs one). On Linux it has no
//   port but its own;
// - on macOS a command can see the names and numbers of the owner's other
//   processes, though not their arguments or environment, and a program that
//   speaks to launchd by itself (launchctl cannot be started or read) can
//   start, stop or switch off a job the owner has that is not running. It
//   can neither add one nor touch a running one;
// - a program that leaves its process group on macOS outlives the run. It
//   stays confined, and the temp folder is moved out of its reach before it
//   is removed.
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, utimes } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { ulid } from "../hdb/ulid.ts";
import { confine, confineMachine, openNetworkProblem, within, type CommandStart, type ConfineMachine, type ConfineNetwork, type ConfinePolicy } from "./confine.ts";
import { hiddenPlaces } from "./hidden-places.ts";
import { canonicalPath, realPath } from "./real-path.ts";
import { WorkspaceError } from "./workspaces.ts";
import type { SandboxView } from "../../shared/projects.ts";

const run = promisify(execFile);
const START_TIMEOUT_MS = 20_000;
const SCAN_TIMEOUT_MS = 5 * 60 * 1000;
const SCAN_OUTPUT_BYTES = 256 * 1024 * 1024;

export interface SandboxRun {
  /** The start, confined, in the folder `cwd`. */
  wrap(start: CommandStart, cwd: string): CommandStart;
  /** The environment with temp and cache folders in the run's own. */
  env(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Removes the run's temp folder. Never throws: the command has ended,
   * and how is what counts. */
  close(): Promise<void>;
}

export interface SandboxRequest {
  /** The work copy. */
  folder: string;
  /** The project's own folder: a work copy's git lives there. Read only. */
  project: string | null;
  network: ConfineNetwork;
}

export interface Sandbox {
  /** Whether this machine can confine a command, tried for real. */
  view(): Promise<SandboxView>;
  /** Prepares a run; throws a WorkspaceError that says why it cannot. */
  open(request: SandboxRequest): Promise<SandboxRun>;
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
}

/** The ports of this Hattera: its own, its webhooks' and its companion's
 * two, which pass requests on to it (companion/src/index.ts). */
export function hatteraPorts(port: number, webhookPort: number, env: NodeJS.ProcessEnv): number[] {
  const set = (value: string | undefined, otherwise: number) => (value !== undefined && /^\d+$/.test(value) ? Number(value) : otherwise);
  return [...new Set([port, webhookPort, set(env.OMB_COMPANION_PORT, 8810), set(env.OMB_CONTROL_PORT, 8811)])];
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
    PIP_CACHE_DIR: cache("pip"),
    UV_CACHE_DIR: cache("uv"),
    GOCACHE: cache("go-build"),
    ...(network === "open" ? {
      XDG_CACHE_HOME: join(temp, "cache"),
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

/** Makes each file in `folder` that is also a file outside it the folder's
 * own: a copy takes its name. Returns how many. */
export async function ownHardLinks(folder: string, keep: readonly string[]): Promise<number> {
  const { stdout } = await run("/usr/bin/find", [folder, "!", "-type", "d", "-links", "+1", "-print0"], { timeout: SCAN_TIMEOUT_MS, maxBuffer: SCAN_OUTPUT_BYTES, encoding: "utf8" });
  const linked = new Map<string, { names: string[]; links: number }>();
  for (const name of stdout.split("\0").filter(Boolean)) {
    if (keep.some((kept) => within(name, kept))) continue;
    const at = await lstat(name);
    // A link cannot be written, only replaced.
    if (at.isSymbolicLink()) continue;
    if (!at.isFile()) throw new Error(`${name} is not a plain file, and it is also one outside the work copy`);
    const id = `${at.dev}:${at.ino}`;
    const entry = linked.get(id) ?? { names: [], links: at.nlink };
    entry.names.push(name);
    linked.set(id, entry);
  }
  let own = 0;
  for (const { names, links } of linked.values()) {
    // All its names are in the folder.
    if (names.length === links) continue;
    for (const name of names) {
      const was = await lstat(name);
      const copy = join(dirname(name), `.hattera-${ulid()}`);
      try {
        await copyFile(name, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await utimes(copy, was.atime, was.mtime);
        await chmod(copy, was.mode & 0o777);
        await rename(copy, name);
      } catch (error) {
        await rm(copy, { force: true });
        throw error;
      }
      own += 1;
    }
  }
  return own;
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

  async function open(request: SandboxRequest): Promise<SandboxRun> {
    if (machine.tool === null) throw new Error(machine.reason);
    const folder = realPath(request.folder);
    const outer = await mkdtemp(join(tempRoot, "hattera-run-"));
    const temp = join(outer, "t");
    const close = async () => {
      try {
        // A program that outlived the run may write under the old name only,
        // so it cannot put a link in the way of what is removed here.
        const gone = join(outer, "gone");
        await rename(temp, gone);
        await removeTree(gone);
        await rm(outer, { recursive: true, force: true });
      } catch (error) {
        console.error(`[sandbox] the temp folder ${outer} of a confined run could not be removed: ${text(error)}`);
      }
    };
    await mkdir(join(temp, "cache"), { recursive: true });
    try {
      const git = join(folder, ".git");
      const keep = existsSync(git) ? [git] : [];
      const policy: ConfinePolicy = {
        writable: [folder, temp], keep, hidden: hiddenPlaces(home, [deps.dataDir, tempRoot]), readable: request.project === null ? [] : [canonicalPath(request.project)],
        network: request.network, closedPorts: deps.ports!,
      };
      const wrap = (start: CommandStart, cwd: string): CommandStart => {
        const confined = confine(machine, start, policy, cwd);
        if (!confined.ok) throw new WorkspaceError(409, refusal(confined.reason));
        return confined.start;
      };
      const env = (base: NodeJS.ProcessEnv) => sandboxEnv(base, temp, home, request.network);
      await ownHardLinks(folder, keep);
      const nothing = wrap({ file: "/bin/sh", args: ["-c", ":"] }, folder);
      await run(nothing.file, nothing.args, { cwd: folder, env: env({ PATH: "/usr/bin:/bin" }), timeout: START_TIMEOUT_MS }).catch((error: Error & { stderr?: string }) => {
        throw new Error(`${machine.tool} did not start: ${(error.stderr || error.message).trim().split("\n")[0]!.slice(0, 300)}`);
      });
      return { wrap, env, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  return {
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
          await (await open({ folder, project: null, network: "local" })).close();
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
