// Holds the promise of an async request handler. `createServer` ignores what
// its listener returns, so a handler that rejects is a rejection nobody holds
// and Node ends the process: one request would stop the server for everyone.
// Each listener holds its own instead of a process-wide handler, which would
// also hide defects that have nothing to do with a request.
import type { IncomingMessage, ServerResponse } from "node:http";

/** `handle` as a listener that never rejects. What escapes it goes to `log`;
 * the client is told only that the request failed. */
export function holdRequests(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
  log: (error: unknown) => void,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (error) {
      log(error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "internal error" }));
      } else if (!res.writableEnded) {
        // The status line is spent. A dropped connection is the only way left
        // to say that the answer is not complete.
        res.destroy();
      }
    }
  };
}
