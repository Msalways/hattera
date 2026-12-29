// The process table and the orphan sweep (P2-09).
//
// Every child spawnCli starts is registered (server/procs.ts calls the
// recorder the store installs, createProcessRecorder below) before spawnCli
// returns: pid, process group, the thread it was spawned for when the driver
// said, and the live run and segment on that thread. Its OS start time and
// executable are read from the operating system just after, and its exit
// ends the row.
//
// When the store opens (hdb/store.ts), on every install, `sweep` looks at
// every row an earlier boot left `live`. It ends a process only when all of
// this holds:
// - pid AND start time AND executable are the recorded ones, so it is the
//   process of the row and not one that got its number later;
// - it is an orphan: the Hattera that started it is gone. In a copy of a
//   data folder every mark matches while the first Hattera is at work with
//   that very process;
// - it leads the group spawnCli made for it.
// Its process group gets SIGTERM, and what is left of it after a grace period
// SIGKILL (Windows: taskkill of its tree), and the row is `reaped`. The group
// is still that one while anyone in it was there before the SIGTERM, with or
// without its leader: a system gives a group's number to nobody else while
// the group has a member. One that still belongs to a
// running program, or any when the system does not answer, is left alone with
// its row `live`, for the next start to look again. Anything else is `gone`
// and is never signalled. Ending the wrong process is the worst outcome here,
// so what cannot be told is left alone, and said.
//
// Nothing waits for the look but what would start beside an orphan: a start
// goes on meanwhile.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { uptime } from "node:os";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { childEnv, DIRECT } from "../child-env.ts";
import { ulid } from "../hdb/ulid.ts";
import { ProcessTree, type ProcessTreeSystem, type SeenTree, windowsProcesses } from "../process-tree.ts";
import type { CliProcessRecorder } from "../procs.ts";
import { type WindowsProcess, windowsProcessList } from "../windows-processes.ts";
import { folderHolds } from "../workspaces/real-path.ts";

export type ProcessState = "live" | "exited" | "reaped" | "gone";

/** What the operating system says identifies a running process. */
export interface ProcessFacts {
  /** Opaque, compared for equality only. */
  startTime: string;
  exe: string;
}

/** A running process as the sweep sees it. */
export interface SeenProcess extends ProcessFacts {
  /** What started it is gone. A child of this very process counts: no other
   * Hattera has it. */
  orphan: boolean;
}

export interface ProcessRow {
  id: string;
  segmentId: string | null;
  runId: string | null;
  sessionKey: string | null;
  pid: number;
  pgid: number | null;
  osStartTime: string | null;
  exe: string | null;
  bootId: string;
  state: ProcessState;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  /** The folder it was started in, as given; null when the spawn named
   * none (0090). */
  cwd: string | null;
  /** It has ended, and nobody knows whether what it started has (0107). */
  treeUnknown: boolean;
}

/** Filled once `looked` settles. */
export interface SweepReport {
  /** Orphans of an earlier boot that matched and were signalled. */
  reaped: ProcessRow[];
  /** Earlier rows whose process is gone or is not theirs any more. */
  gone: ProcessRow[];
  /** What may still run and was left alone, and why. */
  left: { row: ProcessRow; why: string }[];
  /** Settles when every row was looked at and every orphan got its SIGTERM.
   * Null when no earlier boot left one. Never rejects. */
  looked: Promise<void> | null;
  /** Settles when every reaped group got its SIGKILL, if it needed one. */
  done: Promise<void>;
}

/** How the sweep reads and signals processes; tests replace it. */
export interface ProcessControl {
  /** The facts of each pid that exists, read without blocking. Rejects when
   * the system does not answer. */
  facts(pids: readonly number[]): Promise<Map<number, ProcessFacts>>;
  /** The same for the sweep, with who has it. */
  look(pids: readonly number[]): Promise<Map<number, SeenProcess>>;
  /** Who is in the group of each of these leaders, also when the leader is
   * gone: each member's number with its start time, for comparing only.
   * Windows has no groups: the process itself. Rejects like `look`. */
  members(leaders: readonly number[]): Promise<Map<number, string[]>>;
  /** Stops a process tree: POSIX signals its group, Windows ends its tree. */
  signal(row: Pick<ProcessRow, "pid" | "pgid">, signal: "SIGTERM" | "SIGKILL"): void;
  /** Where no group holds together what a process started: on Windows. */
  trees?: ProcessTreeSystem;
}

