// `run_checks` (P2-22, invariant 13, Q53): Hattera runs a project's own
// commands (build, test, lint, typecheck, check) in a workspace at its
// current commit. Never a command string from a model: the commands are the
// project record's argument lists, and the only thing a caller may add is a
// test filter, one checked argument. Each command:
// - runs with a time limit (the command's own, else DEFAULT_TIMEOUT_MS),
//   in its folder under the workspace, with the terminal's allowlisted
//   environment plus the component's commit identity;
// - leaves an append-only evidence row and its full output as a blob;
// - comes back reduced: exit code, duration, failures with their first
//   lines, the last lines, and the evidence id (reduce.ts).
//
// On macOS and Linux a command starts through the owner's login shell, so it
// finds the tools the owner's profile puts on PATH, the way the Terminal tab
// does. The shell is given a fixed script, `exec "$@"`, and the arguments as
// separate words: nothing is ever joined into a shell string.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { ownerAccount, posixShell } from "../terminal/env.ts";
import { PROJECT_COMMAND_KINDS, type ProjectCommand, type ProjectCommandKind } from "../../shared/projects.ts";
import type { BlobStore } from "./blobs.ts";
import { runGit } from "./git.ts";
import { worktreeAdminDir } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import { reduceOutput, type Failure } from "./reduce.ts";
import { WorkspaceError, type WorkspaceStore } from "./workspaces.ts";

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** What one command's output may hold in memory; the rest is cut (and the
 * evidence says so). */
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** What a model reads of one run_checks call, all commands together. */
export const CHECKS_TEXT_LIMIT = 4_000;
const KILL_GRACE_MS = 5_000;

/** A test filter: one argument, no option, no shell meaning. */
const FILTER = /^[\w./:@ -]{1,200}$/;

export interface CheckRequest {
  workspaceId: string;
  /** The run the checks are for, when a run asked. */
  runId: string | null;
  kinds?: readonly ProjectCommandKind[];
  filter?: string;
}

export interface CheckResult {
  kind: ProjectCommandKind;
  /** The command as the owner wrote it, for display. */
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  failures: Failure[];
  tail: string[];
  evidenceId: string;
  /** The commit the workspace was at. */
  sha: string | null;
}

/** How a command is started: the program and its arguments. */
export type Launch = (argv: readonly string[]) => { file: string; args: string[] };

/** POSIX: through the owner's login shell, the arguments as positional
 * parameters to a fixed script. */
export function loginShellLaunch(shell: string): Launch {
  return (argv) => ({ file: shell, args: ["-l", "-c", 'exec "$@"', "hattera-check", ...argv] });
}

export const directLaunch: Launch = (argv) => ({ file: argv[0]!, args: argv.slice(1) });

/** This machine's way: the owner's login shell on macOS and Linux, the
 * program itself on Windows (no login profile there; Path is passed on). */
export function checksLaunch(platform: NodeJS.Platform = process.platform): Launch {
  return platform === "win32" ? directLaunch : loginShellLaunch(posixShell(ownerAccount()));
}

export interface ChecksDeps {
  db: DatabaseSync;
  workspaces: Pick<WorkspaceStore, "get">;
  projects: Pick<ProjectStore, "get">;
  blobs: Pick<BlobStore, "put">;
  /** The workspace's folder on this machine. */
  pathOf(workspaceId: string): string;
  /** The environment a command starts with in the workspace. */
  env(workspaceId: string): NodeJS.ProcessEnv;
  launch: Launch;
  now?: () => number;
}

export function parseCheckKinds(value: unknown): { ok: true; kinds: ProjectCommandKind[] | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, kinds: undefined };
  if (!Array.isArray(value) || value.length === 0 || value.some((kind) => !(PROJECT_COMMAND_KINDS as readonly string[]).includes(kind as string))) {
    return { ok: false, error: `kinds is a list of ${PROJECT_COMMAND_KINDS.join(", ")}` };
  }
  return { ok: true, kinds: [...new Set(value as ProjectCommandKind[])] };
}

/** run_checks' body: the workspace, the kinds and a filter, and nothing
 * else. A command (or anything else) from a model is refused. */
