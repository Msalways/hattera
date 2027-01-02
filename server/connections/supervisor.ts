// The app gateway's helpers: one process per connection (child.ts), so an app
// that crashes or stalls its helper touches no other app and no chat.
//
//   - A helper starts with the first call, and stops after ten idle minutes. A
//     conversation that is idle that long loses its session with the app, and
//     its next call opens a new one.
//   - After a crash it starts again with a growing wait; after MAX_CRASHES
//     inside CRASH_WINDOW_MS (the embedder's numbers) the connection has
//     failed, and every call is told when it may try again. The first call
//     after that starts the helper once more; another crash doubles the wait.
//   - A helper asks before a call goes out to the app, and from the answer on
//     the call counts as sent. One that had been sent when its helper went
//     away ends as "outcome-unknown" and is never sent again. One that had not
//     waits for the next helper.
//   - A helper that stops answering is killed, which counts as a crash.
//   - A conversation is not idle while its turn runs, however long the model
//     thinks: a program (program.ts) or a session with an app would lose what
//     it holds in the middle of the work.
//
// The settings, sign-in included, come from the function given at
// construction. It is asked before every call, so a sign-in close to its end
// is refreshed before the app refuses it, and a changed address or command, or
// a removed connection, ends the helper that still has the old one.
import type { ChildProcess } from "node:child_process";

import type { McpServerSpec, RemoteMcpSpec, StdioMcpSpec } from "../contracts.ts";
import { BACKOFF_MS, CRASH_WINDOW_MS, IDLE_MS, MAX_CRASHES } from "../knowledge/embedder/client.ts";
import { OUTCOME_UNKNOWN, remoteMcpSpec } from "../mcp-http.ts";
import { LOOK_MS as LIST_LOOK_MS, type SeenTree } from "../process-tree.ts";
import { recordStartedElsewhere } from "../procs.ts";
import { folderHolds } from "../workspaces/real-path.ts";
import { forkConnectionChild } from "./fork.ts";
import type { ConnectionCall, FromConnectionChild, ToConnectionChild } from "./protocol.ts";
import { type AppRefusal, ConnectionCallError, type ConnectionCaller, type ConnectionFailure, type ConnectionHelpers, type ConnectionSession } from "./types.ts";

/** How often a running helper is looked at: is it answering, is it idle. */
const LOOK_MS = 30_000;
/** How long a helper may take to close its sessions when told to stop. */
const STOP_MS = 5_000;
/** How long a connection that failed is left alone: at first, and at most
 * after a doubling for each further crash. Long enough that an app's fault is
 * not hammered, short enough that nobody has to switch anything on again. */
const FAILED_MS = [60_000, 30 * 60_000] as const;

export interface ConnectionHelpersOptions {
  /** The connection's address and headers as they are now, the sign-in among
   * them, or its command; undefined when it was removed or needs a new sign-in.
   * `refused` are settings the app has just answered 401 to: give fresh ones if
   * there are any, even where the old ones look valid. */
  settings(connection: string, refused?: RemoteMcpSpec): Promise<McpServerSpec | undefined>;
  /** Where a program works for this conversation, what it gets there besides
   * (workspaceVariables), whether it may reach the desktop, and where the whole
   * of an answer goes that is cut. Asked before each of its calls. */
  place?: (caller: ConnectionCaller) => { folder?: string | undefined; env?: Record<string, string>; screen?: boolean; spillDir: string };
  /** Whether a turn of this conversation is running. */
  working?: (caller: ConnectionCaller) => boolean;
  /** Given the app's address, or nothing for a program. */
  spawn?: (url: string | undefined) => ChildProcess;
  idleMs?: number;
  lookMs?: number;
  backoffMs?: readonly number[];
  now?: () => number;
  stopMs?: number;
  /** How much longer a helper may take to end a program because it looks first
   * at what the program has started: on Windows. A program that were ended
   * meanwhile would never have been told. */
  lookFirstMs?: number;
}

export { forkConnectionChild };

export type ConnectionState = "stopped" | "running" | "restarting" | "failed";

