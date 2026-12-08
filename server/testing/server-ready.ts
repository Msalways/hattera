// Waiting for a spawned Hattera server to be ready.
//
// Suites used to give the server a fixed 20 s from spawn to its first
// healthy answer. That clock measured the machine, not the server: a bare
// server spends most of its start loading and type-stripping its modules,
// which took 4 s on an idle laptop and 17 to 25 s on the same laptop under
// load, so every suite on a busy machine failed in setup with "server never
// came up" while the server was still starting normally. The deadline did
// not tell a slow start from a stuck one; both looked the same at 20 s.
//
// The server tells us both things we need: it answers /api/health once it
// listens, and its process exits when the start fails. So this waits on
// those two signals only. A start that fails is reported the moment the
// process exits, with its output; a start that is merely slow is allowed to
// finish. What still bounds a server that is alive and never answers is the
// budget of whatever awaits this (the hook's or test's own timeout, or the
// caller's AbortSignal): that is the place a suite says how long its whole
// setup may take, so there is one clock rather than a shorter one nested
// inside it that fires first with a misleading message.
import type { ChildProcess } from "node:child_process";

export interface WaitForServerOptions {
  /** The server's output so far, quoted when it exits before answering. */
  output?: () => string;
  /** The caller gave up (Ctrl-C, a test that ended): stop waiting. */
  signal?: AbortSignal;
  /** Whether this answer is the ready server. Default: a 2xx answer. */
  accept?: (response: Response) => boolean | Promise<boolean>;
  /** Names the server in messages ("verification server", say). */
  name?: string;
}

/**
 * Resolve once `child` answers `GET <baseUrl>/api/health`; reject as soon
 * as it exits (or fails to spawn) first, or `signal` aborts.
 */
export async function waitForServerReady(child: ChildProcess, baseUrl: string, options: WaitForServerOptions = {}): Promise<void> {
  const name = options.name ?? "server";
  const accept = options.accept ?? ((response: Response) => response.ok);
  const tail = () => (options.output?.() ?? "").slice(-4_000);
  const stop = new AbortController();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    stop.abort();
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
    fail(new Error(`${name} exited (${signal ?? `code ${code}`}) before it answered /api/health:\n${tail()}`));
  const onError = (error: Error) => fail(new Error(`${name} failed to start: ${error.message}\n${tail()}`));
  const onAbort = () => fail(new Error(`stopped waiting for the ${name} to answer /api/health`));
  if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
  child.once("exit", onExit);
  child.once("error", onError);
  if (options.signal?.aborted) onAbort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (!failure) {
      try {
        // No per-request timeout: before the server listens the connection is
        // refused at once, and after it listens a slow answer is still an
        // answer. An exit resets the connection, and `stop` aborts it.
        const response = await fetch(`${baseUrl}/api/health`, { signal: stop.signal });
        if (await accept(response)) return;
        await response.body?.cancel().catch(() => {});
      } catch {
        // Not listening yet, or the wait was stopped (checked above).
      }
      if (failure) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        stop.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    throw failure;
  } finally {
    child.off("exit", onExit);
    child.off("error", onError);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