export interface ProcessStore {
  /** A child was just spawned: its row, before spawnCli returns. */
  register(spawn: { pid: number; pgid: number | null; sessionKey?: string | null; cwd?: string | null }): ProcessRow;
  /** Its start time and executable, read just after the spawn. */
  noteFacts(id: string, facts: ProcessFacts | null): void;
  /** It exited (a clean exit or not). `treeKnown` false: what it started may
   * still run, and `tree` is what is known of that. */
  exited(id: string, exitCode: number | null, treeKnown?: boolean, tree?: SeenTree): void;
  /** Removes the ended rows no run owns that ended before `before`, but none
   * that `treeUnknownUnder` still counts. */
  prune(before: number): void;
  get(id: string): ProcessRow | null;
  /** Live rows of a run (P2-13 stops a run's processes). */
  liveForRun(runId: string): ProcessRow[];
  /** Live rows whose working folder is `folder` or inside it, whatever
   * spawned them (A4: a review checkout is in use while one runs there). */
  liveUnder(folder: string): ProcessRow[];
  /** Rows whose working folder is `folder` or inside it, and that have ended
   * without anybody knowing whether what they started has. */
  treeUnknownUnder(folder: string): ProcessRow[];
  /** Asks again about those, or about all of them, ends what is known to come
   * from them, and settles each of which nothing runs. Never rejects. */
  settleTrees(folder?: string): Promise<void>;
  /** The ids of those rows whose process is known to be gone (P2-14's probe
   * after a sleep), asked in one look that does not block: no process has its
   * pid, or one with another start time or executable. A row whose facts were
   * never read counts as there while its pid exists: a pid alone never decides
   * it is gone. When the system does not answer, all may still run. Never
   * rejects. */
  goneOf(rows: readonly ProcessRow[]): Promise<Set<string>>;
  /** Stops a cancelled run's processes (P2-13): each live process this boot
   * spawned for the run gets SIGTERM (its group; Windows ends its tree),
   * then SIGKILL after the grace for what is left of its group. Answers at
   * once with the rows it stops. */
  stopRun(runId: string, options?: { graceMs?: number }): { stopped: ProcessRow[]; done: Promise<void> };
  /** Ends the engines kept ready between turns whose folder is `folder` or
   * inside it; a later turn starts its engine anew and goes on where the
   * conversation was. One at work, as `working` says of its session, is left
   * alone and counted as left, like one that does not end. */
  endResting(folder: string, working: (sessionKey: string) => boolean, options?: { graceMs?: number }): Promise<{ ended: number; left: number }>;
  /** At the start: stop earlier boots' orphans. */
  sweep(options?: { graceMs?: number }): SweepReport;
}

interface Row {
  id: string;
  segment_id: string | null;
  run_id: string | null;
  session_key: string | null;
  pid: number;
  pgid: number | null;
  os_start_time: string | null;
  exe: string | null;
  boot_id: string;
  state: ProcessState;
  exit_code: number | null;
  started_at: number;
  ended_at: number | null;
  cwd: string | null;
  tree_unknown: number;
}

function toProcess(row: Row): ProcessRow {
  return {
    id: row.id,
    segmentId: row.segment_id,
    runId: row.run_id,
    sessionKey: row.session_key,
    pid: Number(row.pid),
    pgid: row.pgid === null ? null : Number(row.pgid),
    osStartTime: row.os_start_time,
    exe: row.exe,
    bootId: row.boot_id,
    state: row.state,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    cwd: row.cwd ?? null,
    treeUnknown: row.tree_unknown === 1,
  };
}

