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
// finds the tools the owner's profile puts on PATH. That shell is not
// interactive, so it does not read .zshrc or .bashrc, where nvm and others
// put themselves: the folders Hattera found (projectToolPath in env-path.ts)
// follow the shell's own. The shell is given a fixed script, that PATH and
// the arguments as separate words: nothing is ever joined into a shell string.
//
// For a component that wants it, a command starts in the sandbox instead
// (sandbox.ts), with the PATH of that shell but no login shell around it: its
// startup files are closed there. Without a sandbox to be had, nothing is run.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { projectToolPath } from "../env-path.ts";
import { ulid } from "../hdb/ulid.ts";
import { ownerAccount, posixShell, readsPosixScript } from "../terminal/env.ts";
import { CHANGED_FILES_ARG, PROJECT_COMMAND_KINDS, type ProjectCommand, type ProjectCommandKind, type ProjectCommandView, type ProjectComponentView } from "../../shared/projects.ts";
import type { LeftOutFile, NoVerdict, OwnChecks, StartChecks } from "../../shared/check-state.ts";
import type { BlobStore } from "./blobs.ts";
import { commandText, leftOutNames, NO_FILE_FOR_IT, namedFiles, noGate, noGateText } from "./check-state.ts";
import { withPutBack, workOnChecks, type WorkOnChecks } from "./check-own.ts";
import { createStartCheckStore, runWithStartChecks, type Rerun } from "./check-rerun.ts";
import { changedArguments, changedFiles, expandChanged, type ChangedFile, type ChangedRange } from "./changed-files.ts";
import { GIT_WORKTREE_KIND, type GitKind, type Uncommitted } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import { sandboxNotes } from "./sandbox-notes.ts";
import { refusal, type Sandbox, type SandboxRun } from "./sandbox.ts";
import { joinReduced, reduceOutput, type Failure } from "./reduce.ts";
import { workBase, type WorkBase } from "./work-base.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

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
  /** What the work copy held just now, when the caller has read it. */
  held?: Uncommitted;
  /** The second run's own (check-rerun.ts): its rows say so. */
  rerun?: true;
}

export type CheckOutcome = "passed" | "failed" | "not-run";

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
  /** Exited clean, did not (a time out and a command that could not start
   * too), or was not run because no changed file was left for it. */
  outcome: CheckOutcome;
  /** False when `outcome` is not-run. */
  ran?: boolean;
  /** The files `{changed}` stood for, as the command got them. */
  files?: readonly string[];
  /** Changed files the command was not given: deleted, a submodule, outside
   * its folder, or with a name that is not UTF-8. Relative to the component's root. */
  skippedFiles?: readonly LeftOutFile[];
  /** It ran in the project's sandbox. */
  confined?: true;
  /** Changed files the command does not cover: the ones it was not given, or
   * for a command that does not take them, those outside its folder. Missing
   * when what changed is not known. */
  uncovered?: readonly LeftOutFile[];
  /** What the work did to its own checks (check-own.ts), the same on every
   * result of one call; missing when nothing. Not looked at for a try, which
   * runs on the default branch. */
  ownChecks?: OwnChecks;
  /** Whether all the work changed is itself part of its checks, the same on
   * every result of one call. Missing when Hattera did not look, or could
   * not tell (`ownChecks.unread`). */
  onlyChecks?: boolean;
  /** How the same commands ended with the checks the work started with, the
   * same on every result of one call: run when it touched what judges it and
   * these exited clean. */
  startChecks?: StartChecks;
  /** What that second run showed, when a command failed in it. */
  startResults?: readonly CheckResult[];
  /** Files the work copy held beside its commit when the commands started:
   * they did not run on that commit alone. Not looked at for a try. */
  uncommitted?: readonly string[];
}

/** How a command is started: the program and its arguments. */
export type Launch = (argv: readonly string[]) => { file: string; args: string[] };

/** Adds the first argument to the PATH the profile made, and starts the rest.
 * Not given as the shell's own PATH to begin with: /etc/profile on Debian
 * sets PATH anew, and one that comes first would change which copy of a tool
 * the owner's profile picks. */
