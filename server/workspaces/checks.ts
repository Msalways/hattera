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
// Work is judged by the component's gates only: the commands that passed a
// try on the default branch (projects.ts). `commandsFor` and `run` know no
// others, except when a try hands `run` its own list (try-commands.ts).
//
// A command with the argument `{changed}` gets the files that changed, read
// from git (changed-files.ts): the workspace's whole change, from the commit
// it started at to its head, unless the caller names another range (a merge,
// a try). With no file left for it, it is not run, and its result says so.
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
import { CHANGED_FILES_ARG, PROJECT_COMMAND_KINDS, type ProjectCommand, type ProjectCommandKind, type ProjectCommandView } from "../../shared/projects.ts";
import type { BlobStore } from "./blobs.ts";
import { changedArguments, changedFiles, expandChanged, type ChangedFile, type ChangedRange } from "./changed-files.ts";
import { runGit } from "./git.ts";
import { worktreeAdminDir } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import { joinReduced, reduceOutput, type Failure } from "./reduce.ts";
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
  /** What changed, for `{changed}`: a range, or the files themselves.
   * Without it, everything since the commit the workspace started at. */
  changed?: ChangedRange | { files: readonly ChangedFile[] };
  /** The component's commands to run instead of its gates. Hattera's own
   * try only (try-commands.ts); one result each, in this order. */
  commands?: readonly ProjectCommand[];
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
  /** False when the command was not run, because no changed file was left
   * for it. It then neither passed nor failed. */
  ran?: boolean;
  /** The files `{changed}` stood for, as the command got them. */
  files?: readonly string[];
  /** Changed files the command was not given: deleted, a submodule, or
   * outside its folder. Relative to the component's root. */
  skippedFiles?: readonly string[];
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