/** Default grace between SIGTERM and SIGKILL for a reaped orphan. */
export const ORPHAN_GRACE_MS = 5_000;
/** The longest a SIGTERM waits for the system to say who is in the group. */
const MEMBERS_WITHIN_MS = 500;
/** How long what a program left has to go once it was ended. */
const TREE_END_MS = 2_000;
/** The clock may have been set a little since the computer was started. */
const CLOCK_CHANGED_MS = 60_000;

const pause = (ms: number) => new Promise<null>((resolve) => { setTimeout(() => resolve(null), ms).unref?.(); });

export function createProcessStore(hdb: { db: DatabaseSync; bootId: string }, now: () => number = Date.now, control: ProcessControl = osProcessControl()): ProcessStore {
  const { db, bootId } = hdb;
  const get = (id: string): ProcessRow | null => {
    const row = db.prepare("SELECT * FROM run_processes WHERE id = ?").get(id) as Row | undefined;
    return row ? toProcess(row) : null;
  };
  /** What is known of the rows treeUnknownUnder counts, while this runs. */
  const trees = new Map<string, ProcessTree>();
  const treeUnknown = (folder?: string) => (db.prepare("SELECT * FROM run_processes WHERE tree_unknown = 1 ORDER BY started_at, id").all() as unknown as Row[]).map(toProcess)
    .filter((row) => folder === undefined || (row.cwd !== null && folderHolds(folder, row.cwd)));
  const end = (id: string, state: Exclude<ProcessState, "live">, exitCode: number | null = null, treeKnown = true) => {
    db.prepare("UPDATE run_processes SET state = ?, exit_code = ?, ended_at = ?, tree_unknown = ? WHERE id = ? AND state = 'live'").run(state, exitCode, now(), treeKnown ? 0 : 1, id);
  };

  /** SIGKILL for what is left of groups that got a SIGTERM. `before`: who was
   * in each of them then. Rejects when the system does not answer. */
  const endLeft = async (rows: readonly ProcessRow[], before: Map<number, string[]>): Promise<void> => {
    const later = await control.members(rows.map((row) => row.pid));
    for (const { pid, pgid } of rows) {
      const left = later.get(pid) ?? [];
      if (!left.length) continue;
      if (left.some((member) => before.get(pid)?.includes(member))) control.signal({ pid, pgid }, "SIGKILL");
      // The group went away in the grace period, and its number may be
      // another program's by now.
      else console.log(`[processes] what runs in the group of process ${pid} now is left alone: it cannot be told from another program`);
    }
  };

  return {
    register({ pid, pgid, sessionKey, cwd }) {
      const at = now();
      const id = ulid(at);
      // The run running on this session, and its open turn, if any.
      const owner = sessionKey
        ? db.prepare(`SELECT r.id AS run_id, s.id AS segment_id FROM runs r LEFT JOIN run_segments s ON s.run_id = r.id AND s.status = 'running'
            WHERE (r.session_key = ? OR r.thread_id = ?) AND r.status = 'running' ORDER BY r.created_at DESC, r.id DESC LIMIT 1`).get(sessionKey, sessionKey) as { run_id: string; segment_id: string | null } | undefined
        : undefined;
      db.prepare(`INSERT INTO run_processes (id, segment_id, run_id, session_key, pid, pgid, boot_id, state, started_at, cwd)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)`).run(id, owner?.segment_id ?? null, owner?.run_id ?? null, sessionKey ?? null, pid, pgid, bootId, at, cwd ? resolve(cwd) : null);
      return get(id)!;
    },
    noteFacts(id, facts) {
      if (!facts) return;
      db.prepare("UPDATE run_processes SET os_start_time = ?, exe = ? WHERE id = ?").run(facts.startTime, facts.exe, id);
    },
    exited(id, exitCode, treeKnown, tree) {
      end(id, "exited", exitCode, treeKnown);
      const row = tree && get(id);
      if (row?.treeUnknown) trees.set(id, new ProcessTree(row.pid, () => false, control.trees, row.startedAt, tree));
    },
    prune(before) {
      db.prepare("DELETE FROM run_processes WHERE state <> 'live' AND run_id IS NULL AND ended_at < ? AND tree_unknown = 0").run(before);
    },
    get,
    liveForRun(runId) {
      return (db.prepare("SELECT * FROM run_processes WHERE run_id = ? AND state = 'live' ORDER BY started_at, id").all(runId) as unknown as Row[]).map(toProcess);
    },
    liveUnder(folder) {
      return (db.prepare("SELECT * FROM run_processes WHERE state = 'live' AND cwd IS NOT NULL ORDER BY started_at, id").all() as unknown as Row[]).map(toProcess)
        .filter((row) => folderHolds(folder, row.cwd!));
    },
    treeUnknownUnder: treeUnknown,
    async settleTrees(folder) {
      const booted = Date.now() - uptime() * 1_000 - CLOCK_CHANGED_MS;
      const gone = async (row: ProcessRow): Promise<boolean> => {
        // The computer was started since, and nothing outlives that.
        if (row.startedAt < booted) return true;
        if (!control.trees) return false;
        const tree = trees.get(row.id) ?? ProcessTree.unseen(row.pid, row.startedAt, row.endedAt ?? now(), control.trees);
        trees.set(row.id, tree);
        return tree.end(TREE_END_MS, 1);
      };
      try {
        await Promise.all(treeUnknown(folder).map(async (row) => {
          if (!await gone(row) || !db.isOpen) return;
          db.prepare("UPDATE run_processes SET tree_unknown = 0 WHERE id = ?").run(row.id);
          trees.delete(row.id);
        }));
      } catch (error) {
        console.error(`[processes] whether what ended programs had started still runs could not be asked: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    async goneOf(rows) {
      if (!rows.length) return new Set();
      try {
        const seen = await control.facts(rows.map((row) => row.pid));
        return new Set(rows.filter((row) => {
          const now = seen.get(row.pid);
          return !now || Boolean(row.osStartTime && row.exe && (now.startTime !== row.osStartTime || now.exe !== row.exe));
        }).map((row) => row.id));
      } catch (error) {
        console.error(`[processes] whether the engines still run could not be asked, so they count as running: ${error instanceof Error ? error.message : String(error)}`);
        return new Set();
      }
    },
    stopRun(runId, { graceMs = ORPHAN_GRACE_MS } = {}) {
      // Only this boot's children: an earlier boot's are the sweep's, which
      // checks start time and executable before it signals.
      const rows = (db.prepare("SELECT * FROM run_processes WHERE run_id = ? AND state = 'live' AND boot_id = ? ORDER BY started_at, id").all(runId, bootId) as unknown as Row[])
        .map(toProcess).filter(signalable);
      const live = (row: ProcessRow) => db.isOpen && get(row.id)?.state === "live";
      const stop = async (): Promise<void> => {
        // Windows has no groups, and ends the tree at once.
        const before = process.platform === "win32" ? null : await Promise.race([control.members(rows.map((row) => row.pid)), pause(MEMBERS_WITHIN_MS)]).catch(() => null);
        for (const row of rows) if (live(row) || before?.get(row.pid)?.length) control.signal(row, "SIGTERM");
        await pause(graceMs);
        if (before && await endLeft(rows, before).then(() => true, () => false)) return;
        // The system does not say who is left. One that exited meanwhile has
        // its row ended; its pid may already belong to another process.
        for (const row of rows) if (live(row)) control.signal(row, "SIGKILL");
      };
      return { stopped: rows, done: rows.length ? stop() : Promise.resolve() };
    },
    async endResting(folder, working, { graceMs = ORPHAN_GRACE_MS } = {}) {
      const engines = this.liveUnder(folder).filter((row) => row.bootId === bootId && row.sessionKey !== null && signalable(row));
      const resting = engines.filter((row) => !working(row.sessionKey!));
      const live = () => db.isOpen ? resting.filter((row) => get(row.id)?.state === "live") : [];
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        for (const row of live()) control.signal(row, signal);
        for (const until = Date.now() + graceMs; live().length && Date.now() < until;) await pause(50);
      }
      const left = live().length;
      return { ended: resting.length - left, left: engines.length - resting.length + left };
    },
    sweep({ graceMs = ORPHAN_GRACE_MS } = {}) {
      const rows = (db.prepare("SELECT * FROM run_processes WHERE state = 'live' AND boot_id != ? ORDER BY started_at, id").all(bootId) as unknown as Row[]).map(toProcess);
      const report: SweepReport = { reaped: [], gone: [], left: [], looked: null, done: Promise.resolve() };
      if (!rows.length) return report;
      let before = new Map<number, string[]>();
      const look = async (): Promise<void> => {
        let seen: Map<number, SeenProcess>;
        try {
          const pids = rows.map((row) => row.pid);
          // First the group, then its leader: a leader that is ours now was
          // when its group was read.
          before = await control.members(pids);
          seen = await control.look(pids);
        } catch (error) {
          report.left = rows.map((row) => ({ row, why: `the system did not say what runs: ${error instanceof Error ? error.message : String(error)}` }));
          return;
        }
        // Stopped meanwhile: the next start looks again.
        if (!db.isOpen) return;
        for (const row of rows) {
          const verdict = verdictOf(row, seen.get(row.pid));
          if (verdict.is === "orphan") {
            control.signal(row, "SIGTERM");
            end(row.id, "reaped");
            report.reaped.push(get(row.id)!);
            continue;
          }
          if (verdict.is === "gone") {
            // Windows keeps no group by which to see what it had started.
            end(row.id, "gone", null, row.pgid !== null);
            report.gone.push(get(row.id)!);
          }
          if (verdict.why) report.left.push({ row: get(row.id)!, why: verdict.why });
        }
      };
      report.looked = look().catch((error: unknown) => {
        console.error(`[processes] the processes an earlier start left could not be looked at: ${error instanceof Error ? error.message : String(error)}`);
      });
      report.done = report.looked.then(async () => {
        if (!report.reaped.length) return;
        await pause(graceMs);
        await endLeft(report.reaped, before);
      }).catch((error: unknown) => {
        console.error(`[processes] whether every process an earlier start left has ended could not be looked at: ${error instanceof Error ? error.message : String(error)}`);
      });
      return report;
    },
  };
}

/** What a row of an earlier boot's is now. `why`: it may still run, and is
 * left alone for this reason. */
function verdictOf(row: ProcessRow, seen: SeenProcess | undefined): { is: "orphan" | "gone" | "held"; why?: string } {
  if (!seen) return { is: "gone" };
  if (!row.osStartTime || !row.exe) return { is: "gone", why: "its start time was never recorded, so it cannot be told from another program" };
  // The number was given to another process since.
  if (seen.startTime !== row.osStartTime) return { is: "gone" };
  if (seen.exe !== row.exe) return { is: "gone", why: "it runs another program than the recorded one" };
  if (!signalable(row)) return { is: "gone", why: "it does not lead a process group of its own" };
  if (!seen.orphan) return { is: "held", why: "what started it still runs, maybe a second Hattera" };
  return { is: "orphan" };
}

/** A POSIX row is signalled only as the group spawnCli made for it (the
 * child leads its own group); never pid 1 or this process. */
function signalable(row: ProcessRow): boolean {
  if (row.pid <= 1 || row.pid === process.pid) return false;
  if (process.platform === "win32") return row.pgid === null;
  return row.pgid === row.pid;
}

// ── The operating system's view ───────────────────────────────────────────

/** Reads and signals real processes. */
export function osProcessControl(platform: NodeJS.Platform = process.platform): ProcessControl {
  return {
    facts: (pids) => readProcessFacts(pids, platform),
    look: (pids) => readProcessesNow(pids, platform),
    members: (leaders) => readGroups(leaders, platform),
    ...(platform === "win32" ? { trees: windowsProcesses } : {}),
    signal(row, signal) {
      if (platform === "win32") {
        // No groups: taskkill ends the tree, by force (no TERM on Windows).
        execFile("taskkill", ["/PID", String(row.pid), "/T", "/F"], { windowsHide: true, env: childEnv({ pass: DIRECT }) }, (error) => {
          if (error) console.error(`[processes] taskkill of orphan ${row.pid} failed: ${error.message}`);
        });
        return;
      }
      try {
        process.kill(-row.pid, signal);
      } catch (error) {
        // ESRCH: the group is already gone, which is the goal.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          console.error(`[processes] ${signal} to orphan group ${row.pid} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
  };
}

/** How long the system may take to say what runs. */
const LOOK_TIMEOUT_MS = 10_000;

/** What ps says of these pids, given up after LOOK_TIMEOUT_MS. */
function ask(pids: readonly number[], parent = false): Promise<string> {
  // The start time to the second, in a fixed locale and zone so two reads
  // compare equal, and the executable path.
  const args = ["-o", `pid=,${parent ? "ppid=," : ""}lstart=,comm=`, "-p", pids.join(",")];
  return new Promise((resolve, reject) => {
    execFile("ps", args, { env: psEnv(), encoding: "utf8", timeout: LOOK_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      // ps exits 1, without a word, when some pid is gone.
      if (error && (error.code !== 1 || stderr.trim())) reject(error);
      else resolve(stdout);
    });
  });
}

/** The facts of each pid that exists, read without blocking. */
export async function readProcessFacts(pids: readonly number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, ProcessFacts>> {
  if (platform === "win32") return new Map((await windowsNow()).flatMap((one) => pids.includes(one.pid) ? windowsFacts(one) : []));
  if (platform !== "linux") return parseFacts(await ask(pids));
  return new Map(pids.flatMap((pid) => {
    const facts = linuxFacts(pid);
    return facts ? [[pid, facts] as const] : [];
  }));
}

/** Every pid that exists, with its facts and whether what started it is gone,
 * read without blocking: for the sweep. */
export async function readProcessesNow(pids: readonly number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, SeenProcess>> {
  // ps on a Mac refuses the whole list over one number no process has there,
  // as in a data folder that came from another computer.
  const highest = platform === "darwin" ? 99_999 : Infinity;
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0 && pid <= highest))];
  if (!wanted.length) return new Map();
  if (platform === "linux") {
    return new Map(wanted.flatMap((pid) => {
      const facts = linuxFacts(pid);
      return facts ? [[pid, { ...facts, orphan: linuxOrphan(pid) }] as const] : [];
    }));
  }
  return platform === "win32" ? seenOnWindows(await windowsNow(), wanted) : parseLook(await ask(wanted, true));
}

/** Who is in the group of each leader (ProcessControl.members). */
export async function readGroups(leaders: readonly number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, string[]>> {
  if (platform === "win32") return new Map([...await readProcessesNow(leaders, platform)].map(([pid, seen]) => [pid, [`${pid} ${seen.startTime}`]]));
  const groups = new Map<number, string[]>(leaders.map((pid) => [pid, []]));
  for (const { pid, group, startTime } of await readSessions(platform)) groups.get(group)?.push(`${pid} ${startTime}`);
  return groups;
}

/** A process with its group and its session, for comparing only. */
export interface SessionProcess {
  pid: number;
  group: number;
  /** Linux: the session's number, which stays when its leader is gone. A Mac
   * does not tell it: the terminal, null without one or once the leader is
   * gone. */
  session: string | null;
  startTime: string;
}

/** Every process on Linux or a Mac. Rejects when the system does not answer. */
export async function readSessions(platform: NodeJS.Platform = process.platform): Promise<SessionProcess[]> {
  if (platform === "linux") {
    return readdirSync("/proc").flatMap((name) => {
      const fields = /^\d+$/.test(name) ? linuxStat(Number(name)) : null;
      return fields ? [{ pid: Number(name), group: Number(fields[2]), session: fields[3]!, startTime: fields[19]! }] : [];
    });
  }
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile("ps", ["-ax", "-o", "pgid=,pid=,tty=,lstart="], { env: psEnv(), encoding: "utf8", timeout: LOOK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  return parseSessions(stdout);
}

/** Parses what ps says of groups and terminals. */
export function parseSessions(stdout: string): SessionProcess[] {
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[2]), group: Number(match[1]), session: /^[?-]+$/.test(match[3]!) ? null : match[3]!, startTime: match[4]! }] : [];
  });
}