export interface ConnectionSupervisor extends ConnectionHelpers {
  state(connection: string): ConnectionState;
  /** The connection was edited, signed in anew, removed, or switched on again
   * after it failed: ends its helper and forgets its crashes. */
  reset(connection: string): Promise<void>;
  /** Ends the sessions this holds for, and their calls. Others go on. */
  closeWhere(holds: (connection: string, caller: ConnectionCaller) => boolean): void;
  /** Ends the programs that work in this folder, with their calls, before it is
   * deleted, and starts none there meanwhile: how many have ended, and how many
   * could not be. */
  endProgramsIn(folder: string): Promise<{ ended: number; left: number }>;
  /** Whether this process is a program that runs for a connection. */
  isProgram(pid: number): boolean;
}

const failure = (kind: ConnectionFailure, message: string, code = -32603, refusal?: AppRefusal) => new ConnectionCallError(kind, code, message, refusal);
const cancelled = () => failure("cancelled", "MCP request cancelled. It was never sent to the app.", -32800);
const cancelledAfterSending = () => failure("cancelled-after-sending", `MCP request cancelled after it had been sent to the app. ${OUTCOME_UNKNOWN}`, -32800);
const interrupted = () => failure("outcome-unknown", `The connection to this app stopped before the app answered. ${OUTCOME_UNKNOWN}`);
const notStarted = () => failure("unavailable", "The connection to this app was stopped, so nothing was sent to it.");
const folderGoes = () => failure("unavailable", "The folder this conversation works in is being deleted, so nothing was sent to this app.");
const noPlace = () => failure("unavailable", "This app's program could not be given what it needs in this conversation's folder, so nothing was sent to it.");
const notSetUp = () => failure("unavailable", "This app is not connected any more, or needs a new sign-in. Open Plugins → MCP servers.");
const failed = (waitMs: number) => {
  const minutes = Math.ceil(waitMs / 60_000);
  return failure("unavailable", "The connection to this app stopped several times in a row, so nothing was sent. "
    + `It can be tried again in ${minutes === 1 ? "one minute" : `${minutes} minutes`}.`);
};

/** Settles with `promise`, or as cancelled as soon as `signal` fires: a call
 * that waits for settings or a sign-in can be given up as well. */
