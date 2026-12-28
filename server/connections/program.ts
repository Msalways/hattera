// One program that is an app: an MCP server started on this computer and
// spoken to over its input and output, one JSON-RPC message per line. Used by
// a connection's helper (child.ts) in the place of RemoteMcpClient, with the
// same surface and the same rules: Hattera's own handshake, answers as the
// text they came in, and no question of the app's passed on.
//
// A program is started once per conversation, in that conversation's folder.
// It is not started again here: when it ends, `streamEnded` says so, and the
// helper makes another for the next call.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

import { childEnv, CONFIGURED_SERVER, DESKTOP_SESSION } from "../child-env.ts";
import type { StdioMcpSpec } from "../contracts.ts";
import { idValue } from "../mcp-frame.ts";
import { type AnswerRoom, answerTo, type BeforeSending, frameText, handshake, MAX_REMOTE_MCP_BYTES, McpHttpError, McpRpcError, type RemoteMcpClient, unwrap } from "../mcp-http.ts";
import { type TextMessage, textMessages } from "../mcp-message-text.ts";
import { proxyCleaner } from "../mcp-remote-errors.ts";
import { ProcessTree, type ProcessTreeSystem, type SeenTree } from "../process-tree.ts";
import { killCliTree, spawnCli } from "../procs.ts";

/** "over": it has ended, and it is not known yet whether all it started has. */
export type ProgramState = "running" | "over" | "gone" | "not known";

/** What a connection's helper asks of an app, however it is reached. */
export type AppClient = Pick<RemoteMcpClient, "streamEnded" | "initialize" | "request" | "notify" | "listen" | "lostSession" | "close">;

/** How long a program that was told to stop has to end by itself, and then to
 * obey SIGTERM. With the second killCliTree waits after SIGKILL that is less
 * than a helper has to stop (STOP_MS in supervisor.ts). On Windows the looks
 * at the list of processes come on top, the first of them before the program
 * is told, and a helper has that much longer there (lookMs). */
const LEAVE_MS = 1_000;
const TERM_MS = 2_000;
/** What a program has written before it ended is read for this long. */
const REST_MS = 200;

/** The program did not come up, so nothing was sent to it. Its message is ours:
 * the system's own names the command and the folder. */
export class ProgramNotStarted extends Error {}

const TEST_IT = "Open Plugins → MCP servers and use Test there to check its command.";
const FOLDER_GONE = "The folder this conversation works in is not there any more, so this app's program could not be started in it. Nothing was sent to it.";
const NOT_STARTED = `This app's program could not be started, so nothing was sent to it. ${TEST_IT}`;
const ENDED_EARLY = `This app's program stopped before it was ready, so nothing was sent to it. ${TEST_IT}`;

/** Ends this process alone. Whether it has ended. */
async function ownEnd(child: ChildProcess): Promise<boolean> {
  const over = () => child.exitCode !== null || child.signalCode !== null;
  if (over()) return true;
  await new Promise<void>((done) => {
    const timer = setTimeout(done, TERM_MS);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.kill("SIGKILL");
  });
  return over();
}

const ended = (neverSent: boolean) => new McpHttpError("network", "its program stopped", undefined, undefined, neverSent);

export interface ProgramOptions {
  /** The conversation's folder. */
  cwd: string;
  /** Whether it may reach the person's desktop. */
  screen?: boolean;
  /** What it gets in this folder besides: its own entry still comes first. */
  env?: Record<string, string> | undefined;
  room?: AnswerRoom;
  maxBytes?: number;
  onNotification?: (message: TextMessage) => void;
  /** The program asked for something, and was refused or answered. */
  onAsked?: (method: string) => void;
  /** Told of the process, and once it is gone: with what it started, or
   * without anybody knowing that, and then with what is known. */
  onProcess?: (pid: number, now: ProgramState, tree?: SeenTree) => void;
  /** Where no process group holds together what it starts: on Windows. */
  processes?: ProcessTreeSystem;
}

interface Pending {
  resolve(result: string): void;
  reject(error: Error): void;
}

