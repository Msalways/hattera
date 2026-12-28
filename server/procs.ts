// Cross-platform process spawning for the agent CLIs. Four Windows
// differences are exposed to drivers through this module:
//   1. CreateProcess can't exec npm .cmd/.bat shims or node-shebang scripts
//      directly. env-path resolves those to their real .exe / `node script`
//      entry without a shell, so quoting-sensitive JSON argv stays intact.
//   2. No process-group kill (kill(-pid) is POSIX) — taskkill /T reaps the
//      whole tree, CLI + its spawned MCP proxies alike.
//   3. Console apps spawned from the GUI shell flash a console window
//      unless windowsHide is set.
//   4. CreateProcess has a 32,767-character command-line limit. Keep prompt
//      bodies on stdin or in private files and fail clearly if a future
//      driver accidentally puts one back in argv.
import {
  spawn,
  execFile,
  type ChildProcess,
  type ChildProcessByStdio,
  type ExecFileOptions,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { join } from "node:path";
import { childEnv, DIRECT } from "./child-env.ts";
import { resolveCliSpawn, type ResolvedSpawn } from "./env-path.ts";
import type { SeenTree } from "./process-tree.ts";

export function resolveCli(cli: string, args: string[] = [], env?: NodeJS.ProcessEnv): ResolvedSpawn {
  return resolveCliSpawn(cli, args, env);
}

/** Leave headroom below CreateProcess' 32,767 UTF-16 code-unit limit for
 * libuv's quoting and environment-specific executable expansion. */
export const WINDOWS_SAFE_COMMAND_LINE_CHARS = 30_000;

/** Conservative size of the command line libuv will give CreateProcess.
 * JSON string quoting escapes every slash/quote case Windows quoting needs,
 * so this can over-count but cannot hide a dangerous launch. */
export function estimatedWindowsCommandLineChars(resolved: ResolvedSpawn): number {
  return [resolved.command, ...resolved.args].reduce(
    (total, value) => total + JSON.stringify(value).length + 1,
    0,
  );
}

export function assertSafeCliArgv(
  resolved: ResolvedSpawn,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  if (estimatedWindowsCommandLineChars(resolved) <= WINDOWS_SAFE_COMMAND_LINE_CHARS) return;
  const error = new Error(
    "agent CLI launch arguments exceed Windows' safe command-line limit; pass large prompts through stdin or a file",
  ) as NodeJS.ErrnoException;
  error.code = "ENAMETOOLONG";
  throw error;
}

// Only spawnCli establishes a private POSIX group. A plain spawned child
// (for example inside an MCP gate) may share our own group: never signal it.
const cliGroups = new WeakSet<ChildProcess>();
const stopping = new WeakMap<ChildProcess, Promise<boolean>>();
/** Every child spawnCli started that has not exited. Each leads a group of its
 * own, so nothing ends it with this process: not Ctrl+C, and not a restart
 * under a launcher that stays. */
const live = new Set<ChildProcess>();
let hooked = false;

function track(child: ChildProcess): void {
  live.add(child);
  child.once("exit", () => live.delete(child));
  child.once("error", () => { if (!child.pid) live.delete(child); });
  if (hooked) return;
  hooked = true;
  // The last chance, and a synchronous one: whatever stopLiveClis did not get
  // to, because the shutdown ran out of time, ends here.
  process.once("exit", () => {
    for (const left of live) {
      try {
        if (process.platform !== "win32" && left.pid && cliGroups.has(left)) process.kill(-left.pid, "SIGKILL");
        else left.kill("SIGKILL");
      } catch { /* already gone */ }
    }
  });
}

/** End every CLI still running, for a process that is about to exit. Their
 * owners closed them already; most exit on that alone and get a second for it.
 * The rest get SIGTERM, then SIGKILL: at most 4 s in all. */
export async function stopLiveClis(): Promise<void> {
  await Promise.all([...live].map(async (child) => {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 1_000);
      child.once("exit", () => { clearTimeout(timer); done(); });
    });
    await killCliTree(child, 2_000);
  }));
}

/** Who a CLI child works for: the thread a driver spawned it for. */
export interface CliProcessOwner {
  threadId?: string;
}

/** Told of every child spawnCli starts, before spawnCli returns, so a crash
 * cannot leave one unrecorded (P2-09: the process table and its orphan sweep at
 * the next start). Installed when the store opens, and notes nothing once it
 * is closed (hdb/store.ts). */
export interface CliProcessRecorder {
  /** `cwd`: the folder it was started in, when the spawn named one.
   * `treeKnown` false: nobody knows whether what it started has ended too;
   * `tree` is what is known of that. */
  spawned(child: { once(event: "exit", listener: (code: number | null, signal?: unknown, treeKnown?: boolean, tree?: SeenTree) => void): unknown }, spawn: { pid: number; pgid: number | null; owner: CliProcessOwner; cwd: string | null }): void;
}

let recorder: CliProcessRecorder | null = null;