/** Every process on Windows. Rejects when the system does not answer. */
async function windowsNow(): Promise<WindowsProcess[]> {
  const all = await windowsProcessList(LOOK_TIMEOUT_MS);
  if (!all) throw new Error("Windows did not say what runs");
  return all;
}

const windowsFacts = ({ pid, started, exe }: WindowsProcess): (readonly [number, ProcessFacts])[] =>
  started && exe ? [[pid, { startTime: `win32:${started}`, exe }]] : [];

const isOrphan = (parent: number) => parent <= 1 || parent === process.pid;

/** Of these pids. Windows keeps the number of a parent that is gone, and may
 * give it to a later process: a parent is one that is there and not younger. */
export function seenOnWindows(all: readonly WindowsProcess[], pids: readonly number[]): Map<number, SeenProcess> {
  const listed = new Map(all.map((one) => [one.pid, one]));
  return new Map(pids.flatMap((pid) => {
    const one = listed.get(pid);
    const parent = one && listed.get(one.parent);
    return one ? windowsFacts(one).map(([, facts]) => [pid, { ...facts, orphan: !parent || parent.started > one.started || isOrphan(parent.pid) }] as const) : [];
  }));
}

/** Parses what ps says with the parent in it. One whose parent is gone has
 * process 1. */
export function parseLook(stdout: string): Map<number, SeenProcess> {
  const out = new Map<number, SeenProcess>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)(\s.*)$/.exec(line);
    const facts = match && parseFacts(`${match[1]}${match[3]}`).get(Number(match[1]));
    if (facts) out.set(Number(match[1]), { ...facts, orphan: isOrphan(Number(match[2])) });
  }
  return out;
}

