// The one way a listener reads what a request asks for. The HTTP parser lets
// through targets that are no URL ("//[", a port out of range), and
// `new URL` throws on them. In a request handler that throw reaches nobody
// and ends the process, so any client that can connect could stop the server.
//
// Plain JavaScript because the desktop shell (electron/), which cannot import
// TypeScript, reads its requests with it too, as the server and the companion.

/** A missing or empty target is refused like any other that names nothing.
 * `base` only completes a target that has no origin of its own. */
export function readRequestTarget(target, base = "http://localhost") {
  if (!target) return null;
  try {
    return new URL(target, base);
  } catch {
    return null;
  }
}

/** The same for every refused target, so the answer says nothing about which
 * part was wrong or what the listener serves. */
export const INVALID_REQUEST_TARGET = Object.freeze({ error: "invalid request URL" });