function unlessCancelled<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(cancelled());
    if (signal.aborted) cancel();
    signal.addEventListener("abort", cancel, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Whether it is the same app: all of a program's settings count. */
const sameAddress = (a: McpServerSpec, b: McpServerSpec) => ("url" in a && "url" in b ? a.type === b.type && a.url === b.url
  : JSON.stringify(a) === JSON.stringify(b));
const headersOf = (spec: McpServerSpec) => ("url" in spec ? JSON.stringify(spec.headers) : undefined);
const sameHeaders = (a: McpServerSpec, b: McpServerSpec) => headersOf(a) === headersOf(b);

const programSpec = ({ command, args, env }: StdioMcpSpec): StdioMcpSpec => ({ command, args, env });

/** A program that a helper runs. */
interface Program {
  folder: string;
  /** Settled when it has ended. */
  gone: Promise<void>;
  /** `treeKnown` false: what it started may still run. `tree`: what is known
   * of that. */
  isGone(treeKnown: boolean, tree?: SeenTree): void;
  /** Tells its helper to end it. */
  end(): void;
  /** Its helper has begun to. */
  ending(): boolean;
  /** It has not ended in time. A helper that did not even hear of it is ended;
   * one that did still has the programs of other conversations, so there only
   * this program is. */
  giveUp(): void;
}

/** How a call is watched while it is under way. */
interface Watch {
  signal?: AbortSignal | undefined;
  /** Whether the call may still go out, by its caller. */
  allowed?: (() => boolean) | undefined;
  /** It has gone out, at least once. */
  left?: boolean;
}

interface Waiting {
  call: ConnectionCall;
  watch: Watch;
  /** Let out to the app by this helper, so a crash leaves it unknown. */
  sent: boolean;
  resolve(result: string): void;
  reject(error: ConnectionCallError): void;
}

type Settings = Required<Omit<ConnectionHelpersOptions, "settings" | "place" | "working">> & {
  working(session: string): boolean;
  onNotification(session: string, line: string): void;
  /** Helper processes told to stop, until each is gone. */
  ending: Set<Promise<void>>;
  /** The programs of every helper, by the id of their process. */
  programs: Map<number, Program>;
};

/** One connection's helper process, through its stops and restarts. */
class Helper {
  spec: McpServerSpec;
  private readonly options: Settings;
  /** Replaced or removed: it starts no process again. */
  private retired = false;
  private child: ChildProcess | undefined;
  private ready = false;
  /** Looks since the helper last said anything. */
  private silent = 0;
  private looking: ReturnType<typeof setInterval> | undefined;
  private restarting: ReturnType<typeof setTimeout> | undefined;
  private crashes: number[] = [];
  /** Crashes since the connection failed, that one included; 0 while it works. */
  private failures = 0;
  private startAt = 0;
  private lastUse = 0;
  private nextId = 1;
  private readonly calls = new Map<number, Waiting>();
  /** What waits for the helper's answer to each ping, in their order. */
  private readonly pings: (() => void)[] = [];
  /** Sessions the running helper may have open, and when each was last used. */
  private readonly used = new Map<string, number>();

  constructor(spec: McpServerSpec, options: Settings) {
    this.spec = spec;
    this.options = options;
  }

  get state(): ConnectionState {
    if (this.child) return "running";
    if (this.failures && this.startAt > this.options.now()) return "failed";
    return this.restarting ? "restarting" : "stopped";
  }

  use(spec: McpServerSpec): void {
    if (sameHeaders(spec, this.spec)) return;
    this.spec = spec;
    if (this.ready) this.tell({ type: "settings", spec });
  }

  run(body: Omit<ConnectionCall, "id">, watch: Watch): Promise<string> {
    const { signal } = watch;
    if (this.retired) return Promise.reject(notStarted());
    if (this.state === "failed") return Promise.reject(failed(this.startAt - this.options.now()));
    return new Promise<string>((resolve, reject) => {
      const call = { ...body, id: this.nextId++ };
      const cancel = () => this.cancel(call.id);
      const settled = () => {
        signal?.removeEventListener("abort", cancel);
        this.calls.delete(call.id);
        this.touch(call.session);
      };
      const waiting: Waiting = {
        call, watch, sent: false,
        resolve: (result) => { settled(); resolve(result); },
        reject: (error) => { settled(); reject(error); },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.calls.set(call.id, waiting);
      this.touch(call.session);
      if (signal?.aborted) cancel();
      else if (this.ready) this.pass(waiting);
      else this.start();
    });
  }

  /** Ends one conversation's session, and its calls. */
  close(session: string): void {
    for (const { call } of this.calls.values()) if (call.session === session) this.cancel(call.id);
    if (this.used.delete(session) && this.ready) this.tell({ type: "close", session });
  }

  /** No program starts in this folder for a call it has already. Settles when
   * the helper has told of every one it had started. */
  leaveFolder(folder: string): Promise<void> {
    for (const { call, sent } of this.calls.values()) if (!sent && call.folder && folderHolds(folder, call.folder)) this.cancel(call.id, folderGoes());
    return this.ready ? new Promise((resolve) => this.ping(resolve)) : Promise.resolve();
  }

  private ping(heard: () => void): void {
    this.pings.push(heard);
    this.tell({ type: "ping" });
  }

  retire(): Promise<void> {
    this.retired = true;
    return this.end();
  }

  /** Stops the helper process; a later call starts another. Settles when the
   * process is gone. */
  private end(): Promise<void> {
    const child = this.child;
    this.gone();
    clearTimeout(this.restarting);
    this.restarting = undefined;
    for (const waiting of this.calls.values()) waiting.reject(waiting.sent ? interrupted() : notStarted());
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    child.send({ type: "shutdown" } satisfies ToConnectionChild, () => {});
    const kill = setTimeout(() => child.kill("SIGKILL"), this.options.stopMs + this.options.lookFirstMs);
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => {
        clearTimeout(kill);
        this.options.ending.delete(exited);
        resolve();
      });
    });
    this.options.ending.add(exited);
    return exited;
  }

  private touch(session: string): void {
    this.lastUse = this.options.now();
    if (this.child) this.used.set(session, this.lastUse);
  }

  private tell(message: ToConnectionChild): void {
    // A helper that can no longer be told anything has gone: its exit says so.
    this.child?.send(message, () => {});
  }

  /** Hands a call to the helper, which asks again before it goes out. */
  private pass(waiting: Waiting): void {
    if (waiting.watch.allowed?.() ?? true) this.tell(waiting.call);
    else this.cancel(waiting.call.id);
  }

  /** The app's session is open and the call would leave now. */
  private leaving(id: number): void {
    const waiting = this.calls.get(id);
    if (!waiting) return this.tell({ type: "cancel", id });
    if (!(waiting.watch.allowed?.() ?? true)) return this.cancel(id);
    waiting.sent = waiting.watch.left = true;
    this.tell({ type: "go", id });
  }

  private cancel(id: number, why?: ConnectionCallError): void {
    const waiting = this.calls.get(id);
    if (!waiting) return;
    if (this.ready) this.tell({ type: "cancel", id });
    waiting.reject(why ?? (waiting.watch.left ? cancelledAfterSending() : cancelled()));
  }

  private gone(): void {
    this.child = undefined;
    this.ready = false;
    this.used.clear();
    for (const heard of this.pings.splice(0)) heard();
    clearInterval(this.looking);
  }

  private start(): void {
    if (this.child || this.restarting) return;
    const wait = this.startAt - this.options.now();
    if (wait > 0) {
      this.restarting = setTimeout(() => {
        this.restarting = undefined;
        if (this.calls.size) this.start();
      }, wait);
      return;
    }
    let child: ChildProcess;
    // Node throws some failures to start a process, and emits the others.
    try { child = this.options.spawn("url" in this.spec ? this.spec.url : undefined); } catch { return this.crashed(); }
    this.child = child;
    this.silent = 0;
    this.looking = setInterval(() => this.look(), this.options.lookMs);
    this.looking.unref();
    this.follow(child);
    child.on("error", () => { if (this.child === child && child.pid === undefined) this.crashed(); });
    // The helper never ends on its own, so an exit nobody asked for is a crash.
    child.on("exit", () => { if (this.child === child) this.crashed(); });
    child.on("message", (message) => { if (this.child === child) this.hear(message as FromConnectionChild); });
  }

  /** Keeps the list of this helper's programs, to the end also when it was
   * replaced. Each is recorded like an engine, for the next start of Hattera
   * to find should both of them be gone without a word. */
  private follow(child: ChildProcess): void {
    const { programs } = this.options;
    const own = new Set<number>();
    /** Those the helper has begun to end. */
    const stopping = new Set<number>();
    /** Those that have ended themselves: their id may be another's by now. */
    const over = new Set<number>();
    const kill = (pid: number) => {
      // Each leads a process group (procs.ts); on Windows there is none.
      try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* it is gone */ }
    };
    child.on("message", (message: FromConnectionChild) => {
      if (message.type === "ending") return void stopping.add(message.pid);
      if (message.type !== "program") return;
      const { pid, folder } = message;
      if (message.now === "over") return void over.add(pid);
      if (message.now !== "running") return programs.get(pid)?.isGone(message.now === "gone", message.tree);
      const noted = recordStartedElsewhere(pid, folder);
      let settle!: () => void;
      const gone = new Promise<void>((resolve) => { settle = resolve; });
      own.add(pid);
      programs.set(pid, {
        folder, gone,
        isGone(treeKnown, tree) {
          own.delete(pid);
          stopping.delete(pid);
          over.delete(pid);
          programs.delete(pid);
          noted(treeKnown, tree);
          settle();
        },
        end: () => { child.send({ type: "end", pid } satisfies ToConnectionChild, () => {}); },
        ending: () => stopping.has(pid),
        giveUp: () => { if (over.has(pid)) return; if (stopping.has(pid)) kill(pid); else child.kill("SIGKILL"); },
      });
    });
    // It ends its programs itself when it can; one that was killed could not.
    // On Windows the system ends each with its helper, but not what it had
    // started.
    child.on("exit", () => {
      for (const pid of own) {
        const grouped = process.platform !== "win32";
        if (grouped) kill(pid);
        programs.get(pid)?.isGone(grouped);
      }
    });
  }

  private crashed(): void {
    const now = this.options.now();
    // It worked again, whether its helper ran on or stopped for being idle,
    // when there was no crash for as long as crashes are counted. The wait
    // does not count: nothing could crash during it.
    if (now - this.startAt >= CRASH_WINDOW_MS) this.failures = 0;
    this.gone();
    this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
    if (this.failures || this.crashes.length >= MAX_CRASHES) this.failures += 1;
    const wait = this.failures
      ? Math.min(FAILED_MS[0] * 2 ** (this.failures - 1), FAILED_MS[1])
      : this.options.backoffMs[Math.min(this.crashes.length, this.options.backoffMs.length) - 1] ?? 0;
    this.startAt = now + wait;
    for (const waiting of this.calls.values()) {
      if (waiting.sent) waiting.reject(interrupted());
      else if (this.failures) waiting.reject(failed(wait));
    }
    if (this.calls.size) this.start();
  }

  private hear(message: FromConnectionChild): void {
    this.silent = 0;
    if (message.type === "ready") {
      this.ready = true;
      this.tell({ type: "settings", spec: this.spec });
      for (const waiting of this.calls.values()) this.pass(waiting);
    } else if (message.type === "pong") this.pings.shift()?.();
    else if (message.type === "leaving") this.leaving(message.id);
    else if (message.type === "result") this.calls.get(message.id)?.resolve(message.result);
    else if (message.type === "failed") this.calls.get(message.id)?.reject(failure(message.kind, message.message, message.code, message.refusal));
    else if (message.type === "notification") this.options.onNotification(message.session, message.line);
  }

  private look(): void {
    // Two questions unanswered, a look apart. One could be this process's own
    // delay: its timers run before it reads what a helper has written.
    if (this.silent >= 2) {
      this.child?.kill("SIGKILL");
      return;
    }
    for (const session of this.used.keys()) if (this.options.working(session)) this.touch(session);
    const idle = this.options.now() - this.options.idleMs;
    if (!this.calls.size && this.lastUse <= idle) {
      void this.end();
      return;
    }
    const busy = new Set([...this.calls.values()].map((waiting) => waiting.call.session));
    for (const [session, at] of this.used) if (at <= idle && !busy.has(session)) this.close(session);
    this.silent += 1;
    if (this.ready) this.ping(() => {});
  }
}