const psEnv = () => childEnv({ pass: DIRECT, set: { LC_ALL: "C", TZ: "UTC" } });

/** Parses what ps says. */
export function parseFacts(stdout: string): Map<number, ProcessFacts> {
  const out = new Map<number, ProcessFacts>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (match) out.set(Number(match[1]), { startTime: `ps:${match[2].replace(/\s+/g, " ")}`, exe: match[3] });
  }
  return out;
}

/** Linux: /proc/<pid>/stat after the command name, which may hold spaces and
 * parentheses: state, parent, group, session, and at 19 the start time. Null when
 * there is no such process. */
function linuxStat(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  } catch {
    return null;
  }
}

/** Linux: the start time in clock ticks after boot (field 22 of
 * /proc/<pid>/stat) with the boot time, and the executable's link. */
function linuxFacts(pid: number): ProcessFacts | null {
  try {
    const ticks = linuxStat(pid)?.[19];
    const bootTime = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    if (!ticks || !bootTime) return null;
    return { startTime: `linux:${bootTime}:${ticks}`, exe: readlinkSync(`/proc/${pid}/exe`) };
  } catch {
    // No such process, or not ours to read: nothing to match on.
    return null;
  }
}

/** What takes in orphans on Linux: process 1, or the user's own service
 * manager. */
