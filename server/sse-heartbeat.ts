// The heartbeat of one open event stream. In a file of its own because
// importing runtime.ts starts the server, so nothing there can be tested.
import { describeFailure, holdCallback } from "../shared/request-listener.mjs";

export interface HeartbeatStream {
  write(chunk: string): boolean;
  end(): void;
}

/** Ping `res` every `intervalMs`, and end it once `isLive` says its session is
 * over. Returns what stops it.
 *
 * `isLive` prunes expired sessions and saves them, which throws on a full disk
 * or failed session storage. That runs in a timer, long after the request was
 * held, so it is held here: a session nobody can check gets no more of the
 * stream. The client connects again and is told by the sign-in check. */
export function startHeartbeat(res: HeartbeatStream, isLive: () => boolean, intervalMs: number): () => void {
  const stop = () => clearInterval(timer);
  const timer = setInterval(holdCallback(() => {
    if (!isLive()) {
      stop();
      res.end();
      return;
    }
    // A comment keeps intermediaries from idling the connection, while a data
    // frame is visible to EventSource clients and resets their own liveness
    // watchdog. Heartbeats carry no id and never advance replay.
    try {
      res.write(`: keepalive\n\ndata: ${JSON.stringify({ kind: "ping" })}\n\n`);
    } catch { /* the socket went away; its close event stops this */ }
  }, (error) => {
    stop();
    res.end();
    console.error(`[http] an event stream ended, its session could not be checked: ${describeFailure(error)}`);
  }), intervalMs);
  return stop;
}
