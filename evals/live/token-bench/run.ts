// What every setup of the token benchmark shares: its folder, the hidden
// checks, the pause between the two requests, and the row it leaves.
import { execFile } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { addChange, git, JOBS, writeProject, type Job } from "./app.ts";
import { claudeRequests, codexRequests, perModel, sumOf, type RequestTokens, type TokenSum } from "./tokens.ts";

export const SETUPS = {
  A: "Claude Code alone",
  B: "Hattera, one bot, routing off",
  C: "Hattera team, routing off",
  D: "Hattera team, routing on, Claude only",
  E: "Hattera team, routing on, mixed providers",
} as const;
export type Setup = keyof typeof SETUPS;

export const MODEL = "claude-sonnet-5-6";
export const EFFORT = "medium";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const RESULTS = join(ROOT, "evals", "reports", "runs", "token-bench");

/** A bot's process is closed after ten quiet minutes
 * (server/drivers/session-idle.ts). The second request comes after that, as
 * a person's next message often does, so it finds the process gone and the
 * engine's cache, which lasts an hour, still there. Every setup waits. */
export const PAUSE_MS = 11 * 60_000;

export const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
export const say = (setup: Setup, text: string) => console.log(`${new Date().toTimeString().slice(0, 8)} [${setup}] ${text}`);

export interface Score {
  passed: number;
  total: number;
  failed: string[];
}

export interface Row {
  label: string;
  job: Job;
  setup: Setup;
  startedAt: string;
  /** What stopped the run early; the numbers are then of an unfinished run. */
  error?: string;
  requests: Array<{ seconds: number; score: Score; ownTests: boolean; deliveredIn: string; all: TokenSum; models: Record<string, TokenSum>; largestRequest: number; notes?: unknown }>;
  /** What the setup adds of its own (setups.ts). */
  details?: unknown;
}

/** The run's own temporary folder: everything it makes is in here, and its
 * name is how its sessions are found in the engines' logs. */
export function newFolder(setup: Setup, job: Job): { root: string; app: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `token-bench-${setup.toLowerCase()}-`)));
  const app = join(root, "app");
  mkdirSync(app);
  writeProject(app, job);
  return { root, app };
}

const run = promisify(execFile);

/** The hidden checks on a folder. Something that hangs or crashes the checks
 * scores nothing, with the reason. */
export async function score(folder: string, job: Job, stage: 1 | 2): Promise<Score> {
  try {
    const { stdout } = await run(process.execPath, [join(HERE, "checks.mjs"), job, folder, String(stage)], { timeout: 200_000, windowsHide: true });
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Score;
  } catch (error) {
    return { passed: 0, total: JOBS[job].checks[stage - 1]!, failed: [`the checks did not finish: ${String(error).slice(0, 200)}`] };
  }
}

/** Whether the app's own `npm test` passes. */
export const ownTests = (folder: string): Promise<boolean> =>
  run(process.execPath, ["--test"], { cwd: folder, timeout: 120_000, windowsHide: true }).then(() => true, () => false);

/** The requests a run has made so far, in the engines' logs. */
export const requestsOf = (root: string, since: number, home = homedir()): RequestTokens[] =>
  [...claudeRequests(join(home, ".claude", "projects"), root), ...codexRequests(join(home, ".codex", "sessions"), root, since)];

/** Who does the work of a setup. */
export interface Worker {
  /** Sends one request and comes back when everything it started has ended. */
  ask(request: 0 | 1): Promise<unknown>;
  /** The folder that holds the finished app. For a team that may be a copy
   * Hattera merged the pieces in. */
  delivered(): Promise<{ folder: string; what: string }>;
  /** What an owner does with it before going on: takes it into main. */
  accept?(folder: string): void;
  details?(): unknown;
}

/** One run: the first request, the pause, the second. Each is scored, and its
 * tokens are those of the requests made after it was sent. */
export async function measure(setup: Setup, job: Job, label: string, folders: { root: string; app: string }, worker: Worker, release: { pause<T>(during: () => Promise<T>): Promise<T> }): Promise<Row> {
  const started = Date.now();
  const row: Row = { label, job, setup, startedAt: new Date(started).toISOString(), requests: [] };
  try {
    for (const request of [0, 1] as const) {
      const sent = Date.now();
      say(setup, `request ${request + 1} of 2 sent`);
      const notes = await worker.ask(request);
      const seconds = Math.round((Date.now() - sent) / 1000);
      const { folder, what } = await worker.delivered();
      const result = await score(folder, job, request === 0 ? 1 : 2);
      const rows = requestsOf(folders.root, started).filter((item) => item.at >= sent);
      const all = sumOf(rows);
      row.requests.push({ seconds, score: result, ownTests: await ownTests(folder), deliveredIn: what, all, models: perModel(rows),
        largestRequest: Math.max(0, ...rows.map((item) => item.fresh + item.stored + item.reread)), ...(notes === undefined ? {} : { notes }) });
      say(setup, `request ${request + 1} done in ${seconds}s: ${result.passed}/${result.total} checks, ${all.requests} model requests, ${all.processed} processed, ${all.reread} read again, ${all.output} written`);
      keep(folder, `${label}-${job}-${setup}-${request + 1}`);
      if (request === 0) {
        worker.accept?.(folder);
        addChange(folders.app, job);
        say(setup, `waiting ${PAUSE_MS / 60_000} minutes before the change request`);
        await release.pause(() => sleep(PAUSE_MS));
      }
    }
  } catch (error) {
    row.error = error instanceof Error ? (error.stack ?? error.message).slice(0, 2_000) : String(error);
    say(setup, `stopped: ${row.error.split("\n")[0]}`);
  }
  try {
    row.details = worker.details?.();
  } catch (error) {
    row.details = { error: String(error) };
  }
  mkdirSync(RESULTS, { recursive: true });
  appendFileSync(join(RESULTS, "results.jsonl"), `${JSON.stringify(row)}\n`);
  return row;
}

/** A copy of the finished app, to look at after the temporary folder is gone. */
function keep(folder: string, name: string): void {
  const to = join(RESULTS, "apps", name);
  if (existsSync(to)) return;
  cpSync(folder, to, { recursive: true, filter: (path) => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(path.slice(folder.length)) });
}

/** At most `size` runs work at once; a run that only waits gives its place
 * to the next one. */
export function places(size: number) {
  let free = size;
  const waiting: Array<() => void> = [];
  const take = async () => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => { waiting.push(resolve); });
  };
  const give = () => {
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  };
  return {
    async work<T>(job: () => Promise<T>): Promise<T> {
      await take();
      try {
        return await job();
      } finally {
        give();
      }
    },
    async pause<T>(during: () => Promise<T>): Promise<T> {
      give();
      try {
        return await during();
      } finally {
        await take();
      }
    },
  };
}

/** Commits what is in the app's folder, if anything changed. */
export function commitAll(folder: string, message: string): void {
  if (!git(folder, "status", "--porcelain").trim()) return;
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", message);
}