const LINUX_REAPERS = ["systemd", "init", "tini", "docker-init", "dumb-init", "catatonit"];

function linuxOrphan(pid: number): boolean {
  try {
    const fields = linuxStat(pid);
    if (!fields) return false;
    const parent = Number(fields[1]);
    // In a container process 1 can be a Hattera itself, so its name counts.
    return parent === 0 || parent === process.pid || LINUX_REAPERS.includes(readFileSync(`/proc/${parent}/comm`, "utf8").trim());
  } catch {
    // Not to be told: left alone.
    return false;
  }
}

// ── The recorder ──────────────────────────────────────────────────────────

/** Told how the record went. The store says when it fails; the routing spine
 * shows it in its health and waits for the end of an engine in a review
 * checkout. */
export interface ProcessWatch {
  settled(operation: "process-register" | "process-facts" | "process-exit", failure: string | null): void;
  exited(id: string): void;
}

/** How the recorder reads what identifies a program; tests replace it. */
export interface FactsReader {
  read(pids: readonly number[]): Promise<Map<number, ProcessFacts>>;
  /** How long a look waits for more programs, and for the short ones to end. */
  waitMs: number;
  /** After this a look is given up. */
  limitMs: number;
}

/** Windows answers through a PowerShell, which costs as much as a small
 * program, so one that ends within two seconds is not asked about. What that
 * costs: a crash in that time leaves a program without a start time, which
 * the next start leaves alone and says. */
