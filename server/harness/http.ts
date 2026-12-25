// HTTP plumbing shared by server/index.ts and the route modules under
// server/routes/. Pure helpers only: nothing here reads harness state, so a
// route module can import them directly.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describeFailure, failureMessage, failureStatus } from "../../shared/request-listener.mjs";

const jsonHooks = new WeakMap<ServerResponse, (body: unknown) => unknown>();
const parsedBodies = new WeakMap<IncomingMessage, unknown>();

/** Pass every JSON body sent on this response through `hook` first (it may
 * return a narrowed copy). Set once a request is authenticated: index.ts
 * narrows what a member is sent and notes what an admin change answered.
 * Hooks added later run after earlier ones. */
export function onJsonBody(res: ServerResponse, hook: (body: unknown) => unknown): void {
  const previous = jsonHooks.get(res);
  jsonHooks.set(res, previous ? (body) => hook(previous(body)) : hook);
}

/** The JSON body readBody parsed for this request, if it read one. */
export function parsedBodyOf(req: IncomingMessage): unknown {
  return parsedBodies.get(req);
}

export function json(res: ServerResponse, status: number, body: unknown) {
  const hook = jsonHooks.get(res);
  const data = JSON.stringify(hook ? hook(body) : body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(data);
}

/** The main handler's answer to a route that failed: the error's own status and
 * message, and its code when clients act on it (`clientCode`). Once a response has
 * begun no answer is left, so the error goes on to the listener as it is:
 * answering would throw a second error and lose the one that says what broke.
 *
 * An error with no status of its own is a defect, so it is logged. Its text
 * still goes to the client: many routes throw plain errors written for the
 * person, and which ones cannot be told apart here. */
export function answerFailure(res: ServerResponse, error: unknown, clientCode: (error: unknown) => string | undefined) {
  if (res.headersSent) throw error;
  const status = failureStatus(error);
  if (status === 500) console.error(`[http] answered 500: ${describeFailure(error, res.req)}`);
  const code = clientCode(error);
  return json(res, status, {
    error: failureMessage(error),
    ...(code ? { code } : {}),
  });
}

/** `onText` is given the body as it arrived, for a route that must send a
 * number on exactly as written; parsing rounds an integer above 2^53. */
export function readBody(req: IncomingMessage, limit = 1_000_000, onText?: (text: string) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const fail = (status: number, msg: string) => {
      if (done) return;
      done = true;
      const err = Object.assign(new Error(msg), { status });
      reject(err);
    };
    req.on("data", (c) => {
      if (done) return;
      bytes += typeof c === "string" ? Buffer.byteLength(c) : c.length;
      if (bytes > limit) {
        // Keep draining the socket, but stop retaining attacker-controlled
        // bytes. Destroying the request here prevents the caller from
        // receiving the useful 413 response.
        return fail(413, "body too large");
      }
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    });
    req.on("end", () => {
      if (done) return;
      // Decode once, after the last chunk: a character split across two
      // chunks turns into U+FFFD when each chunk is decoded on its own.
      const data = Buffer.concat(chunks).toString("utf8");
      let body: any;
      try {
        body = data ? JSON.parse(data) : {};
      } catch {
        return fail(400, "invalid JSON body");
      }
      done = true;
      onText?.(data);
      parsedBodies.set(req, body);
      resolve(body);
    });
    req.on("error", (e) => fail(400, e instanceof Error ? e.message : String(e)));
  });
}