export function createConnectionHelpers(options: ConnectionHelpersOptions): ConnectionSupervisor {
  const helpers = new Map<string, Helper>();
  const refreshing = new Map<string, Promise<McpServerSpec | undefined>>();
  const listeners = new Map<string, Set<(line: string) => void>>();
  /** What session() gave out, until it is closed. It outlives a helper that
   * stopped or crashed: the next request opens the app's session again. */
  const sessions = new Map<string, { session: ConnectionSession; connection: string; caller: ConnectionCaller }>();
  /** Folders that are being deleted. */
  const leaving = new Set<string>();
  let stopped = false;
  const settings: Settings = {
    spawn: options.spawn ?? forkConnectionChild,
    idleMs: options.idleMs ?? IDLE_MS,
    lookMs: options.lookMs ?? LOOK_MS,
    backoffMs: options.backoffMs ?? BACKOFF_MS,
    now: options.now ?? Date.now,
    stopMs: options.stopMs ?? STOP_MS,
    lookFirstMs: options.lookFirstMs ?? (process.platform === "win32" ? LIST_LOOK_MS : 0),
    working: (session) => {
      const open = sessions.get(session);
      return open !== undefined && (options.working?.(open.caller) ?? false);
    },
    onNotification: (session, line) => { for (const listener of listeners.get(session) ?? []) listener(line); },
    ending: new Set(),
    programs: new Map(),
  };

  function drop(connection: string): Promise<void> {
    const helper = helpers.get(connection);
    helpers.delete(connection);
    return helper?.retire() ?? Promise.resolve();
  }

  async function read(connection: string, refused?: RemoteMcpSpec): Promise<McpServerSpec | undefined> {
    try {
      const given = await options.settings(connection, refused);
      return given && "command" in given ? programSpec(given) : remoteMcpSpec(given);
    } catch (error) {
      // Its own words may hold what it failed on.
      throw error instanceof ConnectionCallError ? error : failure("unavailable", "This app's settings could not be read, so nothing was sent to it.");
    }
  }

  /** The connection's helper, holding its settings as they are now. */
  async function helperFor(connection: string): Promise<Helper> {
    const spec = await read(connection);
    if (stopped) throw notStarted();
    let helper = helpers.get(connection);
    if (helper && (!spec || !sameAddress(helper.spec, spec))) {
      void drop(connection);
      helper = undefined;
    }
    if (!spec) throw notSetUp();
    if (!helper) {
      helper = new Helper(spec, settings);
      helpers.set(connection, helper);
    }
    helper.use(spec);
    return helper;
  }

  /** Gives the helper a fresh sign-in after the app refused `refused`.
   * Whether it got one. Several calls refused together ask once. */
  async function refresh(connection: string, helper: Helper, refused: RemoteMcpSpec): Promise<boolean> {
    if (sameHeaders(helper.spec, refused)) {
      const asked = refreshing.get(connection) ?? read(connection, refused).finally(() => refreshing.delete(connection));
      refreshing.set(connection, asked);
      const fresh = await asked;
      if (!fresh || !sameAddress(fresh, refused)) return false;
      helper.use(fresh);
    }
    return helpers.get(connection) === helper && !sameHeaders(helper.spec, refused);
  }

  async function call(connection: string, caller: ConnectionCaller, body: Omit<ConnectionCall, "id">, watch: Watch, budget = 0): Promise<string> {
    const helper = await unlessCancelled(helperFor(connection), watch.signal);
    const { spec } = helper;
    if (!("url" in spec)) {
      let place: ReturnType<NonNullable<ConnectionHelpersOptions["place"]>> | undefined;
      try { place = options.place?.(caller); } catch { throw noPlace(); }
      const folder = place?.folder;
      if (folder && [...leaving].some((one) => folderHolds(one, folder))) throw folderGoes();
      body = { ...body, ...(folder ? { folder } : {}), ...(place?.env ? { env: place.env } : {}), ...(place?.screen ? { screen: true } : {}), ...(place && budget ? { trim: { budget, spillDir: place.spillDir } } : {}) };
      return helper.run(body, watch);
    }
    try {
      return await helper.run(body, watch);
    } catch (error) {
      // Safe to send again, once: this is the app's HTTP answer to the request
      // itself, and 401 means the request "has not been applied because it
      // lacks valid authentication credentials" (RFC 9110, 15.5.2). No other
      // answer promises that, so nothing else is repeated here.
      if (!(error instanceof ConnectionCallError) || error.kind !== "credentials") throw error;
      try {
        if (!await unlessCancelled(refresh(connection, helper, spec), watch.signal)) throw error;
        return await helper.run(body, watch);
      } catch (again) {
        // "cancelled" says that it never went out.
        throw watch.left && again instanceof ConnectionCallError && again.kind === "cancelled" ? cancelledAfterSending() : again;
      }
    }
  }

  return {
    async session(connection, caller) {
      const key = JSON.stringify([connection, caller.botId, caller.threadId]);
      const open = sessions.get(key);
      if (open) return open.session;
      const body = (type: ConnectionCall["type"], method: string, params: string | undefined) =>
        ({ type, session: key, method, ...(params === undefined ? {} : { params }) });
      const session: ConnectionSession = {
        request: (method, params, signal, allowed, budget) => call(connection, caller, body("request", method, params), { signal, allowed }, budget),
        async notify(method, params, allowed) {
          // The handshake is the helper's own, and so are the ids of its
          // requests: a call is cancelled by its signal.
          if (method === "notifications/initialized" || method === "notifications/cancelled") return;
          await call(connection, caller, body("notify", method, params), { allowed });
        },
        onNotification(listener) {
          const heard = listeners.get(key) ?? new Set();
          listeners.set(key, heard.add(listener));
          return () => {
            heard.delete(listener);
            if (!heard.size && listeners.get(key) === heard) listeners.delete(key);
          };
        },
        async close() {
          // Not one that was opened after this one was closed.
          if (sessions.get(key)?.session !== session) return;
          sessions.delete(key);
          helpers.get(connection)?.close(key);
        },
      };
      sessions.set(key, { session, connection, caller });
      return session;
    },
    state: (connection) => helpers.get(connection)?.state ?? "stopped",
    reset: drop,
    closeWhere(holds) {
      for (const { session, connection, caller } of sessions.values()) if (holds(connection, caller)) void session.close();
    },
    async endProgramsIn(folder) {
      const within = async (all: Promise<unknown>, ms = settings.stopMs) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
        clearTimeout(timer);
      };
      leaving.add(folder);
      try {
        await within(Promise.all([...helpers.values()].map((helper) => helper.leaveFolder(folder))));
        const there = [...settings.programs.values()].filter((program) => folderHolds(folder, program.folder));
        const waiting = new Set(there);
        const all = Promise.all(there.map((program) => program.gone.then(() => waiting.delete(program))));
        for (const program of there) program.end();
        await within(all);
        if ([...waiting].some((program) => program.ending())) await within(all, settings.lookFirstMs);
        for (const program of waiting) program.giveUp();
        if (waiting.size) await within(all);
        return { ended: there.length - waiting.size, left: waiting.size };
      } finally { leaving.delete(folder); }
    },
    isProgram: (pid) => settings.programs.has(pid),
    async stop() {
      stopped = true;
      for (const connection of helpers.keys()) void drop(connection);
      await Promise.all(settings.ending);
    },
  };
}
