// Keeps a failure inside one request or connection to that request or
// connection. Node calls a listener and ignores what comes back, so a throw
// is an uncaught exception, a rejection is one nobody holds, and an "error"
// event on a socket nobody listens to is thrown: each ends the process, and
// one client stops the server for everyone.
//
// Every listener is wrapped here instead of in a process-wide handler, which
// would also hide defects that have nothing to do with a request.
// scripts/check-request-listeners.mjs fails CI on one that is not.
//
// Plain JavaScript for the same reason as request-target.mjs: the server, the
// companion and the desktop shell all listen.
import { redactSecretsInText } from "./redact-text.mjs";

/** Segments that may be a credential: a webhook's secret and a viewer session
 * are parts of a path. A log keeps the route and drops what opens it. */
const SECRET_SEGMENT = /^(?=.*[0-9A-Z]).{20,}$/;

/** `read()`, or `otherwise` when it throws. A value thrown at us can be made
 * to throw again as it is looked at: no prototype, a getter, a proxy. */
function safely(read, otherwise) {
  try {
    return read();
  } catch {
    return otherwise;
  }
}

/** What an error says, for any value at all; never throws. */
export function failureMessage(error) {
  return safely(() => error instanceof Error ? String(error.message) : String(error), "an error that cannot be shown");
}

/** All that is printed of an error besides its stack and what it holds. The
 * rest is left out, not masked: a client library hangs the request it made on
 * its error, and a password or a cookie in there has no shape to know it by. */
const FIELDS = ["code", "errno", "syscall", "status", "statusCode"];
const MAX_DEPTH = 5;
const MAX_ERRORS = 10;
const MAX_TEXT = 4_000;
const MAX_DESCRIPTION = 12_000;

/** Credentials are masked before a text is cut: a cut through one can take
 * away the part it is known by. */
const shown = (text, max) => redactSecretsInText(text).slice(0, max);
const textOf = (value, key) => safely(() => typeof value[key] === "string" ? redactSecretsInText(value[key]) : "", "");

/** One thrown value: its stack or name and message, FIELDS, and the errors it
 * holds. Of an object that is no error, the names of its fields, never a value. */
function describeValue(value, depth, seen) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return safely(() => shown(String(value), MAX_TEXT), "a value that cannot be shown");
  if (seen.has(value)) return "[seen above]";
  seen.add(value);
  const name = textOf(value, "name"), message = textOf(value, "message"), stack = textOf(value, "stack");
  let said = stack || (name || message ? `${name || "Error"}: ${message}` : `a thrown object with ${safely(() => shown(Object.keys(value).slice(0, 20).join(", "), MAX_TEXT), "") || "no fields"}`);
  // A message set after the error was made is not in its stack.
  if (stack && message && !stack.includes(message)) said = `${name || "Error"}: ${message.slice(0, MAX_TEXT)}\n${stack}`;
  said = said.slice(0, 2 * MAX_TEXT);
  const fields = FIELDS.map((field) => {
    const own = safely(() => value[field], undefined);
    return typeof own === "string" || typeof own === "number" ? `${field}: ${shown(String(own), 200)}` : null;
  }).filter(Boolean);
  if (fields.length) said += `\n  { ${fields.join(", ")} }`;
  if (depth >= MAX_DEPTH) return said;
  const cause = safely(() => value.cause, undefined);
  if (cause !== undefined && cause !== null) said += `\n  [cause]: ${describeValue(cause, depth + 1, seen)}`;
  const errors = safely(() => Array.isArray(value.errors) ? value.errors.slice(0, MAX_ERRORS) : [], []);
  for (const [index, inner] of errors.entries()) said += `\n  [errors ${index}]: ${describeValue(inner, depth + 1, seen)}`;
  return said;
}

/** One failure as a log says it: the request it ended, by method and path
 * without the query, and the error: its stack, which tells where it broke, the
 * fields that say what kind it is, its cause and the errors inside it. What is
 * printed still has credentials masked, since a message may quote one. Never
 * throws: it is the last thing between a failure and the process. */