const WITH_FOUND_TOOLS = 'PATH="$PATH${1:+:$1}"; shift; exec "$@"';

/** POSIX: through the owner's login shell, the arguments as positional
 * parameters to a fixed script. `found`: the folders to look in after those
 * the shell names. */
export function loginShellLaunch(shell: string, found: () => string = () => ""): Launch {
  return (argv) => ({ file: shell, args: ["-l", "-c", WITH_FOUND_TOOLS, "hattera-check", found(), ...argv] });
}

export const directLaunch: Launch = (argv) => ({ file: argv[0]!, args: argv.slice(1) });

/** This machine's way, for a check and for a setup alike: the owner's login
 * shell on macOS and Linux, the program itself on Windows (no login profile
 * there; Path is passed on). */
export function checksLaunch(platform: NodeJS.Platform = process.platform, shell: () => string = () => posixShell(ownerAccount())): Launch {
  if (platform === "win32") return directLaunch;
  // With fish or tcsh, which do not read the fixed script, /bin/sh does, and
  // the owner's tools come from the folders found.
  const own = shell();
  return loginShellLaunch(readsPosixScript(own) ? own : "/bin/sh", projectToolPath);
}

export interface ChecksDeps {
  db: DatabaseSync;
  workspaces: Pick<WorkspaceStore, "get" | "list" | "runStarts">;
  projects: Pick<ProjectStore, "get">;
  blobs: Pick<BlobStore, "put">;
  /** The workspace's folder on this machine. */
  pathOf(workspaceId: string): string;
  /** Hattera's git on the workspace (git-kind.ts). */
  gitKind: Pick<GitKind, "head" | "unseen" | "withGit" | "uncommitted" | "settled" | "create" | "discardTry">;
  /** The environment a command starts with in the workspace. */
  env(workspaceId: string): NodeJS.ProcessEnv;
  launch: Launch;
  /** What confines the commands of a component that wants it. */
  sandbox?: Pick<Sandbox, "open">;
  /** What one command line may hold; this system's limit when left out
   * (changed-files.ts). Tests set a small one. */
  maxCommandBytes?: number;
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

/** `endGroup`: what the command leaves running in its process group ends
 * with it. */
export function runOne(launch: Launch, argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, time: { leftMs: number; limitMs: number }, maxBytes: number, now: () => number, endGroup = false): Promise<Ran> {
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
    }, time.leftMs);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const finish = (exitCode: number | null, note?: string) => {
      clearTimeout(timer);
      if (note) keep(Buffer.from(`\n${note}\n`));
      if (cut) chunks.push(Buffer.from(`\n[output cut at ${maxBytes} bytes]\n`));
      if (timedOut) chunks.push(Buffer.from(`\n[stopped after ${time.limitMs} ms: the time limit]\n`));
      done({ output: Buffer.concat(chunks), exitCode: timedOut ? null : exitCode, timedOut, durationMs: Math.max(0, now() - started) });
    };
    child.on("error", (error) => finish(null, `could not start ${argv[0]}: ${error.message}`));
    if (endGroup) child.on("exit", () => kill("SIGKILL"));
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

  /** The commit the reviewed work started at. A review checkout records only
   * the commit it reviews, so this is the start of the work copy that made
   * it: the one a run's result was stamped in at that commit (P2-20), else
   * the one whose head it is (an integration branch after a merge). The
   * stamp comes first, since a work copy moves on and the stamp does not. */
  function reviewedFrom(review: Workspace): string | null {
    const row = deps.db.prepare(`SELECT COALESCE(json_extract(r.result_json, '$.workspace.baseSha'), w.base_sha) AS base_sha FROM workspaces w
      LEFT JOIN runs r ON r.workspace_id = w.id AND json_extract(r.result_json, '$.workspace.headSha') = ?1
      WHERE w.project_id = ?2 AND w.component_id = ?3 AND w.purpose <> 'review' AND w.base_sha IS NOT NULL AND (r.id IS NOT NULL OR w.head_sha = ?1)
      ORDER BY r.id IS NULL, r.created_at DESC, w.created_at DESC LIMIT 1`).get(review.baseSha, review.projectId, review.componentId) as { base_sha: string } | undefined;
    return row?.base_sha ?? null;
  }

  const commandsOf = (workspaceId: string): ProjectCommandView[] => componentOf(workspaceId).commands;

  function componentOf(workspaceId: string): ProjectComponentView {
    const workspace = deps.workspaces.get(workspaceId);
    if (!workspace) throw new WorkspaceError(404, `there is no workspace ${workspaceId}`);
    const component = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId);
    if (!component) throw new WorkspaceError(404, `project ${workspace.projectId} has no component ${workspace.componentId}`);
    return component;
  }

  /** The gates of these kinds for the workspace's component. */
  function commandsFor(workspaceId: string, kinds?: readonly ProjectCommandKind[]): ProjectCommand[] {
    return commandsOf(workspaceId).filter((command) => command.gate && (!kinds || kinds.includes(command.kind)));
  }

  /** One command, over as many command lines as its files need. They all
   * run, so every failure is seen, while the command's one time limit
   * lasts. */
  async function runCommand(command: ProjectCommand, lines: readonly string[][], cwd: string, env: NodeJS.ProcessEnv, launch: Launch, box: SandboxRun | null) {
    const maxBytes = Math.floor(MAX_OUTPUT_BYTES / lines.length);
    const limitMs = command.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const parts: Ran[] = [];
    let left = limitMs;
    for (const argv of lines) {
      if (left <= 0) break;
      const part = await runOne(launch, argv, cwd, env, { leftMs: left, limitMs }, maxBytes, now, box !== null);
      parts.push(part);
      left = part.timedOut ? 0 : left - part.durationMs;
    }
    // Out of time before the last one started is out of time too.
    const timedOut = parts.length < lines.length || parts.some((part) => part.timedOut);
    const exitCode = timedOut ? null : (parts.find((part) => part.exitCode !== 0)?.exitCode ?? (parts.every((part) => part.exitCode === 0) ? 0 : null));
    const reduced = joinReduced(parts.map((part) => ({ ...reduceOutput(command.kind, part.output.toString("utf8"), part.exitCode), failed: part.exitCode !== 0 })));
    const notes = box ? sandboxNotes(parts.map((part) => part.output.toString("utf8")).join("\n"), exitCode === 0, await box.ended()) : { lines: [], spoiled: false };
    return {
      exitCode: exitCode === 0 && notes.spoiled ? 1 : exitCode,
      timedOut,
      durationMs: parts.reduce((sum, part) => sum + part.durationMs, 0),
      output: Buffer.concat([
        ...(lines.length === 1 ? [parts[0]!.output] : [
          ...parts.flatMap((part, index) => [Buffer.from(`[run ${index + 1} of ${lines.length}]\n`), part.output, Buffer.from("\n")]),
          ...(parts.length < lines.length ? [Buffer.from(`[runs ${parts.length + 1} to ${lines.length} were not started: the time limit]\n`)] : []),
        ]),
        ...notes.lines.map((line) => Buffer.from(`\n[${line}]\n`)),
      ]),
      reduced: notes.lines.length ? { ...reduced, tail: [...reduced.tail, ...notes.lines] } : reduced,
    };
  }

  /** A run in the sandbox for a component that wants it, or null. */
  async function sandboxFor(workspaceId: string, path: string, env: NodeJS.ProcessEnv): Promise<SandboxRun | null> {
    const component = componentOf(workspaceId);
    if (!component.sandbox.on) return null;
    if (!deps.sandbox) throw new WorkspaceError(409, refusal("Hattera started without one"));
    return deps.sandbox.open({ folder: path, project: component.path === null ? null : { folder: component.path, gitDirName: component.gitDirName }, readable: component.sandbox.readable, network: "local", env,
      unseen: deps.workspaces.get(workspaceId)?.kind === GIT_WORKTREE_KIND ? (paths) => deps.gitKind.unseen(workspaceId, paths) : null });
  }

  const inOrder = {
    /** Every command; a sandbox it opens goes into `opened`. */
    async run(request: CheckRequest, opened: SandboxRun[]): Promise<CheckResult[]> {
      const workspace = deps.workspaces.get(request.workspaceId);
      if (!workspace) throw new WorkspaceError(404, `there is no workspace ${request.workspaceId}`);
      const filter = checkFilter(request.filter);
      const commands = request.commands ?? commandsFor(request.workspaceId, request.kinds);
      if (commands.length === 0) {
        const why = noGate(commandsOf(request.workspaceId), request.kinds) ?? "none";
        throw new WorkspaceError(409, `project ${workspace.projectId}/${workspace.componentId} has ${noGateText(why, request.kinds ? request.kinds.join(" or ") : "check")}; the owner ${why === "none" ? "adds" : "tries"} commands in Settings, Projects`);
      }
      const path = deps.pathOf(request.workspaceId);
      if (!existsSync(path)) throw new WorkspaceError(409, `workspace ${request.workspaceId} is missing on disk`);
      const own = deps.env(request.workspaceId);
      const box = await sandboxFor(request.workspaceId, path, own);
      if (box) opened.push(box);
      const env = box ? box.env : own;
      // A workspace that is not a git worktree has no commit to name.
      const sha = workspace.kind === GIT_WORKTREE_KIND ? await deps.gitKind.head(request.workspaceId) : null;
      const results: CheckResult[] = [];
      // Read once, by the first command that takes the changed files.
      let changed: Promise<readonly ChangedFile[]> | null = null;
      let base: Promise<WorkBase | null> | null = null;
      /** What this call's work is measured from (work-base.ts): the range it
       * names, for a review checkout what the reviewed result says. */
      const baseHere = (): Promise<WorkBase | null> => {
        const at = (from: string | null) => Promise.resolve(from === null ? null : { base: from, merged: [], start: null });
        if (request.changed && !("files" in request.changed)) return at(request.changed.from);
        if (sha === null) return at(null);
        return (base ??= workspace.purpose === "review" ? at(reviewedFrom(workspace)) : workBase(deps, workspace, request.runId, sha));
      };
      const rangeHere = async (): Promise<ChangedRange> => {
        if (request.changed && !("files" in request.changed)) return request.changed;
        const from = await baseHere();
        const range = from && sha ? { from: from.base, to: sha } : null;
        if (!range) {
          throw new WorkspaceError(409, workspace.purpose === "review"
            ? `no work copy of Hattera's is known to have made ${workspace.baseSha?.slice(0, 12) ?? "the reviewed commit"}, so what it changed is not known; run the kinds whose commands do not take the changed files`
            : `workspace ${request.workspaceId} has no recorded starting commit, so its changed files are not known`);
        }
        return range;
      };
      const changedHere = () => {
        if (changed) return changed;
        if (request.changed && "files" in request.changed) return (changed = Promise.resolve(request.changed.files));
        changed = rangeHere().then((range) => deps.gitKind.withGit(request.workspaceId, (git) => changedFiles(git, range)));
        return changed;
      };
      /** What the work did to its own checks; that it cannot be told is said,
       * never left out. A try judges the commands, not work. */
      const ownHere = async (): Promise<WorkOnChecks> => {
        const unread = (why: string): WorkOnChecks => ({ own: { count: 0, files: [], unread: why }, putBack: new Map() });
        if (request.commands) return { own: null, putBack: new Map() };
        try {
          const from = await baseHere();
          const to = request.changed && !("files" in request.changed) ? request.changed.to : sha;
          if (from === null || to === null) return unread("the commit the work started at is not known");
          return await deps.gitKind.withGit(request.workspaceId, (git) => workOnChecks(git, from, to, commandsFor(request.workspaceId)));
        } catch (error) {
          return unread(error instanceof Error ? error.message : String(error));
        }
      };
      const { own: judged, putBack, onlyChecks } = await ownHere();
      const held = request.commands || sha === null ? null : request.held ?? await deps.gitKind.uncommitted(request.workspaceId);
      const uncommitted = held ? [...held.tracked, ...held.untracked, ...(held.merging ? ["MERGE_HEAD"] : [])] : [];
      const rows: ((noVerdict: NoVerdict | null) => void)[] = [];
      /** Whether the work, as its commands left it, still has to pass the
       * checks it started with: it touched one, if only to add to it. */
      const owesStart = () => putBack.size > 0 && uncommitted.length === 0 && sha !== null && results.some(passed) && !results.some(blocks);
      /** What a command that does not take the changed files leaves out. It
       * runs all the same when that is not known. */
      const outside = async (cwdRel: string): Promise<readonly LeftOutFile[] | undefined> => {
        if (cwdRel === "") return [];
        try {
          return (await changedHere()).filter((file) => !file.path.startsWith(`${cwdRel}/`)).map((file) => ({ path: file.path, why: "outside" as const }));
        } catch {
          return undefined;
        }
      };
      try {
        for (const command of commands) {
          const cwd = folderIn(path, command.cwdRel);
          const cmd = filter && command.kind === "test" ? [...command.cmd, filter] : command.cmd;
          const given = cmd.includes(CHANGED_FILES_ARG) ? changedArguments(await changedHere(), command.cwdRel) : null;
          const uncovered = given ? given.skipped : await outside(command.cwdRel);
          const lines = given ? expandChanged(cmd, given.args, deps.maxCommandBytes) : [cmd];
          const ran = lines.length ? await runCommand(command, lines, cwd, env, box ? (argv) => box.start(argv, cwd) : deps.launch, box) : null;
          // The full record names the files, which the result only counts.
          const about = given ? Buffer.from(`${[ran ? `[changed files: ${given.args.length}]` : `[${NO_FILE_FOR_IT}]`, ...given.args,
            ...(given.skipped.length ? [`[left out: ${given.skipped.length}]`, ...leftOutNames(given.skipped)] : [])].join("\n")}\n\n`) : Buffer.alloc(0);
          const outcome: CheckOutcome = !ran ? "not-run" : ran.exitCode === 0 && !ran.timedOut ? "passed" : "failed";
          const how = { exitCode: ran?.exitCode ?? null, timedOut: ran?.timedOut ?? false, durationMs: ran?.durationMs ?? 0 };
          const output = Buffer.concat([about, ran?.output ?? Buffer.alloc(0)]);
          const evidenceId = ulid(now());
          const endedAt = now();
          rows.push((noVerdict) => void deps.db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, ran, confined, no_verdict, rerun, duration_ms, blob_sha, created_at)
            VALUES (?, ?, ?, ?, ?, 'command', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(evidenceId, request.runId, workspace.id, workspace.projectId, sha, command.kind,
            how.exitCode, how.timedOut ? 1 : 0, ran ? 1 : 0, ran && box ? 1 : 0, noVerdict, request.rerun ? 1 : 0, how.durationMs, deps.blobs.put(output).sha256, endedAt));
          results.push({ kind: command.kind, command: cmd.join(" "), outcome, ...how, ...(ran && box ? { confined: true as const } : {}), failures: ran?.reduced.failures ?? [], tail: ran?.reduced.tail ?? [], evidenceId, sha,
            ...(given ? { ran: ran !== null, files: given.args, skippedFiles: given.skipped } : {}), ...(uncovered ? { uncovered } : {}), ...(judged ? { ownChecks: judged } : {}), ...(onlyChecks === undefined ? {} : { onlyChecks }), ...(uncommitted.length ? { uncommitted } : {}) });
        }
      } finally {
        // As soon as the commands have ended: a stop during the second run
        // leaves what they did, with no verdict.
        const noVerdict: NoVerdict | null = uncommitted.length ? "uncommitted" : owesStart() ? "pending" : judged ? "own_checks" : null;
        for (const write of rows) write(noVerdict);
      }
      if (!owesStart()) return results;
      const second: Rerun = await runWithStartChecks({ workspaces: deps.workspaces, gitKind: deps.gitKind, run: api.run, kept, later }, workspace,
        { base: (await rangeHere()).from!, head: sha!, putBack, changed: await changedHere(), commands, sandbox: componentOf(request.workspaceId).sandbox, runId: request.runId, ...(filter ? { filter } : {}) });
      const { outcome } = second.checks;
      for (const { evidenceId } of results) {
        deps.db.prepare("INSERT INTO evidence_verdicts (evidence_id, verdict, start_checks_id, created_at) VALUES (?, ?, ?, ?)")
          .run(evidenceId, outcome === "passed" ? "passed" : outcome === "failed" ? "start_checks" : "own_checks", second.id, now());
      }
      const named = outcome === "passed" ? judged : withPutBack(judged, putBack);
      return results.map((result) => ({ ...result, ...(named ? { ownChecks: named } : {}), startChecks: second.checks, ...(outcome === "failed" ? { startResults: second.results } : {}) }));
    },
  };
  const kept = createStartCheckStore(deps.db, now);
  const underWay = new Set<Promise<void>>();
  const later = (work: Promise<void>) => {
    underWay.add(work);
    void work.finally(() => underWay.delete(work));
  };
  const api = {
    commandsFor,
    /** Resolves when the work copies of ended second runs are discarded. */
    async idle(): Promise<void> {
      await Promise.all(underWay);
    },
    async run(request: CheckRequest): Promise<CheckResult[]> {
      const opened: SandboxRun[] = [];
      try {
        return await inOrder.run(request, opened);
      } finally {
        for (const box of opened) await box.close();
      }
    },
  };
  return api;
}

