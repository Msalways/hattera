// K4: the Terminal tab's sessions, against a fake pty. No shell is started
// here; the real one is server/terminal/pty.e2e.test.ts, run in CI.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionProcess } from "../routing/processes.ts";
import type { TerminalShell } from "./env.ts";
import type { Pty } from "./pty.ts";
import { createTerminalSessions, type TerminalAudit } from "./sessions.ts";

class FakePty {
  static next = 100;
  readonly pid = FakePty.next++;
  written: string[] = [];
  killed: (string | undefined)[] = [];
  paused = false;
  size: [number, number];
  private data = new Set<(chunk: string) => void>();
  private exit = new Set<(event: { exitCode: number }) => void>();
  constructor(cols: number, rows: number) { this.size = [cols, rows]; }
  onData = (listener: (chunk: string) => void) => { this.data.add(listener); return { dispose: () => this.data.delete(listener) }; };
  onExit = (listener: (event: { exitCode: number }) => void) => { this.exit.add(listener); return { dispose: () => this.exit.delete(listener) }; };
  write(data: string) { this.written.push(data); }
  resize(cols: number, rows: number) { this.size = [cols, rows]; }
  kill(signal?: string) { this.killed.push(signal); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  print(chunk: string) { for (const listener of this.data) listener(chunk); }
  quit(exitCode: number) { for (const listener of this.exit) listener({ exitCode }); }
}

const shell: TerminalShell = { file: "/bin/zsh", args: ["-l"], env: {} };
let clock: number;
let ptys: FakePty[];
let audits: { event: TerminalAudit; actor: string }[];
let groupSignals: [number, string][];
/** What the system says runs; an Error when it does not answer. */
let running: SessionProcess[] | Error;

function manager(options: { maxSessions?: number; idleMs?: number; platform?: NodeJS.Platform } = {}) {
  return createTerminalSessions<string>({
    spawn: (_shell, _cwd, cols, rows) => {
      const pty = new FakePty(cols, rows);
      ptys.push(pty);
      return pty as unknown as Pty;
    },
    audit: (event, actor) => audits.push({ event, actor }),
    killGroup: (pid, signal) => { groupSignals.push([pid, signal]); },
    processes: async () => { if (running instanceof Error) throw running; return running; },
    now: () => clock,
    killGraceMs: 2_000,
    // The POSIX path (process groups, SIGHUP) unless a test asks for Windows:
    // the default, process.platform, made these cases test the Windows path
    // on the Windows runner.
    platform: "linux",
    ...options,
  });
}

function sink() {
  const output: string[] = [];
  const ends: { reason: string; exitCode?: number }[] = [];
  return { output, ends, sink: { output: (chunk: string) => output.push(chunk), end: (reason: string, exitCode?: number) => ends.push({ reason, ...(exitCode !== undefined ? { exitCode } : {}) }) } };
}

const request = (owner: string, threadId: string, into = sink()) => ({
  owner, actor: `actor:${owner}`, threadId, botId: "pepper", folder: "/work/app", shell, cols: 80, rows: 24, sink: into.sink,
});

beforeEach(() => {
  vi.useFakeTimers();
  clock = 1_000;
  ptys = [];
  audits = [];
  groupSignals = [];
  running = [];
});
afterEach(() => vi.useRealTimers());

describe("terminal sessions", () => {
  it("passes input to the shell and its output to the socket, counting bytes but keeping no content", () => {
    const sessions = manager();
    const out = sink();
    const opened = sessions.open(request("s1", "t1", out));
    if (!opened.ok) throw new Error("not opened");
    opened.session.input("ls\r");
    ptys[0]!.print("file.txt\r\n");
    opened.session.resize(120, 40);
    expect(ptys[0]!.written).toEqual(["ls\r"]);
    expect(out.output).toEqual(["file.txt\r\n"]);
    expect(ptys[0]!.size).toEqual([120, 40]);
    clock += 5_000;
    opened.session.close("closed");
    expect(audits.map(({ event }) => event)).toEqual([
      { kind: "start", sessionId: expect.any(String), owner: "s1", threadId: "t1", botId: "pepper", folder: "/work/app", shell: "/bin/zsh" },
      { kind: "end", sessionId: expect.any(String), owner: "s1", threadId: "t1", botId: "pepper", folder: "/work/app", reason: "closed", durationMs: 5_000, bytesIn: 3, bytesOut: 10 },
    ]);
    expect(audits.every(({ actor }) => actor === "actor:s1")).toBe(true);
    expect(JSON.stringify(audits)).not.toContain("file.txt");
    expect(JSON.stringify(audits)).not.toContain("ls");
    expect(out.ends).toEqual([{ reason: "closed" }]);
  });

  it("ends the shell's whole process group: SIGHUP, then SIGKILL after the grace period", async () => {
    const sessions = manager();
    const opened = sessions.open(request("s1", "t1"));
    if (!opened.ok) throw new Error("not opened");
    const pid = ptys[0]!.pid;
    opened.session.close("closed");
    await vi.advanceTimersByTimeAsync(0);
    expect(groupSignals).toEqual([[pid, "SIGHUP"]]);
    expect(ptys[0]!.killed).toEqual(["SIGHUP"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(groupSignals).toEqual([[pid, "SIGHUP"], [pid, "SIGKILL"]]);
    // Closing twice does nothing more.
    opened.session.close("closed");
    expect(audits.filter(({ event }) => event.kind === "end")).toHaveLength(1);
  });

  describe("the jobs of the shell's session", () => {
    const one = (pid: number, group: number, session: string | null, startTime = "then"): SessionProcess => ({ pid, group, session, startTime });
    /** Closes a shell while `before` runs, and says what was signalled at once
     * and, with `after` running, at the end of the grace period. */
    async function closed(before: (shell: number) => SessionProcess[] | Error, after: (shell: number) => SessionProcess[] | Error, exits = true) {
      groupSignals = [];
      const opened = manager().open(request("s1", "t1"));
      if (!opened.ok) throw new Error("not opened");
      const pty = ptys.at(-1)!;
      running = before(pty.pid);
      opened.session.close("closed");
      await vi.advanceTimersByTimeAsync(0);
      const hungUp = groupSignals.splice(0);
      if (exits) pty.quit(0);
      running = after(pty.pid);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(groupSignals).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(hungUp.every(([, signal]) => signal === "SIGHUP") && groupSignals.every(([, signal]) => signal === "SIGKILL")).toBe(true);
      return { shell: pty.pid, hungUp: hungUp.map(([group]) => group), killed: groupSignals.map(([group]) => group) };
    }

    it("hangs up every group, and kills those that are left and those started meanwhile", async () => {
      const { shell: pid, hungUp, killed } = await closed(
        (sid) => [one(1, 1, "1"), one(sid, sid, `${sid}`), one(501, 501, `${sid}`), one(502, 501, `${sid}`), one(503, 503, `${sid}`), one(504, 504, "504")],
        (sid) => [one(1, 1, "1"), one(503, 503, `${sid}`), one(505, 505, `${sid}`), one(504, 504, "504")],
      );
      expect(hungUp).toEqual([pid, 501, 503]);
      expect(killed).toEqual([503, 505]);
    });

    it("kills the group a job was moved to, and a shell that is still there", async () => {
      const { shell: pid, killed } = await closed(
        (sid) => [one(sid, sid, "ttys003"), one(501, 501, "ttys003")],
        (sid) => [one(sid, sid, "ttys003"), one(501, 777, "ttys003")],
        false,
      );
      expect(killed).toEqual([pid, 777]);
    });

    it("leaves alone a process that got the number of one that ended, and a session or terminal that is another's now", async () => {
      const reused = await closed((sid) => [one(sid, sid, `${sid}`), one(501, 501, `${sid}`)], (sid) => [one(sid, sid, `${sid}`, "later"), one(501, 501, `${sid}`, "later")]);
      expect(reused.killed).toEqual([]);
      const terminal = await closed((sid) => [one(sid, sid, "ttys003"), one(501, 501, "ttys003")], () => [one(900, 900, "ttys003", "later"), one(501, 501, null, "later")]);
      expect(terminal.killed).toEqual([]);
    });

    it("knows a job on a Mac by its group once the shell is gone, and leaves one that left the session meanwhile", async () => {
      const { killed } = await closed(
        (sid) => [one(sid, sid, "ttys003"), one(501, 501, "ttys003"), one(502, sid, "ttys003"), one(600, 600, null)],
        () => [one(501, 501, null), one(502, 502, null), one(600, 600, null)],
      );
      expect(killed).toEqual([501]);
    });

    it("never takes this server's session for the shell's while the shell is just starting", async () => {
      const { shell: pid, hungUp, killed } = await closed((sid) => [one(40, 40, "40"), one(sid, 40, "40")], () => [one(40, 40, "40")]);
      expect(hungUp).toEqual([pid]);
      expect(killed).toEqual([]);
    });

    it("ends the shell's own group when the system does not say what runs, but not after its exit", async () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const silent = () => new Error("no answer");
      const there = await closed(silent, silent, false);
      expect([there.hungUp, there.killed]).toEqual([[there.shell], [there.shell]]);
      const gone = await closed(silent, silent);
      expect([gone.hungUp, gone.killed]).toEqual([[gone.shell], []]);
      expect(said).toHaveBeenCalledTimes(4);
      said.mockRestore();
    });
  });

  it("closes the pseudoconsole on Windows", () => {
    const sessions = manager({ platform: "win32" });
    const opened = sessions.open(request("s1", "t1"));
    if (!opened.ok) throw new Error("not opened");
    opened.session.close("closed");
    expect(ptys[0]!.killed).toEqual([undefined]);
    expect(groupSignals).toEqual([]);
  });

  it("reports the shell's own exit with its code, and hangs up what it left in its group", () => {
    const sessions = manager();
    const out = sink();
    sessions.open(request("s1", "t1", out));
    ptys[0]!.quit(3);
    expect(out.ends).toEqual([{ reason: "exit", exitCode: 3 }]);
    expect(groupSignals).toEqual([[ptys[0]!.pid, "SIGHUP"]]);
    expect(audits.at(-1)!.event).toMatchObject({ kind: "end", reason: "exit", exitCode: 3 });
    expect(sessions.count()).toBe(0);
  });

  it("ends node-pty's reader of a Windows shell that exits by itself, and kills nothing: its process id may be another's", () => {
    const sessions = manager({ platform: "win32" });
    const out = sink();
    const opened = sessions.open(request("s1", "t1", out));
    if (!opened.ok) throw new Error("not opened");
    const dispose = vi.fn();
    Object.assign(ptys[0]!, { _agent: { _conoutSocketWorker: { dispose } } });
    ptys[0]!.quit(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(ptys[0]!.killed).toEqual([]);
    expect(groupSignals).toEqual([]);
    expect(out.ends).toEqual([{ reason: "exit", exitCode: 0 }]);
    opened.session.close("closed");
    expect(ptys[0]!.killed).toEqual([]);
  });

  it("replaces the same owner's terminal in the same thread instead of keeping two", () => {
    const sessions = manager();
    const first = sink();
    sessions.open(request("s1", "t1", first));
    sessions.open(request("s1", "t1"));
    expect(first.ends).toEqual([{ reason: "replaced" }]);
    expect(sessions.count()).toBe(1);
  });

  it("caps how many are open at once", () => {
    const sessions = manager({ maxSessions: 2 });
    expect(sessions.open(request("s1", "t1")).ok).toBe(true);
    expect(sessions.open(request("s1", "t2")).ok).toBe(true);
    expect(sessions.open(request("s1", "t3"))).toEqual({ ok: false, reason: "too_many" });
    expect(ptys).toHaveLength(2);
  });

  it("ends every shell an owner opened when they sign out, and only theirs", () => {
    const sessions = manager();
    const mine = sink();
    const theirs = sink();
    sessions.open(request("s1", "t1", mine));
    sessions.open(request("s2", "t1", theirs));
    expect(sessions.closeForOwner("s1")).toBe(1);
    expect(mine.ends).toEqual([{ reason: "signed_out" }]);
    expect(theirs.ends).toEqual([]);
  });

  it("ends a shell with no input and no output for the idle window", () => {
    const sessions = manager({ idleMs: 60_000 });
    const out = sink();
    const opened = sessions.open(request("s1", "t1", out));
    if (!opened.ok) throw new Error("not opened");
    clock += 50_000;
    ptys[0]!.print("still building\r\n");
    clock += 50_000;
    vi.advanceTimersByTime(60_000);
    expect(out.ends).toEqual([]);
    clock += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(out.ends).toEqual([{ reason: "idle" }]);
  });

  it("pauses and resumes reading the shell when the socket falls behind", () => {
    const sessions = manager();
    const opened = sessions.open(request("s1", "t1"));
    if (!opened.ok) throw new Error("not opened");
    opened.session.pause();
    expect(ptys[0]!.paused).toBe(true);
    opened.session.resume();
    expect(ptys[0]!.paused).toBe(false);
  });

  it("closes everything at shutdown", () => {
    const sessions = manager();
    const a = sink();
    const b = sink();
    sessions.open(request("s1", "t1", a));
    sessions.open(request("desktop", "t2", b));
    sessions.closeAll();
    expect([...a.ends, ...b.ends]).toEqual([{ reason: "shutdown" }, { reason: "shutdown" }]);
    expect(sessions.count()).toBe(0);
  });
});
