// K-18: the server's side of the embedder (rnd/knowledge-slices.md K-18,
// SP-7). Embedding runs in a child process, never on the server's thread and
// never in a worker thread: a native crash in ONNX Runtime ends only the
// child. The client:
//   - starts the child on demand and stops it after 10 idle minutes;
//   - cuts every input to MAX_INPUT_TOKENS and splits a request into batches
//     of at most TOKEN_CAP tokens (SP-7: a token cap, not an item count);
//   - restarts a crashed child with backoff, and after MAX_CRASHES crashes
//     inside CRASH_WINDOW_MS marks itself `degraded`: embedding stops, the
//     owner sees it, and search carries on with keywords;
//   - reports `unavailable` (not a crash) when the child says the runtime or
//     model is not installed.
// The child is forked with ELECTRON_RUN_AS_NODE=1 (in the desktop app
// process.execPath is Electron; under plain Node the variable does nothing)
// and a minimal environment: never NODE_PATH or NODE_OPTIONS, so nothing
// steers its module lookup to the app's node_modules.
import { fork, type ChildProcess } from "node:child_process";

import { estimateTokens } from "../pack.ts";
import { MAX_INPUT_TOKENS, type EmbedMode, type FromEmbedder, type ToEmbedder } from "./protocol.ts";

export { MAX_INPUT_TOKENS } from "./protocol.ts";

export const TOKEN_CAP = 4_000;
export const IDLE_MS = 10 * 60_000;
export const CRASH_WINDOW_MS = 10 * 60_000;
export const MAX_CRASHES = 3;
/** Wait before the next start, by crashes so far in the window. */
export const BACKOFF_MS = [1_000, 5_000, 30_000] as const;

/** What the client needs of a child process. */
export interface EmbedderChild {
  send(message: ToEmbedder): void;
  on(event: "message", listener: (message: FromEmbedder) => void): void;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

export type EmbedderState =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "ready"; modelId: string }
  | { state: "backoff"; until: number; crashes: number }
  | { state: "unavailable"; reason: string }
  | { state: "degraded"; crashes: number };

export class EmbedderError extends Error {
  readonly code: "crashed" | "degraded" | "unavailable" | "backoff" | "failed" | "stopped";
  constructor(code: EmbedderError["code"], message: string) {
    super(message);
    this.name = "EmbedderError";
    this.code = code;
  }
}

export interface EmbedderClient {
  /** Unit vectors, one per text, in order. */
  embed(texts: readonly string[], mode: EmbedMode): Promise<Float32Array[]>;
  status(): EmbedderState;
  /** The model the running child embeds with, once it is ready. */
  modelId(): string | null;
  /** Stops the child; the next embed starts it again. */
  stop(): void;
  /** Clears `degraded` and `unavailable` (the owner turned the add-on off
   * and on, or the components were just installed). */
  reset(): void;
}

export interface EmbedderClientOptions {
  spawn: () => EmbedderChild;
  idleMs?: number;
  tokenCap?: number;
  maxInputTokens?: number;
  crashWindowMs?: number;
  maxCrashes?: number;
  backoffMs?: readonly number[];
  now?: () => number;
  /** Called whenever the state changes (the status route reads status()). */
  onState?: (state: EmbedderState) => void;
}

/** Inputs cut to the token limit, then grouped into batches under the cap.
 * One input is never split. */
export function batchesOf(texts: readonly string[], tokenCap = TOKEN_CAP, maxInputTokens = MAX_INPUT_TOKENS): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let tokens = 0;
  for (const text of texts) {
    const cut = estimateTokens(text) > maxInputTokens ? text.slice(0, maxInputTokens * 4) : text;
    const cost = Math.max(1, estimateTokens(cut));
    if (current.length && tokens + cost > tokenCap) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
    current.push(cut);
    tokens += cost;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** The child's environment: only what a Node process needs to run, plus
 * the embedder's own settings. */
export function embedderEnv(extra: Record<string, string>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "LANG"];
  const env: Record<string, string> = {};
  for (const name of keep) if (from[name] !== undefined) env[name] = from[name]!;
  return { ...env, ...extra, ELECTRON_RUN_AS_NODE: "1" };
}