export type Checks = ReturnType<typeof createChecks>;

/** The command ran and exited clean. One that was not run did not pass. */
export const passed = (result: Pick<CheckResult, "outcome">) => result.outcome === "passed";
/** The command ran and did not exit clean, so what it judges is refused.
 * One that was not run refuses nothing. */
export const blocks = (result: Pick<CheckResult, "outcome">) => result.outcome === "failed";

/** Files left out that a result names; the evidence has them all. */
const SKIPPED_SHOWN = 5;
const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;

function outcomeText(result: CheckResult): string {
  if (result.outcome === "not-run") return `${commandText(result)} (only committed changes count)`;
  return `${commandText(result)} in ${seconds(result.durationMs)}${result.files ? ` on ${result.files.length} changed file(s)` : ""}${result.confined ? " in the sandbox" : ""}`;
}

/** What a model reads: every command's outcome and failures, then as many
 * of the last lines as fit, all under CHECKS_TEXT_LIMIT characters. */
export function checksText(results: readonly CheckResult[], limit = CHECKS_TEXT_LIMIT): string {
  const heads = results.map((result) => {
    const lines = [`${result.kind}: ${outcomeText(result)} · ${result.command} · evidence ${result.evidenceId}${result.sha ? ` · at ${result.sha.slice(0, 12)}` : ""}`];
    const skipped = result.skippedFiles ?? [];
    if (skipped.length) {
      lines.push(`  changed files left out: ${namedFiles(leftOutNames(skipped), SKIPPED_SHOWN)}`);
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
  const sections = heads.map((lines) => lines.join("\n"));
  const order = results.map((result, index) => ({ result, index })).sort((a, b) => Number(blocks(b.result)) - Number(blocks(a.result)));
  for (const { result, index } of order) {
    if (!blocks(result) || left <= 0) continue;
    const tail: string[] = [];
    let used = 0;
    for (const line of [...result.tail].reverse()) {
      if (used + line.length + 5 > left) break;
      tail.unshift(`    ${line}`);
      used += line.length + 5;
    }
    if (tail.length) sections[index] += `\n  last lines:\n${tail.join("\n")}`;
    left -= used;
  }
  const text = sections.join("\n");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** The checks' tests ran on this run's workspace and one failed: why "done"
 * is refused (Q53: Hattera re-runs the done tests itself). */
export function doneRefusal(results: readonly CheckResult[]): string | null {
  const failing = results.filter(blocks);
  if (failing.length === 0) return null;
  return `"done" is refused: Hattera ran the project's tests in your workspace and ${failing.length === 1 ? "one command" : `${failing.length} commands`} did not pass. Fix them and submit again, or submit partial or failed with what is left. If the failing tests are not from your change, submit partial and name them.\n${checksText(results, CHECKS_TEXT_LIMIT - 300)}`;
}