const osFactsReader = (): FactsReader => ({ read: readProcessFacts, waitMs: process.platform === "win32" ? 2_000 : 0, limitMs: LOOK_TIMEOUT_MS });

/** Reads the facts of programs just started, one look at a time: what starts
 * during a look goes into the next one together, and one that ended is
 * neither asked about nor given an answer, since its number may be another's
 * by then. A look that fails or is given up loses its programs' facts only. */
function readStarts(reader: FactsReader, open: () => boolean, found: (id: string, pid: number, facts: ProcessFacts) => void): { add(id: string, pid: number): void; ended(id: string): void } {
  /** The programs without an answer, by their row. */
  const unread = new Map<string, number>();
  let looking = false;
  let failing = false;
  const after = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });
  async function look(): Promise<void> {
    if (reader.waitMs) await after(reader.waitMs);
    const asked = [...unread];
    if (!asked.length || !open()) return;
    let facts = new Map<number, ProcessFacts>();
    try {
      facts = await Promise.race([reader.read(asked.map(([, pid]) => pid)), after(reader.limitMs).then(() => { throw new Error("no answer in time"); })]);
      failing = false;
    } catch (error) {
      // Said once until it works again.
      if (!failing) console.error(`[processes] the start times of programs just started could not be read: ${error instanceof Error ? error.message : String(error)} (went on without them)`);
      failing = true;
    }
    for (const [id, pid] of asked) {
      const seen = facts.get(pid);
      if (unread.delete(id) && seen) found(id, pid, seen);
    }
  }
  function next(): void {
    if (looking || !unread.size || !open()) return;
    looking = true;
    void look().finally(() => {
      looking = false;
      next();
    });
  }
  return {
    add(id, pid) {
      unread.set(id, pid);
      next();
    },
    ended: (id) => void unread.delete(id),
  };
}