export function describeFailure(error, req) {
  const what = safely(() => describeValue(error, 0, new Set()).slice(0, MAX_DESCRIPTION), "an error that cannot be shown");
  return safely(() => {
    if (!req) return what;
    const path = String(req.url ?? "").split(/[?#]/)[0].split("/")
      .map((segment) => (SECRET_SEGMENT.test(segment) ? "[hidden]" : segment)).join("/");
    return `${req.method} ${path}: ${what}`;
  }, what);
}

/** The HTTP status an error carries, when it is one a failure may have. Any
 * other number would make writeHead throw and lose the error itself. */
export function failureStatus(error) {
  const status = safely(() => error?.status, undefined);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

/** Hand a failure on, to a log always after the client was answered. When
 * that throws, the error it was given is not lost with it. */
function tell(log, error, req) {
  try {
    log(error, req);
  } catch (failed) {
    // Nothing is left to tell when this fails too.
    safely(() => console.error(`${describeFailure(error, req)}\nand handling it failed: ${describeFailure(failed)}`));
  }
}

/** `work` as a callback that neither throws nor rejects: an event listener, a
 * timer, an answer that arrives later. `onFailure` ends what it was part of. */
export function holdCallback(work, onFailure) {
  // Ending it can fail as well, and nobody is left above this one.
  const failed = (error) => tell(onFailure, error);
  return (...args) => {
    try {
      const result = work(...args);
      return typeof result?.then === "function" ? result.then(undefined, failed) : result;
    } catch (error) {
      failed(error);
      return undefined;
    }
  };
}

/** End one response. The client learns only that it failed. */
function failRequest(res) {
  if (!res.headersSent) {
    try {
      res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "internal error" }));
    } catch {
      res.destroy();
    }
  } else if (!res.writableEnded) {
    // The status line is spent. A dropped connection is the only way left to
    // say that the answer is not complete.
    res.destroy();
  }
}

/** `handle` as a request listener that neither throws nor rejects. */
export function holdRequests(handle, log) {
  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (error) {
      failRequest(res);
      tell(log, error, req);
    }
  };
}

/** The callback that receives another server's answer while `res` waits. It
 * runs after the request listener returned, so that one cannot hold it. */
export function holdAnswer(res, onAnswer, log) {
  return (answer) => holdCallback(onAnswer, (error) => {
    answer.destroy();
    failRequest(res);
    tell(log, error, res.req);
  })(answer);
}

/** `handle` as an upgrade listener that neither throws nor rejects. Node takes
 * its own "error" listener off a socket it hands over, so a client that
 * resets the connection is answered for here, before anything is written. */
export function holdUpgrades(handle, log) {
  return async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    try {
      await handle(req, socket, head);
    } catch (error) {
      // What was already written is unknown, so no status line is safe.
      socket.destroy();
      tell(log, error, req);
    }
  };
}

/** The callback that receives the other side of an upgrade `socket` asked
 * for. Like holdAnswer, it runs after the upgrade listener returned. */
export function holdUpgradeAnswer(socket, onAnswer, log) {
  return (answer, remote, head) => holdCallback(onAnswer, (error) => {
    remote.destroy();
    socket.destroy();
    tell(log, error);
  })(answer, remote, head);
}

/** Refuse an upgrade in HTTP, before anything else was written. */
export function refuseUpgrade(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/** Join an upgraded client socket and its upstream. An error on either ends
 * both; the upstream one also lost Node's own listener when it was upgraded. */
export function joinSockets(socket, remote) {
  socket.on("error", () => remote.destroy());
  remote.on("error", () => socket.destroy());
  socket.pipe(remote).pipe(socket);
}

/** A raw connection listener. `open` gets each connection and returns what
 * reads its data; a failure in either ends that connection only. */
export function holdConnections(open, log) {
  return (connection) => {
    connection.on("error", () => connection.destroy());
    const fail = (error) => {
      connection.destroy();
      tell(log, error);
    };
    const read = holdCallback(open, fail)(connection);
    if (read) connection.on("data", holdCallback(read, fail));
  };
}

/** A datagram listener. One packet is one request: a failure drops that packet
 * and the socket goes on listening. Whoever can reach the port can send one,
 * before any pairing. */
export function holdDatagrams(handle, log) {
  return holdCallback(handle, (error) => tell(log, error));
}
