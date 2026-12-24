// POST /api/auth/browser-signin: a one-time link that signs the owner's own
// browser in on this computer, so it can prove a person made a change while
// a bot works (server/request-auth.ts provesPerson).
//
// The link is the existing browser sign-in window (server/sessions.ts
// openPairing `browser`): single use, at most BROWSER_SIGN_IN_TTL_MS, redeemed
// only by a browser through POST /api/auth/pair from this server's own page
// (runtime.ts), into the same HttpOnly session cookie any signed-in browser
// holds, which is never accepted as a bearer token.
//
// Who may ask for one, and the threat model behind it. Bots run as the same
// OS user as the owner, and a bot's shell reaches this server on loopback
// with any headers it likes, so "came from this computer" proves nothing.
//
// - The `hattera serve` process that started this server presents the secret
//   it handed the server over stdin (auth.cliOwner). No bot can read another
//   process's pipe or memory, so this is the owner's terminal: at startup,
//   and when the owner presses Enter there. The link is printed only to that
//   terminal, or opened through a private 0600 file, never through a URL
//   opener's argument list or a log.
// - A bare loopback request (`hattera open`) gets one only on an owner-trust
//   server while no bot is working. That is exactly when a bare loopback
//   request may already raise any bot's level without proof (widenRefused),
//   so a bot that obtains a link this way, say from a process it left running
//   after its turn, gains nothing it could not already do then. While any bot
//   works it is refused like a widening, and so is minting a pairing code.
// - Before this route, a working bot could already mint a pairing code on an
//   owner-trust server and turn it into a session (closed in the same change).
// - Not covered, before or after: a bot that uses the OS account itself, for
//   example reading a browser's cookie store from disk, editing the data
//   folder, or stopping the server and starting its own. The approval rules
//   cannot stop a program that acts as the user outside Hattera.
import { BROWSER_SIGN_IN_PATH, hasServingTerminal, widenNeedsPerson, type RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** How long a sign-in link works. One minute: it is opened at once, or a
 * fresh one is a keypress or a command away. */
export const BROWSER_SIGN_IN_TTL_MS = 60_000;

export interface BrowserSignInRouteDeps {
  sessions: Pick<SessionRegistry, "openPairing">;
  /** Why this server has no local browser sign-in (desktop app, hosted
   * workspace, Cloud home), or null. */
  unavailable(): string | null;
  /** The names of the bots at work now; empty when none is. */
  workingBots(): string[];
}

/** May this request mint a sign-in link? See the threat model above. The
 * refusal names the serving terminal only where there is one. */
export function browserSignInRefusal(auth: RequestAuth, workingBots: readonly string[], servingTerminal = hasServingTerminal()): { status: 403 | 409; body: Record<string, unknown> } | null {
  if (auth.kind !== "loopback") return { status: 403, body: { error: `This browser is already signed in. Sign in another browser ${servingTerminal ? "from the terminal where Hattera runs" : "with a pairing code from Settings → Remote access"}.` } };
  if (auth.cliOwner) return null;
  if (auth.trust === "service") return { status: 403, body: { error: `This server does not treat this computer as its owner. ${servingTerminal ? "Press Enter in the terminal where Hattera runs for a sign-in link." : "Sign in with the setup code in its log, or with a pairing code from a signed-in browser (Settings → Remote access)."}` } };
  return workingBots.length ? { status: 409, body: { ...widenNeedsPerson(workingBots) } } : null;
}

export function createBrowserSignInRoutes(deps: BrowserSignInRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== BROWSER_SIGN_IN_PATH) return PASS;
    res.setHeader("cache-control", "no-store");
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const unavailable = deps.unavailable();
    if (unavailable) return json(res, 403, { error: unavailable });
    const refusal = browserSignInRefusal(auth, deps.workingBots());
    if (refusal) return json(res, refusal.status, refusal.body);
    const opened = deps.sessions.openPairing({ browser: true, scopes: ["admin", "client"], ttlMs: BROWSER_SIGN_IN_TTL_MS, label: "" });
    return json(res, 200, { credential: opened.credential, expiresAt: opened.expiresAt });
  };
}