export function setCliProcessRecorder(next: CliProcessRecorder | null): void {
  recorder = next;
}

/** The same for a child that another process of Hattera's started with
 * spawnCli and told this one of. Answers what to call when it is gone, with
 * whether all it started is as well. */
export function recordStartedElsewhere(pid: number, cwd: string): (treeKnown: boolean, tree?: SeenTree) => void {
  const child = new EventEmitter();
  recorder?.spawned(child, { pid, pgid: process.platform === "win32" ? null : pid, owner: {}, cwd });
  return (treeKnown, tree) => { child.emit("exit", null, null, treeKnown, tree); };
}

/** The environment of a CLI started in `cwd`, from the one it was given
 * (P2-20): a process in a workspace gets the component's commit identity
 * (rnd/spikes/SP-6-workspaces.md). Installed while the spine runs; returns
 * `env` unchanged outside workspaces. */
export type CliWorkspaceEnv = (cwd: string, env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;

let workspaceEnv: CliWorkspaceEnv | null = null;

export function setCliWorkspaceEnv(next: CliWorkspaceEnv | null): void {
  workspaceEnv = next;
}

/** What the same adds for a process that another one of Hattera's starts in
 * `cwd` (connections/program.ts). */
export function workspaceVariables(cwd: string): Record<string, string> {
  return Object.fromEntries(Object.entries(workspaceEnv?.(cwd, {}) ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** `env` is not optional: left out, Node hands the child this server's whole
 * environment, the owner's saved keys included (child-env.ts). An engine's
 * driver narrows its own; anything else passes childEnv(). */
type WithEnv<Options> = Options & { env: NodeJS.ProcessEnv };

/** The spawn options with the workspace environment applied. */
function inWorkspace(opts: WithEnv<SpawnOptions>): WithEnv<SpawnOptions> {
  const cwd = typeof opts.cwd === "string" ? opts.cwd : opts.cwd?.toString();
  if (!workspaceEnv || !cwd) return opts;
  const env = workspaceEnv(cwd, opts.env);
  return env === opts.env ? opts : { ...opts, env };
}

export function spawnCli(
  cli: string,
  args: string[],
  opts: WithEnv<SpawnOptions>,
  owner: CliProcessOwner = {},
): ChildProcessByStdio<Writable, Readable, Readable> {
  opts = inWorkspace(opts);
  const resolved = resolveCli(cli, args, opts.env);
  assertSafeCliArgv(resolved);
  const child = spawn(resolved.command, resolved.args, {
    ...opts,
    // posix: own process group so kill(-pid) reaps child MCP servers;
    // win32: taskkill /T does the reaping instead (see killCliTree)
    ...(process.platform === "win32" ? { windowsHide: true } : { detached: true }),
  }) as ChildProcessByStdio<Writable, Readable, Readable>; // callers always pipe all three
  if (process.platform !== "win32") cliGroups.add(child);
  track(child);
  // POSIX: the child leads its own group (detached), so its group id is its pid.
  const cwd = typeof opts.cwd === "string" ? opts.cwd : opts.cwd?.toString() ?? null;
  if (child.pid) recorder?.spawned(child, { pid: child.pid, pgid: process.platform === "win32" ? null : child.pid, owner, cwd: cwd || null });

  // A write to a dying child's stdin fails differently per platform, and one
  // of the ways is fatal. On POSIX the kill is synchronous, the stream is
  // already destroyed by the time anything writes, and the write throws into
  // the caller's try/catch. On Windows killCliTree goes through taskkill — a
  // subprocess — so there is a window where the child is dead but its pipe is
  // not, and a write during it errors *asynchronously* on the stream. No
  // driver listens for that, an unlistened stream error is an uncaught
  // exception, and the whole harness exits over one dead CLI. The error
  // carries no information the drivers don't already get from `close`, which
  // is where every one of them settles the turn — so it is swallowed, not
  // logged.
  child.stdin?.on("error", () => {});
  return child;
}

export function execCli(
  cli: string,
  args: string[],
  opts: WithEnv<ExecFileOptions>,
  cb: (err: Error | null, stdout: string, stderr?: string) => void,
): void {
  const resolved = resolveCli(cli, args, opts.env);
  try {
    assertSafeCliArgv(resolved);
  } catch (error) {
    queueMicrotask(() => cb(error instanceof Error ? error : new Error(String(error)), "", ""));
    return;
  }
  execFile(resolved.command, resolved.args, { ...opts, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) =>
    cb(err, stdout, stderr),
  );
}

/** The probe was ended by its own time limit, so it answered nothing: a slow
 * CLI, not a missing one. (Too much output also kills it, with a code.) */
export function probeTimedOut(error: Error | null): boolean {
  const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
  return failure?.killed === true && failure.code == null;
}

/** Human wording for a failed CLI spawn.
 *
 * Node reports these as bare errno strings — "spawn grok ENOENT" — which
 * reads as a crash. On a CLI spawn the common codes mean exactly one thing
 * each, and both are setup problems the user can fix, so say which. The
 * `setup` flag lets the UI offer "Install" instead of a "Retry" that is
 * guaranteed to fail the same way.
 *
 * Node also reports a missing working folder as the CLI's own ENOENT, so a
 * bot whose folder was moved or deleted read as "isn't installed" even
 * though the CLI was there (MOCA-309). Pass the spawn's `cwd` to tell the
 * two apart. */
type SpawnFailure = { message: string; setup: boolean };

export function describeSpawnFailure(err: NodeJS.ErrnoException, cli: string, cwd?: string): SpawnFailure {
  if (err.code === "ENOENT") {
    if (cwd && !existsSync(cwd))
      return { message: `This chat's working folder no longer exists: ${cwd}. Choose another folder in the bot's settings, or create it again.`, setup: false };
    return { message: `\`${cli}\` isn't installed, or isn't on this app's PATH`, setup: true };
  }
  if (err.code === "EACCES" || err.code === "EPERM")
    return { message: `\`${cli}\` isn't executable — check its file permissions`, setup: true };
  if (err.code === "ENAMETOOLONG")
    return {
      message: `\`${cli}\` received too much launch data for Windows; update this provider or pass its prompt through stdin/a file`,
      setup: false,
    };
  return { message: `spawn failed: ${err.message}`, setup: false };
}

/** Stop an owned CLI group, including helpers after its root exits. timeoutMs
 * is the TERM grace period; SIGKILL gets one further second to settle. Helpers
 * that deliberately detach into another group are outside this ownership. */
export function killCliTree(child: ChildProcess, timeoutMs = 5_000): Promise<boolean> {
  const existing = stopping.get(child);
  if (existing) return existing;
  const pid = child.pid;
  if (!pid) return Promise.resolve(true);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return Promise.resolve(false);

  const run = stopCliTree(child, pid, Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 5_000);
  stopping.set(child, run);
  // A failed attempt may be retried. Remember success so a delayed caller
  // cannot signal a reused PID/group after this child's group disappeared.
  void run.then((stopped) => { if (!stopped) stopping.delete(child); });
  return run;
}

async function stopCliTree(child: ChildProcess, pid: number, timeoutMs: number): Promise<boolean> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (process.platform !== "win32") {
    const group = cliGroups.has(child);
    const settled = () => {
      if (!exited()) return false;
      if (!group) return true;
      try {
        process.kill(-pid, 0);
        // A container without a reaping init can retain dead helpers as
        // zombies. They cannot run or write credentials, but kill(0) still
        // sees their group. Confirm every member is dead before releasing it.
        if (process.platform === "linux") {
          try {
            for (const entry of readdirSync("/proc")) {
              if (!/^\d+$/.test(entry)) continue;
              let stat: string;
              try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") continue;
                return false;
              }
              const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
              if (Number(fields[2]) === pid && fields[0] !== "Z" && fields[0] !== "X") return false;
            }
            return true;
          } catch { return false; }
        }
        return false;
      } catch (error) {
        // EPERM and other failures do not prove that the group is gone.
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    };
    const signal = (value: NodeJS.Signals) => {
      try {
        if (group) process.kill(-pid, value);
        else child.kill(value);
      } catch {
        try { child.kill(value); } catch { /* report uncertainty below */ }
      }
    };
    const wait = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (!settled()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
      }
      return true;
    };
    if (settled()) return true;
    signal("SIGTERM");
    if (await wait(timeoutMs)) return true;
    signal("SIGKILL");
    return wait(1_000);
  }

  if (exited()) return true;

  return new Promise((resolve) => {
    let timer: NodeJS.Timeout;
    let finished = false;
    const done = (stopped: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.off("close", closed);
      child.off("exit", closed);
      resolve(stopped);
    };
    const closed = () => done(true);
    child.once("close", closed);
    timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();

    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, env: childEnv({ pass: DIRECT }) }, (err) => {
      if (finished) return;
      if (!err) {
        // taskkill can finish before Node observes the process exit. Do not
        // report success until both have happened; callers may rename the
        // executable immediately. Conversely, inherited pipes can delay
        // close after exit, so a confirmed exit need not wait for those pipes.
        if (exited()) done(true);
        else child.once("exit", closed);
        return;
      }
      try {
        // taskkill is unavailable or the tree lookup failed. At least stop
        // the process we own instead of leaving the entire turn running.
        child.kill();
      } catch {
        /* already gone */
      }
    });
  });
}

/** Per-turn broker channel: unix socket on POSIX, named pipe on Windows
 * (Node can't listen on a filesystem socket path there — EACCES). */
export function brokerSocketPath(dataDir: string, tag: string): string {
  return process.platform === "win32"
    // Named pipes share a global namespace; DATA_DIR cannot isolate two
    // concurrent app instances the way a POSIX socket directory does.
    ? `\\\\.\\pipe\\openmausbot-perm-${process.pid}-${tag}`
    : join(dataDir, `perm-${tag}.sock`);
}
