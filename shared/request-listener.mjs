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

/** End one response after `error`. The client learns only that it failed. */
function failRequest(res, error, log) {
  log(error);
  if (!res.headersSent) {
    res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "internal error" }));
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
      failRequest(res, error, log);
    }
  };
}

/** The callback that receives another server's answer while `res` waits. It
 * runs after the request listener returned, so that one cannot hold it. */
export function holdAnswer(res, onAnswer, log) {
  return (answer) => {
    try {
      onAnswer(answer);
    } catch (error) {
      answer.destroy();
      failRequest(res, error, log);
    }
  };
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
      log(error);
      // What was already written is unknown, so no status line is safe.
      socket.destroy();
    }
  };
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
    const held = (work) => {
      try {
        return work();
      } catch (error) {
        log(error);
        connection.destroy();
        return undefined;
      }
    };
    const read = held(() => open(connection));
    if (read) connection.on("data", (chunk) => held(() => read(chunk)));
  };
}
