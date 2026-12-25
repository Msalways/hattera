// The one way a listener reads what a request asks for. The HTTP parser lets
// through targets that are no URL ("//[", a port out of range), and
// `new URL` throws on them. In a request handler that throw reaches nobody
// and ends the process, so any client that can connect could stop the server.
//
// Plain JavaScript because the desktop shell (electron/), which cannot import
// TypeScript, reads its requests with it too, as the server and the companion.
// scripts/check-request-listeners.mjs fails CI on a listener that parses its
// own.

/** The target as a URL, always on the origin of `base`; null when it is not
 * one, a missing or empty target included.
 *
 * A client may name a host in the target ("http://host/path", which HTTP tells
 * servers to accept, or "//host/path"). That name is only what the client
 * wrote, so the path and query are kept and moved onto `base`: such requests
 * go where they always went, and no caller can take the client's word for an
 * origin. Another scheme names nothing a listener here serves, and is null. */
export function readRequestTarget(target, base = "http://localhost") {
  if (!target) return null;
  try {
    const url = new URL(target, base);
    const own = new URL("/", base);
    if (url.origin === own.origin && !url.username && !url.password) return url;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Set part by part: a path that itself starts with "//" would be read as
    // a host again if the two were joined into one address.
    own.username = "";
    own.password = "";
    own.pathname = url.pathname;
    own.search = url.search;
    own.hash = url.hash;
    return own;
  } catch {
    return null;
  }
}

/** The same for every refused target, so the answer says nothing about which
 * part was wrong or what the listener serves. */
export const INVALID_REQUEST_TARGET = Object.freeze({ error: "invalid request URL" });
