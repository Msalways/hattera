// The process table and the orphan sweep (P2-09).
//
// Every child spawnCli starts is registered (server/procs.ts calls the
// recorder the spine installs) before spawnCli returns: pid, process group,
// the thread it was spawned for when the driver said, and the live run and
// segment on that thread. Its OS start time and executable are read from
// the operating system just after, and its exit ends the row.
//
// At boot, before any run is resumed, `sweep` looks at every row an earlier
// boot left `live`. A process that still matches on pid AND start time AND
// executable is an orphan of that boot: its process group gets SIGTERM, then
// SIGKILL after a grace period (Windows: taskkill of its tree), and the row
// is `reaped`. Anything else (no such pid, a recycled pid with another start
// time or executable, or a row whose facts were never read) is `gone` and is
// never signalled. Killing the wrong process is the worst outcome here, so a
// pid alone never decides.
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { childEnv, DIRECT } from "../child-env.ts";
import { ulid } from "../hdb/ulid.ts";
import { folderHolds } from "../workspaces/real-path.ts";

export type ProcessState = "live" | "exited" | "reaped" | "gone";

/** What the operating system says identifies a running process. */
export interface ProcessFacts {
  /** Opaque, compared for equality only. */
  startTime: string;
  exe: string;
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

export interface SweepReport {
  /** Orphans of an earlier boot that matched and were signalled. */
  reaped: ProcessRow[];
  /** Earlier rows whose process is gone or is not theirs any more. */
  gone: ProcessRow[];
  /** Settles when every reaped group got its SIGKILL, if it needed one. */
  done: Promise<void>;
}

/** How the sweep reads and signals processes; tests replace it. */
export interface ProcessControl {
  /** The facts of each pid that exists, read now. */
  facts(pids: readonly number[]): Map<number, ProcessFacts>;
  /** Stops a process tree: POSIX signals its group, Windows ends its tree. */
  signal(row: Pick<ProcessRow, "pid" | "pgid">, signal: "SIGTERM" | "SIGKILL"): void;
}

export interface ProcessStore {
  /** A child was just spawned: its row, before spawnCli returns. */
  register(spawn: { pid: number; pgid: number | null; sessionKey?: string | null; cwd?: string | null }): ProcessRow;
  /** Its start time and executable, read just after the spawn. */
  noteFacts(id: string, facts: ProcessFacts | null): void;
  /** It exited (a clean exit or not). `treeKnown` false: what it started may
   * still run. */
  exited(id: string, exitCode: number | null, treeKnown?: boolean): void;
  get(id: string): ProcessRow | null;
  /** Live rows of a run (P2-13 stops a run's processes). */
  liveForRun(runId: string): ProcessRow[];
  /** Live rows whose working folder is `folder` or inside it, whatever
   * spawned them (A4: a review checkout is in use while one runs there). */
  liveUnder(folder: string): ProcessRow[];
  /** Rows of this boot whose working folder is `folder` or inside it, and that
   * have ended without anybody knowing whether what they started has. */
  treeUnknownUnder(folder: string): ProcessRow[];
  /** Whether the process of a live row is still there (P2-14's probe after
   * a sleep): its pid exists and, when its start time and executable were
   * read, they still match. A row whose facts were never read counts as
   * there while its pid exists: a pid alone never decides it is gone. */
  isAlive(row: ProcessRow): boolean;
  /** Stops a cancelled run's processes (P2-13): each live process this boot
   * spawned for the run gets SIGTERM (its group; Windows ends its tree),
   * then SIGKILL after the grace if it has not exited. Returns the rows
   * signalled. */
  stopRun(runId: string, options?: { graceMs?: number }): { stopped: ProcessRow[]; done: Promise<void> };
  /** The boot pass: stop earlier boots' orphans. */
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

export function createProcessStore(hdb: { db: DatabaseSync; bootId: string }, now: () => number = Date.now, control: ProcessControl = osProcessControl()): ProcessStore {
  const { db, bootId } = hdb;
  const get = (id: string): ProcessRow | null => {
    const row = db.prepare("SELECT * FROM run_processes WHERE id = ?").get(id) as Row | undefined;
    return row ? toProcess(row) : null;
  };
  const end = (id: string, state: Exclude<ProcessState, "live">, exitCode: number | null = null, treeKnown = true) => {
    db.prepare("UPDATE run_processes SET state = ?, exit_code = ?, ended_at = ?, tree_unknown = ? WHERE id = ? AND state = 'live'").run(state, exitCode, now(), treeKnown ? 0 : 1, id);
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
    exited(id, exitCode, treeKnown) {
      end(id, "exited", exitCode, treeKnown);
    },
    get,
    liveForRun(runId) {
      return (db.prepare("SELECT * FROM run_processes WHERE run_id = ? AND state = 'live' ORDER BY started_at, id").all(runId) as unknown as Row[]).map(toProcess);
    },
    liveUnder(folder) {
      return (db.prepare("SELECT * FROM run_processes WHERE state = 'live' AND cwd IS NOT NULL ORDER BY started_at, id").all() as unknown as Row[]).map(toProcess)
        .filter((row) => folderHolds(folder, row.cwd!));
    },
    treeUnknownUnder(folder) {
      return (db.prepare("SELECT * FROM run_processes WHERE tree_unknown = 1 AND boot_id = ? AND cwd IS NOT NULL ORDER BY started_at, id").all(bootId) as unknown as Row[]).map(toProcess)
        .filter((row) => folderHolds(folder, row.cwd!));
    },
    isAlive(row) {
      const seen = control.facts([row.pid]).get(row.pid);
      if (!seen) return false;
      return !row.osStartTime || !row.exe || (seen.startTime === row.osStartTime && seen.exe === row.exe);
    },
    stopRun(runId, { graceMs = ORPHAN_GRACE_MS } = {}) {
      // Only this boot's children: an earlier boot's are the sweep's, which
      // checks start time and executable before it signals.
      const rows = (db.prepare("SELECT * FROM run_processes WHERE run_id = ? AND state = 'live' AND boot_id = ? ORDER BY started_at, id").all(runId, bootId) as unknown as Row[])
        .map(toProcess).filter(signalable);
      for (const row of rows) control.signal(row, "SIGTERM");
      const done = !rows.length ? Promise.resolve() : new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          // A process that exited in the grace period has its row ended; its
          // pid may already belong to another process.
          for (const row of rows) if (get(row.id)?.state === "live") control.signal(row, "SIGKILL");
          resolve();
        }, graceMs);
        timer.unref?.();
      });
      return { stopped: rows, done };
    },
    sweep({ graceMs = ORPHAN_GRACE_MS } = {}) {
      const rows = (db.prepare("SELECT * FROM run_processes WHERE state = 'live' AND boot_id != ? ORDER BY started_at, id").all(bootId) as unknown as Row[]).map(toProcess);
      if (!rows.length) return { reaped: [], gone: [], done: Promise.resolve() };
      const matches = (row: ProcessRow, facts: Map<number, ProcessFacts>) => {
        const seen = facts.get(row.pid);
        return Boolean(row.osStartTime && row.exe && seen && seen.startTime === row.osStartTime && seen.exe === row.exe);
      };
      const facts = control.facts(rows.map((row) => row.pid));
      const reaped: ProcessRow[] = [];
      const gone: ProcessRow[] = [];
      for (const row of rows) {
        if (matches(row, facts) && signalable(row)) {
          control.signal(row, "SIGTERM");
          end(row.id, "reaped");
          reaped.push(get(row.id)!);
        } else {
          // Windows keeps no group by which to see what it had started.
          end(row.id, "gone", null, row.pgid !== null);
          gone.push(get(row.id)!);
        }
      }
      const done = !reaped.length ? Promise.resolve() : new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          // Only what still matches gets SIGKILL: a group that went away in
          // the grace period may have a recycled pid by now.
          const later = control.facts(reaped.map((row) => row.pid));
          for (const row of reaped) if (matches(row, later)) control.signal(row, "SIGKILL");
          resolve();
        }, graceMs);
        timer.unref?.();
      });
      return { reaped, gone, done };
    },
  };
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
    facts: (pids) => readProcessFactsSync(pids, platform),
    signal(row, signal) {
      if (platform === "win32") {
        // No groups: taskkill ends the tree, by force (no TERM on Windows).
        try {
          execFileSync("taskkill", ["/PID", String(row.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", env: childEnv({ pass: DIRECT }) });
        } catch (error) {
          console.error(`[processes] taskkill of orphan ${row.pid} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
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

/** The facts of one pid, read without blocking: for a row just spawned. */
export function readProcessFacts(pid: number, platform: NodeJS.Platform = process.platform): Promise<ProcessFacts | null> {
  if (platform === "linux") return Promise.resolve(linuxFacts(pid));
  const command = factsCommand([pid], platform);
  return new Promise((resolve) => {
    execFile(command.file, command.args, { windowsHide: true, env: command.env, encoding: "utf8" }, (error, stdout) => {
      // ps exits 1 when the pid is gone: no facts, not an error.
      resolve(error && !stdout ? null : parseFacts(stdout, platform).get(pid) ?? null);
    });
  });
}

/** The facts of every pid that exists, read now: for the boot pass. */
export function readProcessFactsSync(pids: readonly number[], platform: NodeJS.Platform = process.platform): Map<number, ProcessFacts> {
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (!wanted.length) return new Map();
  if (platform === "linux") {
    const out = new Map<number, ProcessFacts>();
    for (const pid of wanted) {
      const facts = linuxFacts(pid);
      if (facts) out.set(pid, facts);
    }
    return out;
  }
  const command = factsCommand(wanted, platform);
  let stdout = "";
  try {
    stdout = execFileSync(command.file, command.args, { windowsHide: true, env: command.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits 1 when some pid is gone and still prints the others.
    stdout = String((error as { stdout?: unknown }).stdout ?? "");
  }
  return parseFacts(stdout, platform);
}

function factsCommand(pids: readonly number[], platform: NodeJS.Platform): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (platform === "win32") {
    const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
    const script = `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { "$($_.ProcessId)|$($_.CreationDate.ToUniversalTime().ToString('o'))|$($_.ExecutablePath)" }`;
    return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script], env: childEnv({ pass: DIRECT }) };
  }
  // macOS and other BSDs: the start time to the second, in a fixed locale and
  // zone so two reads compare equal, and the executable path.
  return { file: "ps", args: ["-o", "pid=,lstart=,comm=", "-p", pids.join(",")], env: childEnv({ pass: DIRECT, set: { LC_ALL: "C", TZ: "UTC" } }) };
}

/** Parses the output of factsCommand. */
export function parseFacts(stdout: string, platform: NodeJS.Platform): Map<number, ProcessFacts> {
  const out = new Map<number, ProcessFacts>();
  for (const line of stdout.split(/\r?\n/)) {
    if (platform === "win32") {
      const [pid, startTime, ...exe] = line.trim().split("|");
      const path = exe.join("|");
      if (/^\d+$/.test(pid ?? "") && startTime && path) out.set(Number(pid), { startTime: `win32:${startTime}`, exe: path });
      continue;
    }
    const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (match) out.set(Number(match[1]), { startTime: `ps:${match[2].replace(/\s+/g, " ")}`, exe: match[3] });
  }
  return out;
}

/** Linux: the start time in clock ticks after boot (field 22 of
 * /proc/<pid>/stat) with the boot time, and the executable's link. */
function linuxFacts(pid: number): ProcessFacts | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after the command name, which may hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const ticks = fields[19];
    const bootTime = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    if (!ticks || !bootTime) return null;
    return { startTime: `linux:${bootTime}:${ticks}`, exe: readlinkSync(`/proc/${pid}/exe`) };
  } catch {
    // No such process, or not ours to read: nothing to match on.
    return null;
  }
}