/** Forks `entry` as the embedder child. */
export function forkEmbedder(entry: string, extraEnv: Record<string, string> = {}): EmbedderChild {
  const child: ChildProcess = fork(entry, [], {
    execPath: process.execPath,
    // Not the server's own flags; type stripping only for a .ts entry (dev).
    execArgv: entry.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [],
    env: embedderEnv(extraEnv),
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  return child as unknown as EmbedderChild;
}

interface Pending {
  texts: string[];
  mode: EmbedMode;
  resolve: (vectors: Float32Array[]) => void;
  reject: (error: Error) => void;
}

export function createEmbedderClient(options: EmbedderClientOptions): EmbedderClient {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? IDLE_MS;
  const tokenCap = options.tokenCap ?? TOKEN_CAP;
  const maxInputTokens = options.maxInputTokens ?? MAX_INPUT_TOKENS;
  const windowMs = options.crashWindowMs ?? CRASH_WINDOW_MS;
  const maxCrashes = options.maxCrashes ?? MAX_CRASHES;
  const backoff = options.backoffMs ?? BACKOFF_MS;

  let state: EmbedderState = { state: "stopped" };
  let child: EmbedderChild | null = null;
  let crashes: number[] = [];
  let nextId = 1;
  /** Sent to the child, waiting for its answer. */
  const inFlight = new Map<number, Pending>();
  /** Waiting for the child to be ready. */
  let waiting: Array<{ id: number } & Pending> = [];
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Children asked to stop: their exit is not a crash. */
  const stopping = new WeakSet<EmbedderChild>();

  const setState = (next: EmbedderState) => {
    state = next;
    options.onState?.(next);
  };

  const failAll = (error: EmbedderError) => {
    for (const pending of [...inFlight.values(), ...waiting]) pending.reject(error);
    inFlight.clear();
    waiting = [];
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (!child || inFlight.size || waiting.length) return;
    idleTimer = setTimeout(() => { idleTimer = null; if (!inFlight.size && !waiting.length) stop(); }, idleMs);
    idleTimer.unref?.();
  };

  function stop(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    const running = child;
    child = null;
    if (running) {
      stopping.add(running);
      try { running.send({ type: "shutdown" }); } catch { running.kill("SIGTERM"); }
    }
    failAll(new EmbedderError("stopped", "The embedder was stopped."));
    if (state.state === "ready" || state.state === "starting") setState({ state: "stopped" });
  }

  function onExit(exited: EmbedderChild, code: number | null, signal: NodeJS.Signals | null): void {
    if (child === exited) child = null;
    if (stopping.has(exited) || state.state === "unavailable") return;
    // Any other exit is a crash: the child never ends on its own.
    const at = now();
    crashes = [...crashes.filter((time) => at - time < windowMs), at];
    const what = signal ? `signal ${signal}` : `exit code ${code}`;
    if (crashes.length >= maxCrashes) {
      setState({ state: "degraded", crashes: crashes.length });
      failAll(new EmbedderError("degraded", `The embedder crashed ${crashes.length} times in ${Math.round(windowMs / 60_000)} minutes (last: ${what}); vector search is off until it is reset.`));
      return;
    }
    setState({ state: "backoff", until: at + (backoff[Math.min(crashes.length, backoff.length) - 1] ?? 0), crashes: crashes.length });
    failAll(new EmbedderError("crashed", `The embedder crashed (${what}); it restarts on the next request.`));
  }

  function send(id: number, pending: Pending): void {
    inFlight.set(id, pending);
    child!.send({ type: "embed", id, texts: pending.texts, mode: pending.mode });
  }

  function start(): void {
    const spawned = options.spawn();
    child = spawned;
    setState({ state: "starting" });
    spawned.on("exit", (code, signal) => onExit(spawned, code, signal));
    spawned.on("message", (message) => {
      if (child !== spawned) return;
      if (message.type === "ready") {
        setState({ state: "ready", modelId: message.modelId });
        const queued = waiting;
        waiting = [];
        for (const item of queued) send(item.id, item);
      } else if (message.type === "unavailable") {
        stopping.add(spawned);
        child = null;
        setState({ state: "unavailable", reason: message.reason });
        failAll(new EmbedderError("unavailable", message.reason));
      } else if (message.type === "vectors" || message.type === "failed") {
        const pending = inFlight.get(message.id);
        if (!pending) return;
        inFlight.delete(message.id);
        if (message.type === "vectors") pending.resolve(message.vectors);
        else pending.reject(new EmbedderError("failed", message.error));
        armIdle();
      }
    });
  }

  /** One batch through the child, starting it when needed. */
  function request(texts: string[], mode: EmbedMode): Promise<Float32Array[]> {
    if (state.state === "degraded") return Promise.reject(new EmbedderError("degraded", "The embedder crashed too often; vector search is off until it is reset."));
    if (state.state === "unavailable") return Promise.reject(new EmbedderError("unavailable", state.reason));
    if (state.state === "backoff") {
      if (now() < state.until) return Promise.reject(new EmbedderError("backoff", "The embedder is restarting after a crash."));
      setState({ state: "stopped" });
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    return new Promise((resolve, reject) => {
      const pending = { texts, mode, resolve, reject };
      const id = nextId++;
      if (!child) start();
      if (state.state === "ready") send(id, pending);
      else waiting.push({ id, ...pending });
    });
  }

  return {
    async embed(texts, mode) {
      const out: Float32Array[] = [];
      for (const batch of batchesOf(texts, tokenCap, maxInputTokens)) {
        const vectors = await request(batch, mode);
        if (vectors.length !== batch.length) throw new EmbedderError("failed", `The embedder answered ${vectors.length} vectors for ${batch.length} texts.`);
        out.push(...vectors);
      }
      return out;
    },
    status: () => state,
    modelId: () => (state.state === "ready" ? state.modelId : null),
    stop,
    reset() {
      crashes = [];
      if (state.state === "degraded" || state.state === "unavailable" || state.state === "backoff") setState({ state: "stopped" });
    },
  };
}