function runOne(launch: Launch, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxBytes: number, now: () => number): Promise<Ran> {
  return new Promise((done) => {
    const started = now();
    const { file, args } = launch(argv);
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      if (size >= maxBytes) {
        cut = true;
        return;
      }
      chunks.push(chunk.subarray(0, maxBytes - size));
      size += Math.min(chunk.length, maxBytes - size);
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
      if (cut) chunks.push(Buffer.from(`\n[output cut at ${maxBytes} bytes]\n`));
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

  function commandsOf(workspaceId: string): ProjectCommandView[] {
    const workspace = deps.workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
    const component = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId);
    if (!component) throw new WorkspaceError(404, `project ${workspace.projectId} has no component ${workspace.componentId}`);
    return component.commands;
  }

  /** The gates of these kinds for the workspace's component. */
  function commandsFor(workspaceId: string, kinds?: readonly ProjectCommandKind[]): ProjectCommand[] {
    return commandsOf(workspaceId).filter((command) => command.gate && (!kinds || kinds.includes(command.kind)));
  }

  /** One command, over as many command lines as its files need. They all
   * run, so every failure is seen, except after a time out. */
  async function runCommand(command: ProjectCommand, lines: readonly string[][], cwd: string, env: NodeJS.ProcessEnv) {
    const maxBytes = Math.floor(MAX_OUTPUT_BYTES / lines.length);
    const parts: Ran[] = [];
    for (const argv of lines) {
      parts.push(await runOne(deps.launch, argv, cwd, env, command.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBytes, now));
      if (parts.at(-1)!.timedOut) break;
    }
    const failed = parts.find((part) => part.timedOut) ?? parts.find((part) => part.exitCode !== 0);
    return {
      exitCode: failed ? failed.exitCode : 0,
      timedOut: failed?.timedOut ?? false,
      durationMs: parts.reduce((sum, part) => sum + part.durationMs, 0),
      output: lines.length === 1 ? parts[0]!.output : Buffer.concat([
        ...parts.flatMap((part, index) => [Buffer.from(`[run ${index + 1} of ${lines.length}]\n`), part.output, Buffer.from("\n")]),
        ...(parts.length < lines.length ? [Buffer.from(`[runs ${parts.length + 1} to ${lines.length} were not started]\n`)] : []),
      ]),
      reduced: joinReduced(parts.map((part) => ({ ...reduceOutput(command.kind, part.output.toString("utf8"), part.exitCode), failed: part.exitCode !== 0 }))),
    };
  }

  return {
    commandsFor,
    async run(request: CheckRequest): Promise<CheckResult[]> {
      const workspace = deps.workspaces.get(request.workspaceId);
      if (!workspace) throw new WorkspaceError(404, `there is no workspace ${request.workspaceId}`);
      const filter = checkFilter(request.filter);
      const commands = request.commands ?? commandsFor(request.workspaceId, request.kinds);
      if (commands.length === 0) {
        const which = request.kinds ? `${request.kinds.join(" or ")} command` : "command";
        if (commandsOf(request.workspaceId).some((command) => !request.kinds || request.kinds.includes(command.kind))) {
          throw new WorkspaceError(409, `no ${which} of project ${workspace.projectId}/${workspace.componentId} has passed on the default branch, so none is in use; the owner tries them in Settings, Projects`);
        }
        throw new WorkspaceError(409, `project ${workspace.projectId}/${workspace.componentId} has no ${which}; the owner adds commands in Settings, Projects`);
      }
      const path = deps.pathOf(request.workspaceId);
      if (!existsSync(path)) throw new WorkspaceError(409, `workspace ${request.workspaceId} is missing on disk`);
      const env = deps.env(request.workspaceId);
      const sha = await headOf(path);
      const results: CheckResult[] = [];
      // Read once, by the first command that takes the changed files.
      let changed: Promise<readonly ChangedFile[]> | null = null;
      const changedHere = () => {
        if (changed) return changed;
        if (request.changed && "files" in request.changed) return (changed = Promise.resolve(request.changed.files));
        const range = request.changed ?? (workspace.baseSha && sha ? { from: workspace.baseSha, to: sha } : null);
        if (!range) throw new WorkspaceError(409, `workspace ${request.workspaceId} has no recorded starting commit, so its changed files are not known`);
        changed = changedFiles(path, range);
        return changed;
      };
      for (const command of commands) {
        const cwd = folderIn(path, command.cwdRel);
        const cmd = filter && command.kind === "test" ? [...command.cmd, filter] : command.cmd;
        const given = cmd.includes(CHANGED_FILES_ARG) ? changedArguments(await changedHere(), command.cwdRel) : null;
        const lines = given ? expandChanged(cmd, given.args) : [cmd];
        const ran = lines.length ? await runCommand(command, lines, cwd, env) : null;
        // The full record names the files, which the result only counts.
        const about = given ? Buffer.from(`${[ran ? `[changed files: ${given.args.length}]` : "[not run: no changed file was left for this command]", ...given.args,
          ...(given.skipped.length ? [`[left out: ${given.skipped.length}]`, ...given.skipped] : [])].join("\n")}\n\n`) : Buffer.alloc(0);
        const outcome = { exitCode: ran?.exitCode ?? null, timedOut: ran?.timedOut ?? false, durationMs: ran?.durationMs ?? 0 };
        const blob = deps.blobs.put(Buffer.concat([about, ran?.output ?? Buffer.alloc(0)]));
        const evidenceId = ulid(now());
        deps.db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, duration_ms, blob_sha, created_at)
          VALUES (?, ?, ?, ?, ?, 'command', ?, ?, ?, ?, ?, ?)`).run(evidenceId, request.runId, workspace.id, workspace.projectId, sha, command.kind,
          outcome.exitCode, outcome.timedOut ? 1 : 0, outcome.durationMs, blob.sha256, now());
        results.push({ kind: command.kind, command: cmd.join(" "), ...outcome, failures: ran?.reduced.failures ?? [], tail: ran?.reduced.tail ?? [], evidenceId, sha,
          ...(given ? { ran: ran !== null, files: given.args, skippedFiles: given.skipped } : {}) });
      }
      return results;
    },
  };
}

export type Checks = ReturnType<typeof createChecks>;

/** Whether the command stands in the way of nothing: it exited clean, or it
 * had no file to run on. `ran` tells the two apart. */
export const passed = (result: Pick<CheckResult, "exitCode" | "timedOut" | "ran">) => result.ran === false || (result.exitCode === 0 && !result.timedOut);

/** Files left out that a result names; the evidence has them all. */
const SKIPPED_SHOWN = 5;
const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;

function outcomeText(result: CheckResult): string {
  if (result.ran === false) return "not run, because no changed file is left for it to check (only committed changes count)";
  const outcome = result.timedOut ? "timed out" : result.exitCode === 0 ? "passed" : `failed (exit ${result.exitCode ?? "none"})`;
  return `${outcome} in ${seconds(result.durationMs)}${result.files ? ` on ${result.files.length} changed file(s)` : ""}`;
}

/** What a model reads: every command's outcome and failures, then as many
 * of the last lines as fit, all under CHECKS_TEXT_LIMIT characters. */
export function checksText(results: readonly CheckResult[], limit = CHECKS_TEXT_LIMIT): string {
  const heads = results.map((result) => {
    const lines = [`${result.kind}: ${outcomeText(result)} · ${result.command} · evidence ${result.evidenceId}${result.sha ? ` · at ${result.sha.slice(0, 12)}` : ""}`];
    const skipped = result.skippedFiles ?? [];
    if (skipped.length) {
      lines.push(`  left out (deleted, a submodule, or outside the command's folder): ${skipped.slice(0, SKIPPED_SHOWN).join(", ")}${skipped.length > SKIPPED_SHOWN ? ` and ${skipped.length - SKIPPED_SHOWN} more` : ""}`);
    }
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
  return `"done" is refused: Hattera ran the project's tests in your workspace and ${failing.length === 1 ? "one command" : `${failing.length} commands`} did not pass. Fix them and submit again, or submit partial or failed with what is left. If the failing tests are not from your change, submit partial and name them.\n${checksText(results, CHECKS_TEXT_LIMIT - 300)}`;
}