/** spawnCli's recorder while the store is open. A child that could not be
 * recorded still runs (failing its spawn would stop the turn over
 * bookkeeping); what is lost is that a crash would leave it unswept. The
 * start time and executable are read just after the spawn, without blocking
 * it (readStarts). `open` is false once the store closed. */
export function createProcessRecorder(processes: ProcessStore, open: () => boolean, watch: ProcessWatch, reader: FactsReader = osFactsReader()): CliProcessRecorder {
  // Said once until it works again: a full disk fails at every spawn.
  const failing = new Set<string>();
  function noted<T>(operation: Parameters<ProcessWatch["settled"]>[0], what: string, work: () => T): T | null {
    if (!open()) return null;
    let failure: string | null = null;
    let value: T | null = null;
    try {
      value = work();
    } catch (error) {
      failure = `${what}: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (failure === null) failing.delete(operation);
    else if (!failing.has(operation)) {
      failing.add(operation);
      console.error(`[processes] ${failure} (went on without it)`);
    }
    watch.settled(operation, failure);
    return value;
  }
  const starts = readStarts(reader, open, (id, pid, facts) => {
    noted("process-facts", `could not record the start time of process ${pid}`, () => processes.noteFacts(id, facts));
  });
  return {
    spawned(child, spawn) {
      const row = noted("process-register", `could not record process ${spawn.pid}`,
        () => processes.register({ pid: spawn.pid, pgid: spawn.pgid, sessionKey: spawn.owner.threadId ?? null, cwd: spawn.cwd }));
      if (!row) return;
      child.once("exit", (code, _signal, treeKnown, tree) => {
        starts.ended(row.id);
        noted("process-exit", `could not record the exit of process ${spawn.pid}`, () => processes.exited(row.id, code, treeKnown, tree));
        watch.exited(row.id);
      });
      starts.add(row.id, spawn.pid);
    },
  };
}
