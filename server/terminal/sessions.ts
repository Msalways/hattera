// The Terminal tab's live shells: at most a few at once, one per thread for
// each owner, each ended with every process group of its session.
//
// A session ends when its socket closes. The app keeps the socket while the
// chat stays open (src/lib/terminal-shells.ts), so that is when the chat
// closes or the page goes away, not when the Terminal tab or the panel is
// hidden. It also ends when the same owner opens the thread's terminal again (the
// older one is replaced, never shared), when its owner signs out or is
// revoked, when it sat with no input and no output for the idle window, when
// the server shuts down, or when the shell exits on its own.
//
// Nothing a shell prints is kept here: output goes straight to the socket.
// The audit trail records that a session started and ended (who, which
// thread and folder, how long, byte counts, exit code), never its content.
import type { TerminalEndReason } from "../../shared/api/terminal.ts";
import { releaseExitedPty } from "../../shared/exited-pty.mjs";
import { describeFailure } from "../../shared/request-listener.mjs";
import { readSessions, type SessionProcess } from "../routing/processes.ts";
import type { TerminalShell } from "./env.ts";
import type { Pty } from "./pty.ts";

export const MAX_TERMINAL_SESSIONS = 4;
export const TERMINAL_IDLE_MS = 30 * 60_000;
const KILL_GRACE_MS = 2_000;
const IDLE_CHECK_MS = 60_000;

export interface TerminalAuditStart {
  kind: "start";
  sessionId: string;
  owner: string;
  threadId: string;
  botId: string;
  folder: string;
  shell: string;
}
export interface TerminalAuditEnd {
  kind: "end";
  sessionId: string;
  owner: string;
  threadId: string;
  botId: string;
  folder: string;
  reason: TerminalEndReason;
  exitCode?: number;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
}
export type TerminalAudit = TerminalAuditStart | TerminalAuditEnd;

/** Where a session's output and its end go: the socket. */
export interface TerminalSink {
  output(chunk: string): void;
  end(reason: TerminalEndReason, exitCode?: number): void;
}

export interface TerminalSession {
  readonly id: string;
  readonly owner: string;
  readonly threadId: string;
  readonly folder: string;
  readonly shell: string;
  input(data: string): void;
  resize(cols: number, rows: number): void;
  /** Stop reading the shell's output (the socket is behind) or start again. */
  pause(): void;
  resume(): void;
  close(reason: TerminalEndReason): void;
}

export interface TerminalSessionsDeps<Actor> {
  spawn(shell: TerminalShell, cwd: string, cols: number, rows: number): Pty;
  /** Record a start or an end; `actor` is who opened the session. */
  audit(event: TerminalAudit, actor: Actor): void;
  /** Signal a whole process group (POSIX). Default: process.kill(-pid). */
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /** Every process with its group and session (POSIX). Default: the system's. */
  processes?: () => Promise<SessionProcess[]>;
  platform?: NodeJS.Platform;
  maxSessions?: number;
  idleMs?: number;
  killGraceMs?: number;
  now?: () => number;
  newId?: () => string;
}

export interface OpenTerminal<Actor> {
  /** Who opened it: a session id, or "desktop" for the desktop app's owner. */
  owner: string;
  /** Who opened it, as the audit trail names them. */
  actor: Actor;
  threadId: string;
  botId: string;
  folder: string;
  shell: TerminalShell;
  cols: number;
  rows: number;
  sink: TerminalSink;
}