export class ProgramClient implements AppClient {
  private readonly options: ProgramOptions;
  private readonly child: ReturnType<typeof spawnCli> | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly share: ReturnType<AnswerRoom["share"]> | undefined;
  /** Applied to each line before it is read, so nothing it says goes past it. */
  private readonly clean: (line: string) => string;
  private nextId = 1;
  private ready = false;
  /** No more can be sent: it ended, or was told to. */
  private over = false;
  private startFailure: ProgramNotStarted | undefined;
  private stopping: Promise<void> | undefined;
  /** What it started, where no process group holds that together. */
  private readonly tree: ProcessTree | undefined;

  constructor(spec: StdioMcpSpec, options: ProgramOptions) {
    this.options = options;
    this.share = options.room?.share();
    // Its entry names everything else it needs (child-env.ts). The helper was
    // started with the PATH a configured program is found on (fork.ts).
    const env = childEnv({ pass: options.screen ? [...CONFIGURED_SERVER, ...DESKTOP_SESSION] : CONFIGURED_SERVER, set: { ...options.env, ...spec.env } });
    this.clean = proxyCleaner(env);
    try {
      this.child = spawnCli(spec.command, spec.args, { cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"], env });
    } catch {
      this.failedToStart();
      return;
    }
    const { child } = this;
    const { pid } = child;
    if (pid) options.onProcess?.(pid, "running");
    if (pid && (options.processes || process.platform === "win32")) {
      this.tree = new ProcessTree(pid, () => child.exitCode === null && child.signalCode === null, options.processes);
      child.once("exit", () => options.onProcess?.(pid, "over"));
    }
    child.once("error", () => { if (pid === undefined) this.failedToStart(); });
    // Read, so that it can go on, and kept nowhere: it often holds secrets.
    child.stderr.resume();
    child.stdout.on("error", () => {});
    this.read(child.stdout);
    const finish = () => {
      this.over = true;
      // What it started may hold its output open, and has no use without it.
      void this.stop().then(() => setTimeout(() => this.fail(ended(false)), REST_MS));
    };
    child.once("exit", finish);
    // One that no longer reads can be asked nothing, though it may run on.
    child.stdin.once("close", () => { if (!this.over) finish(); });
    child.once("close", () => this.fail(ended(false)));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get streamEnded(): boolean {
    return this.over;
  }

  /** The MCP handshake: initialize, then the initialized notification. */
  async initialize(clientName: string, signal: AbortSignal): Promise<unknown> {
    try {
      const result = await this.request("initialize", handshake(clientName), signal);
      this.write(frameText({ method: "notifications/initialized" }, undefined));
      this.ready = true;
      this.tree?.lookLater();
      return result;
    } catch (error) {
      if (this.startFailure) throw this.startFailure;
      if (error instanceof McpRpcError) throw error;
      throw new ProgramNotStarted(this.over ? ENDED_EARLY : `This app's program did not answer when it was started, so nothing was sent to it. ${TEST_IT}`);
    }
  }

  /** `params` are a value to write, or a JsonText that is one already. */
  async request(method: string, params: unknown, signal: AbortSignal, before?: BeforeSending): Promise<string> {
    await this.leave(signal, before);
    const id = this.nextId++;
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        this.write(frameText({ method: "notifications/cancelled" }, { requestId: id, reason: "Request cancelled" }));
        entry.reject(new McpHttpError("network", "aborted"));
      };
      const settled = () => {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
      };
      const entry: Pending = {
        resolve: (value) => { settled(); resolve(value); },
        reject: (error) => { settled(); reject(error); },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, entry);
      this.write(frameText({ id, method }, params));
    });
  }

  async notify(method: string, params: unknown, signal: AbortSignal, before?: BeforeSending): Promise<void> {
    await this.leave(signal, before);
    this.write(frameText({ method }, params));
  }

  /** Its session is the program itself. */
  async lostSession(): Promise<boolean> {
    return false;
  }

  /** A program's own messages come with its answers. */
  listen(): void {}

