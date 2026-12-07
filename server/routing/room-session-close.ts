// A room run's engine session is closed when the run ends (1b-08).
//
// With the per-session lock every room run works in a session of its own,
// keyed by the run id, and starts fresh: nothing ever resumes it. Left
// alone, its process idles until the driver's timeout (about ten minutes),
// and task threads multiply room runs. So the runtime closes the run's
// session once the run has ended, and a timed-out run's only once the engine
// confirmed the stop.
//
// Only a run's own key comes here; one exists only with the routing spine
// on. A thread's session (a 1:1 chat, a delegated worker's thread) is never
// closed this way.
import type { ProviderAdapter } from "../contracts.ts";

/** Close a room run's own session. A key that is the thread's own session is
 * left alone, and a driver without closeSession keeps its idle timeout. A
 * failed close is reported through `warn`, never thrown: the run has already
 * ended. */
export function closeRoomRunSession(
  adapter: Pick<ProviderAdapter, "closeSession">,
  threadId: string,
  sessionKey: string,
  warn: (message: string) => void = console.warn,
): void {
  if (sessionKey === threadId || !adapter.closeSession) return;
  adapter.closeSession(sessionKey).catch((error: unknown) => {
    warn(`could not close the engine session of room run ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** How a timed-out run's stop is seen (the StopWatch of room-turns.ts). */
export interface StopSignal {
  stillRunning(): boolean;
  onStopped(stopped: () => void): () => void;
}

/** A timed-out run ended still stopping: close its session once the engine
 * confirms the stop, now if its turn is already gone. Never before. */
export function closeWhenStopped(signal: StopSignal, close: () => void): void {
  if (!signal.stillRunning()) {
    close();
    return;
  }
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  unsubscribe = signal.onStopped(() => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    close();
  });
  // A stop reported while subscribing has already closed it.
  if (closed) unsubscribe();
}