export function parseRunChecks(body: unknown): { ok: true; value: { workspaceId: string | null; kinds?: ProjectCommandKind[]; filter?: string } } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => !["workspaceId", "kinds", "filter"].includes(key));
  if (unknown.length) return { ok: false, error: `run_checks takes workspace_id, kinds and filter only (not ${unknown.join(", ")}); the commands are the project's own` };
  if (raw.workspaceId !== undefined && typeof raw.workspaceId !== "string") return { ok: false, error: "workspace_id is a workspace id" };
  const kinds = parseCheckKinds(raw.kinds);
  if (!kinds.ok) return kinds;
  let filter: string | null;
  try {
    filter = checkFilter(raw.filter);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const workspaceId = typeof raw.workspaceId === "string" && raw.workspaceId.trim() ? raw.workspaceId.trim() : null;
  return { ok: true, value: { workspaceId, ...(kinds.kinds ? { kinds: kinds.kinds } : {}), ...(filter ? { filter } : {}) } };
}

export function checkFilter(filter: unknown): string | null {
  if (filter === undefined) return null;
  if (typeof filter !== "string" || !FILTER.test(filter) || filter.trim().startsWith("-")) {
    throw new WorkspaceError(400, "filter is one test name or path pattern (letters, digits, . / : @ - _ and spaces), not an option");
  }
  return filter.trim();
}

interface Ran {
  output: Buffer;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

function runOne(launch: Launch, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, now: () => number): Promise<Ran> {
  return new Promise((done) => {
    const started = now();
    const { file, args } = launch(argv);
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      if (size >= MAX_OUTPUT_BYTES) {
        cut = true;
        return;
      }
      chunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - size));
      size += Math.min(chunk.length, MAX_OUTPUT_BYTES - size);
    };
    const detached = process.platform !== "win32";
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached, stdio: ["ignore", "pipe", "pipe"] });
    const kill = (signal: NodeJS.Signals) => {
      try {
        // The whole group, so a test runner's workers stop too.
        if (detached && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const finish = (exitCode: number | null, note?: string) => {
      clearTimeout(timer);
      if (note) keep(Buffer.from(`\n${note}\n`));
      if (cut) chunks.push(Buffer.from(`\n[output cut at ${MAX_OUTPUT_BYTES} bytes]\n`));
      if (timedOut) chunks.push(Buffer.from(`\n[stopped after ${timeoutMs} ms: the time limit]\n`));
      done({ output: Buffer.concat(chunks), exitCode: timedOut ? null : exitCode, timedOut, durationMs: Math.max(0, now() - started) });
    };
    child.on("error", (error) => finish(null, `could not start ${argv[0]}: ${error.message}`));
    child.on("close", (code) => finish(code));
  });
}

/** Inside the workspace, never above it. */
function folderIn(root: string, cwdRel: string): string {
  const folder = resolve(root, cwdRel || ".");
  if (folder !== resolve(root) && !folder.startsWith(resolve(root) + sep)) throw new WorkspaceError(400, `command folder ${cwdRel} is outside the workspace`);
  return folder;
}