  async close(): Promise<void> {
    this.over = true;
    this.fail(ended(false));
    await this.stop();
  }

  /** Nothing is waited for between this and the writing, so what throws here
   * was never sent. */
  private async leave(signal: AbortSignal, before?: BeforeSending): Promise<void> {
    if (!this.over) await before?.();
    if (signal.aborted) throw new McpHttpError("network", "aborted");
    if (this.over) throw ended(true);
  }

  private write(line: string): void {
    // Closed otherwise: every call ends with that (see the constructor).
    if (this.child?.stdin.writable) this.child.stdin.write(`${line}\n`);
  }

  private failedToStart(): void {
    this.startFailure = new ProgramNotStarted(existsSync(this.options.cwd) ? NOT_STARTED : FOLDER_GONE);
    this.over = true;
    this.fail(this.startFailure);
  }

  private fail(error: Error): void {
    this.share?.set(0);
    for (const entry of this.pending.values()) entry.reject(error);
  }

  /** Closes its input, on which a program ends by itself and can still put
   * things in order, and then ends it with all it started. */
  private stop(): Promise<void> {
    const { child } = this;
    if (!child?.pid) return Promise.resolve();
    this.stopping ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        await this.tree?.look();
        child.stdin.end();
        await new Promise<void>((done) => {
          const timer = setTimeout(done, this.ready ? LEAVE_MS : 0);
          child.once("exit", () => { clearTimeout(timer); done(); });
        });
      }
      if (!this.tree) {
        if (await killCliTree(child, TERM_MS)) this.options.onProcess?.(child.pid!, "gone");
        return;
      }
      const treeGone = await this.tree.end(TERM_MS);
      // Itself is ended also when it is in no list.
      if (!await ownEnd(child)) return;
      if (treeGone) this.options.onProcess?.(child.pid!, "gone");
      else this.options.onProcess?.(child.pid!, "not known", this.tree.known());
    })();
    return this.stopping;
  }

  private read(output: NodeJS.ReadableStream): void {
    const maxBytes = this.options.maxBytes ?? MAX_REMOTE_MCP_BYTES;
    const decoder = new StringDecoder("utf8");
    /** The line being read, in the pieces it came in; undefined while the
     * rest of one that is given up goes by. */
    let line: string[] | undefined = [];
    let bytes = 0;
    output.on("data", (chunk: Buffer) => {
      let from = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
        // `end`: a letter that is cut off here has no second half on the next line.
        const rest = decoder.end(chunk.subarray(from, end));
        const whole = line && [...line, rest].join("");
        from = end + 1;
        line = [];
        bytes = 0;
        if (whole !== undefined) this.hear(whole);
      }
      line?.push(decoder.write(chunk.subarray(from)));
      bytes += chunk.length - from;
      if (bytes > maxBytes) {
        // It may never end this line.
        output.removeAllListeners("data");
        output.resume();
        this.over = true;
        this.fail(new McpHttpError("protocol", "a message too large"));
        void this.stop();
        return;
      }
      if (line) try { this.share?.set(bytes); } catch (error) {
        // Others hold the room now. Whose answer this is stands in the part
        // that is not read, so every call ends; the program keeps its state.
        line = undefined;
        this.fail(error as Error);
      }
    });
  }

  private hear(line: string): void {
    // Some programs print a word or two of their own first.
    for (const message of textMessages(this.clean(line))) {
      const id = idValue(message.id);
      if (typeof message.method === "string") {
        if (message.id === undefined) this.options.onNotification?.(message);
        else if (typeof id === "string" || typeof id === "number") {
          this.options.onAsked?.(message.method);
          this.write(answerTo(message.id, message.method));
        }
        continue;
      }
      const entry = typeof id === "number" ? this.pending.get(id) : undefined;
      if (!entry) continue;
      try {
        const result = unwrap(message);
        if (result === undefined) entry.reject(new McpHttpError("protocol", "an answer without a result"));
        else entry.resolve(String(result));
      } catch (error) { entry.reject(error as Error); }
    }
  }
}