export function createTerminalSessions<Actor>(deps: TerminalSessionsDeps<Actor>) {
  const platform = deps.platform ?? process.platform;
  const max = deps.maxSessions ?? MAX_TERMINAL_SESSIONS;
  const idleMs = deps.idleMs ?? TERMINAL_IDLE_MS;
  const grace = deps.killGraceMs ?? KILL_GRACE_MS;
  const now = deps.now ?? Date.now;
  const killGroup = deps.killGroup ?? ((pid, signal) => process.kill(-pid, signal));
  const processes = deps.processes ?? (() => readSessions(platform));
  let counter = 0;
  const newId = deps.newId ?? (() => `term-${now().toString(36)}-${(++counter).toString(36)}`);
  const live = new Map<string, TerminalSession & { lastActive: () => number }>();
  let idleTimer: ReturnType<typeof setInterval> | null = null;

  function watchIdle(): void {
    if (idleTimer || live.size === 0) return;
    idleTimer = setInterval(() => {
      const at = now();
      for (const session of live.values()) if (at - session.lastActive() >= idleMs) session.close("idle");
      if (live.size === 0 && idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    }, Math.min(IDLE_CHECK_MS, idleMs));
    idleTimer.unref?.();
  }

  /** Every process now; none when the system does not answer. */
  const look = () => processes().catch((error: unknown) => {
    console.error(`terminal: what a shell left running could not be looked at: ${describeFailure(error)}`);
    return [];
  });

  /** End the shell and every job in its session: SIGHUP to each process group
   * (what closing a terminal window sends), then SIGKILL to what is left
   * after a grace period. An interactive shell gives each background job a
   * group of its own, and nobody but the shell passes the hang-up on to
   * those: the kernel tells the shell and the foreground group alone. So the
   * groups are looked up while the shell is still there. When that fails,
   * only the shell's own group is ended. What left the session (setsid, a
   * daemon) is not ours to end. On Windows, closing the pseudoconsole ends
   * the processes attached to it. */
  async function terminate(pty: Pty): Promise<void> {
    if (platform === "win32") {
      try { pty.kill(); } catch { /* already gone */ }
      return;
    }
    const pid = pty.pid;
    let exited = false;
    pty.onExit(() => { exited = true; });
    // The shell's number is its own only until its exit is reported.
    const signal = (groups: Iterable<number>, name: "SIGHUP" | "SIGKILL") => {
      for (const group of new Set([...(exited ? [] : [pid]), ...groups])) {
        try { killGroup(group, name); } catch { /* already gone */ }
      }
    };
    const key = (one: SessionProcess) => `${one.pid} ${one.startTime}`;
    const before = await look();
    // A shell just started may still be in this server's own session, until
    // it leads its group.
    const session = before.find((one) => one.pid === pid && one.group === pid)?.session ?? undefined;
    const seen = new Map(before.filter((one) => one.session === session).map((one) => [key(one), one.group]));
    signal(seen.values(), "SIGHUP");
    if (!exited) { try { pty.kill("SIGHUP"); } catch { /* already gone */ } }
    const timer = setTimeout(async () => {
      const after = await look();
      // A session's number or terminal may be another's by now: it is still
      // this one while somebody seen in it is. On a Mac the link is gone with
      // the shell; a job seen before is then known by its unchanged group.
      const same = after.some((one) => one.session === session && seen.has(key(one)));
      signal(after.filter((one) => one.session === session ? same : one.session === null && seen.get(key(one)) === one.group).map((one) => one.group), "SIGKILL");
    }, grace);
    timer.unref?.();
  }

  function open(request: OpenTerminal<Actor>): { ok: true; session: TerminalSession } | { ok: false; reason: "too_many" } {
    for (const session of live.values()) {
      if (session.owner === request.owner && session.threadId === request.threadId) session.close("replaced");
    }
    if (live.size >= max) return { ok: false, reason: "too_many" };
    const id = newId();
    const started = now();
    let lastActive = started;
    let bytesIn = 0;
    let bytesOut = 0;
    let ended = false;
    const pty = deps.spawn(request.shell, request.folder, request.cols, request.rows);
    const base = { sessionId: id, owner: request.owner, threadId: request.threadId, botId: request.botId, folder: request.folder };

    const finish = (reason: TerminalEndReason, exitCode?: number) => {
      if (ended) return;
      ended = true;
      live.delete(id);
      dataListener.dispose();
      exitListener.dispose();
      // A shell that has reported its exit is not killed: its process id may
      // already be another process's. Only the reader node-pty left running
      // for it ends.
      if (reason !== "exit") void terminate(pty);
      else releaseExitedPty(pty);
      // This runs from the shell's own events and the idle timer, where a throw
      // ends the server. An end nobody could record is still an end.
      try {
        deps.audit({ kind: "end", ...base, reason, ...(exitCode !== undefined ? { exitCode } : {}), durationMs: now() - started, bytesIn, bytesOut }, request.actor);
      } catch (error) {
        console.error(`terminal: the end of ${id} was not recorded: ${describeFailure(error)}`);
      }
      request.sink.end(reason, exitCode);
    };
    const dataListener = pty.onData((chunk) => {
      if (ended) return;
      lastActive = now();
      bytesOut += Buffer.byteLength(chunk);
      request.sink.output(chunk);
    });
    const exitListener = pty.onExit(({ exitCode }) => {
      // The shell is gone; its group may not be (a job it left running).
      if (!ended && platform !== "win32") { try { killGroup(pty.pid, "SIGHUP"); } catch { /* already gone */ } }
      finish("exit", exitCode);
    });

    const session: TerminalSession & { lastActive: () => number } = {
      id,
      owner: request.owner,
      threadId: request.threadId,
      folder: request.folder,
      shell: request.shell.file,
      lastActive: () => lastActive,
      input: (data) => {
        if (ended) return;
        lastActive = now();
        bytesIn += Buffer.byteLength(data);
        pty.write(data);
      },
      resize: (cols, rows) => {
        if (ended) return;
        try { pty.resize(cols, rows); } catch { /* the shell exited meanwhile */ }
      },
      pause: () => { if (!ended) pty.pause(); },
      resume: () => { if (!ended) pty.resume(); },
      close: (reason) => finish(reason),
    };
    live.set(id, session);
    try {
      deps.audit({ kind: "start", ...base, shell: request.shell.file }, request.actor);
    } catch (error) {
      // No shell without a record of who opened it, and none left running.
      session.close("error");
      throw error;
    }
    watchIdle();
    return { ok: true, session };
  }

  return {
    open,
    count: () => live.size,
    /** End every session an owner opened (sign-out, revocation). */
    closeForOwner(owner: string): number {
      let closed = 0;
      for (const session of live.values()) {
        if (session.owner !== owner) continue;
        session.close("signed_out");
        closed++;
      }
      return closed;
    },
    closeAll(reason: TerminalEndReason = "shutdown"): void {
      for (const session of live.values()) session.close(reason);
      if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    },
  };
}

export type TerminalSessions<Actor> = ReturnType<typeof createTerminalSessions<Actor>>;