export function createChecks(deps: ChecksDeps) {
  const now = deps.now ?? Date.now;

  async function headOf(path: string): Promise<string | null> {
    try {
      return (await runGit(worktreeAdminDir(path), ["rev-parse", "HEAD"], { cwd: path, workTree: path })).trim();
    } catch {
      // A workspace that is not a git worktree has no commit to name.
      return null;
    }
  }

  /** The project commands of these kinds for the workspace's component. */
  function commandsFor(workspaceId: string, kinds?: readonly ProjectCommandKind[]): ProjectCommand[] {
    const workspace = deps.workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
    const component = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId);
    if (!component) throw new WorkspaceError(404, `project ${workspace.projectId} has no component ${workspace.componentId}`);
    return component.commands.filter((command) => !kinds || kinds.includes(command.kind));
  }

  return {
    commandsFor,
    async run(request: CheckRequest): Promise<CheckResult[]> {
      const workspace = deps.workspaces.get(request.workspaceId);
      if (!workspace) throw new WorkspaceError(404, `there is no workspace ${request.workspaceId}`);
      const filter = checkFilter(request.filter);
      const commands = commandsFor(request.workspaceId, request.kinds);
      if (commands.length === 0) {
        const which = request.kinds ? `${request.kinds.join(" or ")} command` : "command";
        throw new WorkspaceError(409, `project ${workspace.projectId}/${workspace.componentId} has no ${which}; the owner adds commands in Settings, Projects`);
      }
      const path = deps.pathOf(request.workspaceId);
      if (!existsSync(path)) throw new WorkspaceError(409, `workspace ${request.workspaceId} is missing on disk`);
      const env = deps.env(request.workspaceId);
      const sha = await headOf(path);
      const results: CheckResult[] = [];
      for (const command of commands) {
        const argv = filter && command.kind === "test" ? [...command.cmd, filter] : command.cmd;
        const ran = await runOne(deps.launch, argv, folderIn(path, command.cwdRel), env, command.timeoutMs ?? DEFAULT_TIMEOUT_MS, now);
        const blob = deps.blobs.put(ran.output);
        const evidenceId = ulid(now());
        deps.db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, duration_ms, blob_sha, created_at)
          VALUES (?, ?, ?, ?, ?, 'command', ?, ?, ?, ?, ?, ?)`).run(evidenceId, request.runId, workspace.id, workspace.projectId, sha, command.kind,
          ran.exitCode, ran.timedOut ? 1 : 0, ran.durationMs, blob.sha256, now());
        const reduced = reduceOutput(command.kind, ran.output.toString("utf8"), ran.exitCode);
        results.push({ kind: command.kind, command: argv.join(" "), exitCode: ran.exitCode, timedOut: ran.timedOut, durationMs: ran.durationMs,
          failures: reduced.failures, tail: reduced.tail, evidenceId, sha });
      }
      return results;
    },
  };
}

export type Checks = ReturnType<typeof createChecks>;

export const passed = (result: Pick<CheckResult, "exitCode" | "timedOut">) => result.exitCode === 0 && !result.timedOut;

/** What a model reads: every command's outcome and failures, then as many
 * of the last lines as fit, all under CHECKS_TEXT_LIMIT characters. */
export function checksText(results: readonly CheckResult[], limit = CHECKS_TEXT_LIMIT): string {
  const heads = results.map((result) => {
    const outcome = result.timedOut ? "timed out" : result.exitCode === 0 ? "passed" : `failed (exit ${result.exitCode ?? "none"})`;
    const lines = [`${result.kind}: ${outcome} in ${Math.round(result.durationMs / 100) / 10}s · ${result.command} · evidence ${result.evidenceId}${result.sha ? ` · at ${result.sha.slice(0, 12)}` : ""}`];
    for (const failure of result.failures) {
      lines.push(`  ✗ ${failure.name}`);
      for (const line of failure.lines) lines.push(`    ${line}`);
    }
    return lines;
  });
  const fixed = heads.reduce((sum, lines) => sum + lines.join("\n").length + 1, 0);
  // The tails share what is left, failing commands first.
  let left = Math.max(0, limit - fixed - 50);
  const blocks = heads.map((lines) => lines.join("\n"));
  const order = results.map((result, index) => ({ result, index })).sort((a, b) => Number(passed(a.result)) - Number(passed(b.result)));
  for (const { result, index } of order) {
    if (passed(result) || left <= 0) continue;
    const tail: string[] = [];
    let used = 0;
    for (const line of [...result.tail].reverse()) {
      if (used + line.length + 5 > left) break;
      tail.unshift(`    ${line}`);
      used += line.length + 5;
    }
    if (tail.length) blocks[index] += `\n  last lines:\n${tail.join("\n")}`;
    left -= used;
  }
  const text = blocks.join("\n");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The checks' tests ran on this run's workspace and one failed: why "done"
 * is refused (Q53: Hattera re-runs the done tests itself). */
export function doneRefusal(results: readonly CheckResult[]): string | null {
  const failing = results.filter((result) => !passed(result));
  if (failing.length === 0) return null;
  return `"done" is refused: Hattera ran the project's tests in your workspace and ${failing.length === 1 ? "one command" : `${failing.length} commands`} did not pass. Fix them and submit again, or submit partial or failed with what is left.\n${checksText(results, CHECKS_TEXT_LIMIT - 300)}`;
}

