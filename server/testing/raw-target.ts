// Requests whose target is sent exactly as written. `fetch` parses and
// normalises an address before it sends anything, so it cannot carry a target
// that does not parse; `http.request` puts `path` on the wire untouched.
import { request, type IncomingMessage, type RequestOptions, type ServerResponse } from "node:http";

/** Targets the HTTP parser lets through and the URL parser refuses. */
export const UNPARSABLE_TARGETS = ["//[", "//[/../hooks/x", "http://[", "//host:99999/", "http://host:port/"];

export interface RawAnswer { status: number; body: string }

/** Send one request with this exact target. A listener that never answers is
 * an error here, not a test left waiting. */
export function sendTarget(options: RequestOptions, target: string): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const sent = request({ ...options, path: target, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    sent.setTimeout(3_000, () => sent.destroy(new Error("the listener did not answer")));
    sent.on("error", reject);
    sent.end();
  });
}

/** Call a request handler directly, so what it throws or rejects with reaches
 * the test instead of the process running it. */
export async function callHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => unknown,
  target: string,
  headers: Record<string, string> = { host: "127.0.0.1" },
): Promise<RawAnswer> {
  const answer: RawAnswer = { status: 0, body: "" };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) { answer.status = status; res.headersSent = true; return res; },
    end(body = "") { answer.body = body; res.writableEnded = true; return res; },
  };
  // SAFETY: a refused request reads only its target, method and headers, and
  // writes only through the two methods above.
  await handler({ url: target, method: "GET", headers } as IncomingMessage, res as unknown as ServerResponse);
  return answer;
}
