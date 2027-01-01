// Who is asking, and are they allowed to?
//
// Two ways in. A **loopback** request (Host and Origin both loopback) may read
// local state; packaged mutations additionally carry a per-launch capability
// injected by Electron below renderer JavaScript. A **session** request carries
// a credential minted by pairing
// (server/sessions.ts): a bearer token, the session cookie the served web UI
// uses, or, for the event stream only, a short-lived ticket. With a session
// the loopback rule is replaced by a same-origin rule, so a browser on
// another site still cannot ride the cookie (CSRF), and by a scope check.
import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import type { Scope, SessionRecord, SessionRegistry } from "./sessions.ts";
import { browserSignInCommand, signInWay, type SignInWays } from "../shared/browser-sign-in.ts";
import { denyReason as companionDenial, isCompanionNotice } from "../companion/src/routes.ts";

/** How much a loopback request without a session is trusted.
 *
 * `owner`: the machine's owner (desktop or explicit local CLI launcher).
 * `service`: a shared server where every bot's shell is also a loopback
 * caller, so "local" no longer means "the owner". Loopback may then use
 * only SERVICE_ALLOW below: health, the Slack worker's guarded routes, the
 * bot capability routes and the reads those callers need. Every other route,
 * and every admin change, needs a real session. */
export type LoopbackTrust = "owner" | "service";

export type RequestAuth =
  // `trust` is present only when reduced; an owner request looks as it always did.
  // `cliOwner`: the request presented the per-launch secret of the
  // `hattera serve` process that started this server (CLI_OWNER_ROUTE only).
  | { kind: "loopback"; scopes: readonly Scope[]; trust?: "service"; cliOwner?: true }
  | { kind: "session"; session: SessionRecord; via: "bearer" | "cookie" | "ticket"; scopes: readonly Scope[] };

export interface RequestAuthResult {
  auth: RequestAuth | null;
  /** HTTP status and the reason to send when auth is null. */
  status: 401 | 403;
  error: string;
  /** Which refusal this is, when auth is null. `error` is for people. */
  code?: AuthDenialCode;
}

/** A local request on a server that treats this computer as a service, not
 * as its owner (LoopbackTrust). */
export const SERVICE_TRUST_CODE = "service_trust";
export type AuthDenialCode =
  | typeof SERVICE_TRUST_CODE
  | "cross_origin" | "browser_session_as_bearer" | "not_from_own_page" | "missing_scope" | "session_ended"
  | "invalid_companion_request" | "desktop_only" | "through_proxy" | "not_loopback_host";

/** The body of a refused request. A service-trust refusal also carries the
 * ways to sign a browser in, because it is decided here, before any route. On
 * a server whose browsers sign in somewhere else it carries that instead. */
export function authDenialBody(denied: Pick<RequestAuthResult, "error" | "code">, elsewhere: SignInElsewhere | null, signIn: SignInWays | null = currentSignInWays()): Record<string, unknown> {
  const { error, code } = denied;
  if (code !== SERVICE_TRUST_CODE) return { error, ...(code ? { code } : {}) };
  return elsewhere ? { error: `${error}. ${elsewhere.error}`, code: elsewhere.code } : { error, code, signIn };
}

/** Why this server gives no local browser sign-in link: its browsers sign in
 * another way. */
export interface SignInElsewhere {
  code: "desktop_app" | "workspace_portal" | "cloud_home";
  error: string;
}

const LOOPBACK_SCOPES: readonly Scope[] = ["admin", "client"];
const SERVICE_SCOPES: readonly Scope[] = ["client"];

/** What a `service`-trust loopback caller may reach, and nothing else:
 *
 * - liveness and identity: health, who-am-I, edition and brand;
 * - the cloud Slack worker (openmaus-cloud server/slack-worker.ts), which
 *   shares the workspace's network namespace and reads the bot list, a
 *   thread's messages and a bot's PNG picture, creates a thread, sends
 *   through the guarded route, watches and stops its exact request,
 *   withdraws a queued line, and declines a card (the handler refuses any
 *   other answer from this caller);
 * - the turn-scoped bot capability routes, whose own bearer token is the
 *   authorization (checked in the handler), and the test-only capability
 *   mint that exists only when its private key is set.
 *
 * Residual risk, not closed here: a bot's shell is a loopback caller too, so
 * it can do everything the worker does. It can post into any bot's thread
 * through the guarded route, including an existing Full-access thread
 * (`expectedApprovalMode: "full"`), and while the operator's shared Full
 * access is on it can open new Full-access threads; either way work runs with
 * Full access and no card, whoever asked the bot. It can also stop a request
 * and decline a card. It can no longer change settings, keys, instances, MCP
 * servers, webhooks, sessions, people, budgets or fleet, loosen a bot's
 * permissions, or approve anything. The planned fix is a relay token that only
 * the Slack worker holds, so these routes stop answering session-less
 * loopback at all. */
export const SERVICE_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/guarded$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+\/interrupt$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ }, // decline only: see the handler
  { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], path: /^\/api\/internal\// }, // capability bearer checked in the handler
  { methods: ["POST"], path: /^\/api\/testing\/internal-capability$/ }, // exists only with its private key
];

export function serviceAllowed(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return SERVICE_ALLOW.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

/** What a bot capability is for. A bearer of one kind opens the paths of that
 * kind and no other. */
export type InternalCapabilityKind = "agents" | "connectors" | "connections" | "computer" | "browser" | "hooks" | "phone" | "data";

/** The paths under /api/internal/ that belong to one service. A path that ends
 * in "/" stands for everything below it. */
const INTERNAL_KINDS: ReadonlyArray<readonly [path: string, kind: InternalCapabilityKind]> = [
  ["/api/internal/hook", "hooks"],
  ["/api/internal/browser/mcp", "browser"],
  ["/api/internal/data/mcp", "data"],
  ["/api/internal/phone/claim", "phone"],
  ["/api/internal/connectors/", "connectors"],
  ["/api/internal/connections/", "connections"],
  ["/api/internal/computer-control", "computer"],
  ["/api/internal/computer/mcp", "computer"],
];

/** The kind of capability a path under /api/internal/ asks for: that of its
 * service, and for every other path the bot's own tools ("agents"). */
export function requiredCapabilityKind(path: string): InternalCapabilityKind {
  return INTERNAL_KINDS.find(([own]) => (own.endsWith("/") ? path.startsWith(own) : path === own))?.[1] ?? "agents";
}

/** Pick the loopback trust for this process, and say why for the startup log.
 *
 * A packaged desktop keeps `owner`: its mutations already need Electron's
 * per-launch capability, and only its owner uses the machine. Elsewhere the
 * operator may set OMB_LOOPBACK_TRUST=owner|service. Without it a hosted
 * workspace (any OMB_ADMIN_* setting, even an incomplete one) defaults to
 * `service` — shared-workspace Full access is only honoured there, so it needs
 * no rule of its own. Self-hosting also defaults to `service`; only the local
 * web CLI launcher opts into owner access. A
 * value that is neither fails closed. */
export function resolveLoopbackTrust(input: {
  env?: NodeJS.ProcessEnv;
  desktopManaged: boolean;
  hostedWorkspace: boolean;
  /** An OMB Cloud home: every request from the network arrives through its
   * edge proxy, so a bare loopback request is only ever a process on the
   * machine (a bot's shell). Always `service`, whatever the setting. */
  cloudHome?: boolean;
}): { trust: LoopbackTrust; reason: string; warning?: string } {
  const env = input.env ?? process.env;
  const raw = env.OMB_LOOPBACK_TRUST;
  const requested = raw?.trim().toLowerCase();
  if (input.cloudHome) {
    return { trust: "service", reason: "OMB Cloud home", ...(raw !== undefined && requested !== "service" ? { warning: "OMB_LOOPBACK_TRUST is ignored on an OMB Cloud home: a local request is always a service" } : {}) };
  }
  if (input.desktopManaged) {
    return { trust: "owner", reason: "desktop app", ...(raw !== undefined ? { warning: "OMB_LOOPBACK_TRUST is ignored in the desktop app" } : {}) };
  }
  // GitHub is the entry gate for a self-hosted installation, including requests
  // from its own host. Only an explicit local CLI launch skips that gate.
  if (env.GITHUB_CLIENT_ID?.trim() && env.OMB_LOCAL_CLI !== "1") return { trust: "service", reason: "GitHub sign-in" };
  if (requested === "owner" || requested === "service") {
    return {
      trust: requested,
      reason: "OMB_LOOPBACK_TRUST",
      ...(requested === "owner" && input.hostedWorkspace
        ? { warning: "OMB_LOOPBACK_TRUST=owner on a shared workspace: every bot's shell can change settings and approve cards as the owner" }
        : {}),
    };
  }
  if (raw !== undefined && requested !== "") {
    return { trust: "service", reason: "OMB_LOOPBACK_TRUST", warning: `OMB_LOOPBACK_TRUST="${raw.replace(/[^\w.-]/g, "").slice(0, 40)}" is not owner or service; using service` };
  }
  if (input.hostedWorkspace) return { trust: "service", reason: "hosted workspace" };
  return env.OMB_LOCAL_CLI === "1"
    ? { trust: "owner", reason: "local CLI launcher" }
    : { trust: "service", reason: "self-hosted default" };
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const value = host.trim().toLowerCase();
  if (!value) return false;

  let hostname = value;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close < 0 || (value.length > close + 1 && !/^:\d+$/.test(value.slice(close + 1)))) return false;
    hostname = value.slice(1, close);
  } else {
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon >= 0 && firstColon === lastColon) {
      if (!/^\d+$/.test(value.slice(firstColon + 1))) return false;
      hostname = value.slice(0, firstColon);
    }
  }

  if (hostname === "localhost" || hostname === "localhost.") return true;
  if (isIP(hostname) === 4) return hostname.startsWith("127.");
  return hostname === "::1" || hostname === "0:0:0:0:0:0:0:1";
}

export function isAllowedOrigin(origin: string | undefined | null): boolean {
  if (!origin) return true; // non-browser clients (CLIs, curl, tests) send none
  try {
    const o = new URL(origin);
    return isLoopbackHost(o.hostname) && (o.protocol === "http:" || o.protocol === "https:");
  } catch {
    return false;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The origin a browser would send for this request: the proxy's scheme
 * when one says so (x-forwarded-proto), else plain http, plus the Host. */
export function requestOrigin(req: IncomingMessage): string | null {
  const host = headerValue(req.headers.host)?.trim();
  if (!host) return null;
  const forwarded = headerValue(req.headers["x-forwarded-proto"])?.split(",")[0]?.trim().toLowerCase();
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : "http";
  return `${proto}://${host.toLowerCase()}`;
}

/** A proxy on the way in sets forwarded headers; a client on this machine
 * does not. Loopback trust is for the latter only: a proxy that hands the
 * server a loopback Host (or forwards `Host: localhost` from a stranger)
 * must not turn a remote client into the owner. */
export function isProxied(req: IncomingMessage): boolean {
  const h = req.headers;
  return ipcPeer(req) || Boolean(h["x-forwarded-for"] || h["x-forwarded-proto"] || h["x-forwarded-host"] || h["forwarded"]);
}

/** A request over an IPC listener (a unix socket or a named pipe) has no peer
 * address. Only a gateway on this machine can reach such a listener, and it
 * is there to forward traffic from elsewhere (`hattera serve --tunnel`),
 * so the request is remote by construction: whatever headers it carries or
 * lacks, it never gets loopback trust. */
export function ipcPeer(req: IncomingMessage): boolean {
  const socket = req.socket;
  return Boolean(socket) && socket.remoteAddress === undefined && socket.remoteFamily === undefined;
}

/** Can this request prove the person made it? Used before a request widens
 * what a working bot may do without asking (a higher approval level, a longer
 * always-allow list) or answers waiting cards through such a change.
 *
 * Two credentials count, and only these, because a bot's shell can read
 * neither: a real session (a browser's cookie or a paired device's bearer,
 * which the bot's process never holds), and the desktop app's owner
 * capability (handed to the server over Electron's private parent port, and
 * already required by resolveRequestAuth for every public mutation before a
 * loopback request becomes an auth at all, so a desktop-managed loopback auth
 * has presented it).
 *
 * A bare loopback request proves nothing. Its Origin, Referer, Host and
 * Sec-Fetch headers are all chosen by the caller, so a bot's shell can send
 * the same ones the web page does. They are deliberately not inputs here. */
export function provesPerson(auth: RequestAuth, desktopManaged: boolean): boolean {
  return auth.kind === "session" || (auth.kind === "loopback" && desktopManaged);
}

/** The refusal's machine-readable name; the web UI words it in the
 * person's language (src/lib/widen-refusal.ts). */
export const WIDEN_NEEDS_PERSON_CODE = "widen_needs_person";

export interface WidenRefusal {
  error: string;
  code: typeof WIDEN_NEEDS_PERSON_CODE;
  /** The bots whose work is why a person must be proven. */
  workingBots: string[];
  /** The ways to sign a browser in that this server has; null when it does not know. */
  signIn: SignInWays | null;
}

let signInWays: (() => SignInWays) | null = null;
/** The running server says, once, how to read its ways to sign a browser in.
 * Read afresh each time: a terminal can go away while the server runs. */
export function provideSignInWays(read: (() => SignInWays) | null): void {
  signInWays = read;
}
export function currentSignInWays(): SignInWays | null {
  return signInWays?.() ?? null;
}

/** "Lumen", "Lumen and Pip", "Lumen, Pip and Ada". */
export function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "A bot";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Why a widening was refused, naming the bots at work, and what to do. A
 * refused request never proved a person, so it is never a signed-in
 * session: the way out is signing this browser in, or stopping the bots.
 * Only the ways to sign in that this server has are named. */
export function widenNeedsPerson(workingBots: readonly string[], signIn: SignInWays | null = currentSignInWays()): WidenRefusal {
  const names = [...new Set(workingBots.filter((name) => name.trim()))].slice(0, 5);
  const many = names.length > 1;
  const enter = "press Enter in the terminal where Hattera runs";
  const open = `run \`${browserSignInCommand(signIn?.port)}\` once no bot is working`;
  const way = { "terminal-or-open": `${enter}, or ${open}`, terminal: enter, open, none: null, unknown: null }[signInWay(signIn)];
  const stop = `top the ${many ? "bots" : "bot"} and try again.`;
  return {
    code: WIDEN_NEEDS_PERSON_CODE,
    workingBots: names,
    signIn,
    error: `${namesInWords(names)} ${many ? "are" : "is"} working, and this browser is not signed in, so Hattera cannot tell this change came from you and not from a bot. ` +
      (way ? `Sign in this browser: ${way}. Or s${stop}` : `S${stop}`),
  };
}

/** Origin absent (non-browser) or equal to this request's own origin. */
export function isSameOrigin(req: IncomingMessage): boolean {
  const origin = headerValue(req.headers.origin);
  if (!origin) return true;
  const own = requestOrigin(req);
  return own !== null && origin.trim().toLowerCase() === own;
}

/** A browser says this request came from this origin's own page: an
 * `Origin` equal to this request's origin, or `Sec-Fetch-Site: same-origin`.
 * Unlike isSameOrigin, a request that carries neither does not pass. */
export function provesSameOrigin(req: IncomingMessage): boolean {
  if (headerValue(req.headers.origin)) return isSameOrigin(req);
  return headerValue(req.headers["sec-fetch-site"])?.trim().toLowerCase() === "same-origin";
}

/** Who to count a pairing attempt against. The server binds loopback, so a
 * remote client always arrives through a proxy or tunnel on this machine;
 * that proxy's X-Forwarded-For (Caddy overwrites any the client sent) names
 * the real source. A connection whose peer is not loopback (a future bind to
 * an interface) is the source itself, and its forwarded header is ignored. */
export function requestSource(req: IncomingMessage): string {
  const peer = req.socket?.remoteAddress || "unknown";
  // An IPC listener's only peer is the tunnel gateway on this machine.
  const viaLocalProxy = ipcPeer(req) || peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  // The LAST hop is the one the adjacent (trusted, same-machine) proxy wrote;
  // earlier hops are whatever the client or an outer proxy put there.
  const hops = viaLocalProxy ? (headerValue(req.headers["x-forwarded-for"]) ?? "").split(",").map((h) => h.trim()).filter(Boolean) : [];
  const forwarded = hops.length ? hops[hops.length - 1] : undefined;
  return sanitizeSource(forwarded || peer);
}

/** Only what an address can contain, bounded, so a hostile header cannot
 * carry control characters into logs or grow the lockout map without limit. */
export function sanitizeSource(value: string): string {
  const clean = value.replace(/[^\w.:%[\]-]/g, "");
  return (clean || "unknown").slice(0, 64);
}

/** "Safari on iPhone" beats "Unnamed device" in the sessions list. */
export function labelFromUserAgent(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  if (!ua) return "Unnamed device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /curl\//.test(ua) ? "curl" : "Client";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = headerValue(header);
  if (!value) return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return m?.[1];
}

/** Cookies are scoped by host, not port: two servers on one machine would
 * otherwise clobber each other's session. The environment id keeps a
 * reinstalled server from reading a cookie signed by its predecessor. */
export function sessionCookieName(port: number, environmentId: string): string {
  return `omb_session_${port}_${environmentId.replace(/[^a-z0-9]/gi, "").slice(0, 12)}`;
}

export function serializeSessionCookie(
  name: string,
  token: string,
  options: { secure: boolean; maxAgeSeconds: number },
): string {
  const parts = [`${name}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${options.maxAgeSeconds}`];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** What a `client` session may do: chat, rooms, approvals, attachments,
 * routines, its own session, and reads that carry no secrets. Everything
 * else needs `admin`: default deny, so a new route is admin-only until it is
 * deliberately listed here. Two client-allowed PATCH routes carry a body
 * filter in the handler (bot and room edits: display fields only). Loopback
 * holds both scopes. */
export const CLIENT_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp; feature?: "sharedComputers" }> = [
  // own session
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["POST"], path: /^\/api\/auth\/stream-ticket$/ },
  { methods: ["POST"], path: /^\/api\/auth\/logout$/ },
  // Own outbound desktop connector, additionally bound to a private secret.
  // Only honoured while features.sharedComputers is on (see requiredScope):
  // with the feature off these paths are as unlisted as any other, so a
  // client session is refused exactly the way an unknown route refuses it.
  { methods: ["POST"], path: /^\/api\/shared-computers\/(?:connect|[\w-]+\/(?:poll|lease|result|disconnect))$/, feature: "sharedComputers" },
  // What this person has lent (owner-scoped status, no secrets). Same gate.
  { methods: ["GET"], path: /^\/api\/shared-computers$/, feature: "sharedComputers" },
  // liveness, identity, the stream
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/events$/ },
  // reads: fleet, transcripts, search (no secrets in any of these)
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/team-map$/ },
  // trimmed per caller by the route (server/routes/presence.ts)
  { methods: ["GET"], path: /^\/api\/presence$/ },
  // trimmed per caller by the route (server/routes/needs-you.ts); read state stays admin-only
  { methods: ["GET"], path: /^\/api\/needs-you$/ },
  // a link into the organisation's Admin: identifiers only, and Admin authorizes its own visitor
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/slack-management$/ },
  // what this bot's turns really get (browser / This PC), the same read the Computer panel shows;
  // the bot-visibility check on /api/bots/:id/* decides who may see it
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/capabilities$/ },
  { methods: ["GET"], path: /^\/api\/search$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/export$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/ },
  // the Library tab: the same files and grants as the route above (server/routes/message-files.ts)
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/library$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/library\/[\w-]+\/file$/ },
  // chat, one to one
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/compact$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/context$/ }, // "What is in it" (SV-07)
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/helpers$/ }, // the Helpers tab
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/helpers\/stop$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/fresh$/ }, // Fresh thread (SV-07)
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/title$/ }, // Regenerate title: a rename by the bot's own engine
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+$/ }, // display fields only: see clientBotPatchViolation
  // approvals and cards
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/respond$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/answer-turn$/ }, // each card as respond: see the handler
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/undo$/ }, // whoever may answer the card: see the handler
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/always-allow$/ }, // must match a pending card
  // rooms
  { methods: ["POST"], path: /^\/api\/groups$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["PATCH"], path: /^\/api\/groups\/[\w-]+$/ }, // display fields only: see clientGroupPatchViolation
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  // attachments
  { methods: ["POST"], path: /^\/api\/attachments$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["POST"], path: /^\/api\/files$/ },
  // voice: labels and audio, never the key
  { methods: ["GET"], path: /^\/api\/tts\/voices$/ },
  { methods: ["POST"], path: /^\/api\/tts\/prepare$/ },
  { methods: ["POST"], path: /^\/api\/tts\/speak$/ },
  // routines: a scheduled message; the input carries no cwd or permission field
  { methods: ["GET"], path: /^\/api\/routines$/ },
  { methods: ["POST"], path: /^\/api\/routines$/ },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/routines\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/routines\/[\w-]+\/run$/ },
  { methods: ["GET"], path: /^\/api\/routines\/[\w-]+\/(?:versions|events)$/ },
  { methods: ["POST"], path: /^\/api\/routines\/(?:looked|preview)$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/[\w-]+\/(?:cancel|seen)$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/seen-all$/ },
  // webhook list is secret-free; creating or rotating one is not
  { methods: ["GET"], path: /^\/api\/webhooks$/ },
  // configured-or-not booleans; the handler strips the few identifying fields for clients
  { methods: ["GET"], path: /^\/api\/config$/ },
];

export function requiredScope(method: string, path: string, features: { sharedComputers?: boolean } = {}): Scope {
  const upper = method.toUpperCase();
  for (const rule of CLIENT_ALLOW) {
    if (rule.feature && features[rule.feature] !== true) continue;
    if (rule.path.test(path) && rule.methods.includes(upper)) return "client";
  }
  return "admin";
}

/** Fields a client session may change on a bot: how it looks in the list,
 * never what it may do. Returns the first offending field, or null. */
const CLIENT_BOT_PATCH_FIELDS = new Set(["unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "mascotBody"]);
export function clientBotPatchViolation(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  for (const key of Object.keys(body)) if (!CLIENT_BOT_PATCH_FIELDS.has(key)) return key;
  return null;
}

/** Same for a room: name and reading state, never its folder or who answers. */
const CLIENT_GROUP_PATCH_FIELDS = new Set(["name", "bulletin", "unread", "pinnedMessageId", "section", "turnTimeoutMinutes"]);
export function clientGroupPatchViolation(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  for (const key of Object.keys(body)) if (!CLIENT_GROUP_PATCH_FIELDS.has(key)) return key;
  return null;
}

export interface ResolveOptions {
  sessions: SessionRegistry;
  cookieName: string;
  /** Path that may authenticate with a stream ticket in its query string. */
  streamPath: string;
  url: URL;
  /** Packaged desktop capability, delivered over Electron's private child
   * port. When present, originless loopback callers may still read but every
   * public mutation must prove it came through the desktop's web session. */
  loopbackMutationToken?: string;
  /** Separate private capability held by the authenticated phone relay. */
  companionMutationToken?: string;
  /** Feature gates that decide whether a client-scoped route exists at all.
   * Absent means off, so an ungated build refuses like one without it. */
  features?: { sharedComputers?: boolean };
  /** See LoopbackTrust. Absent is `owner`, the historical behaviour. Ignored
   * while a desktop capability is in force (loopbackMutationToken). */
  loopbackTrust?: LoopbackTrust;
  /** A per-launch secret the `hattera serve` process that started this
   * server handed it over the child's stdin (never the environment, which
   * the server's other children could read). It lets that CLI, and nothing
   * else, mint pairing codes and browser sign-in links (CLI_OWNER_ROUTE). */
  cliOwnerToken?: string;
}

const CLI_OWNER_HEADER = "x-openmausbot-cli-owner";
/** The only routes the serving CLI's secret opens: its pairing code and a
 * one-time sign-in link for the owner's browser. */
const CLI_OWNER_ROUTE = /^\/api\/auth\/(?:pairing|browser-signin)$/;
/** Where a browser sign-in link is minted (server/routes/browser-signin.ts). */
export const BROWSER_SIGN_IN_PATH = "/api/auth/browser-signin";

/** The per-launch desktop owner capability. Electron sends it under exactly
 * this name (electron/desktop-server-auth.cjs); a contract test pins the two. */
export const DESKTOP_OWNER_HEADER = "x-openmausbot-desktop-owner";

function mutatingPublicRoute(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  // This legacy polling endpoint is spelled GET but synchronizes upstream
  // state into the transcript and can resume a paused turn. Classify by
  // effect, not verb, until clients migrate to a POST refresh route.
  if (
    upper === "GET" &&
    /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/.test(path)
  ) return true;
  // Remote viewer config and its WebSocket upgrade hand out a desktop's VNC
  // password and control. Native owners open the direct viewer instead.
  if (path.startsWith("/api/desktop-viewer/")) return true;
  // The Terminal tab's ticket and its WebSocket start a shell as the owner.
  // A bot's shell is a loopback caller too: without the desktop app's
  // capability neither answers it.
  if (path === "/api/terminal/socket" || /^\/api\/threads\/[\w-]+\/terminal\//.test(path)) return true;
  if (["GET", "HEAD", "OPTIONS"].includes(upper)) return false;
  // Agent integrations have their own high-entropy, per-boot authorization
  // and narrower route semantics. Pairing-code exchange is intentionally
  // public; possession of the one-time code is its authorization.
  return !path.startsWith("/api/internal/") &&
    path !== "/api/testing/internal-capability" &&
    path !== "/api/auth/pair" &&
    // The same exchange under the shape the companion apps send.
    path !== "/api/pair";
}

function secureTokenMatch(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Decide how this request is authenticated. Never throws. */
export function resolveRequestAuth(req: IncomingMessage, options: ResolveOptions): RequestAuthResult {
  const method = req.method ?? "GET";
  const path = options.url.pathname;
  const deny = (status: 401 | 403, code: AuthDenialCode, error: string): RequestAuthResult => ({ auth: null, status, error, code });

  // A presented session credential wins over the loopback rule so the served
  // web UI behaves the same on 127.0.0.1 and on a public domain.
  const bearer = bearerToken(req.headers.authorization);
  const cookie = parseCookies(headerValue(req.headers.cookie)).get(options.cookieName);
  const ticket = path === options.streamPath ? options.url.searchParams.get("ticket") : null;
  let session: SessionRecord | null = null;
  let via: "bearer" | "cookie" | "ticket" | null = null;
  if (bearer?.startsWith("omb_sess_")) {
    session = options.sessions.authenticate(bearer);
    via = "bearer";
  } else if (ticket) {
    session = options.sessions.redeemStreamTicket(ticket);
    via = "ticket";
  } else if (cookie) {
    session = options.sessions.authenticate(cookie);
    via = "cookie";
  }

  if (session && via) {
    if (via === "cookie" && !isSameOrigin(req)) return deny(403, "cross_origin", "forbidden: cross-origin request");
    // A browser sign-in's session is its browser's cookie, never a bearer token, and
    // its changes come from this origin's own page, which a browser says so.
    if (via === "bearer" && session.cookieOnly) return deny(401, "browser_session_as_bearer", "unauthorized: this session belongs to a browser; sign in with a pairing code");
    if (via === "cookie" && session.cookieOnly && !["GET", "HEAD", "OPTIONS"].includes(method) && !provesSameOrigin(req)) {
      return deny(403, "not_from_own_page", "forbidden: this browser's session makes changes only from its own page");
    }
    const needed = requiredScope(method, path, options.features ?? {});
    if (!session.scopes.includes(needed)) {
      return deny(403, "missing_scope", `forbidden: this session lacks the ${needed} scope`);
    }
    // Only a request that passed both checks counts as use of the session,
    // and only a request the client made itself: redeeming a stream ticket
    // is the tail of an API call that already counted, and a stream left
    // open unattended must not keep a session alive on its own.
    if (via !== "ticket") options.sessions.renew(session.id);
    return { auth: { kind: "session", session, via, scopes: session.scopes }, status: 401, error: "" };
  }

  // A removed email member must not become the loopback owner merely because
  // their now-invalid cookie or bearer was presented to a local address.
  if (via) {
    return deny(401, "session_ended", "unauthorized: this session has expired or was revoked; pair this device again");
  }

  const proxied = isProxied(req);
  const loopback = !proxied && isLoopbackHost(headerValue(req.headers.host)) && isAllowedOrigin(headerValue(req.headers.origin));
  if (loopback) {
    const companionToken = headerValue(req.headers["x-openmausbot-companion-auth"]);
    if (companionToken && options.loopbackMutationToken !== undefined) {
      if (
        !secureTokenMatch(companionToken, options.companionMutationToken ?? "") ||
        req.headers["x-openmausbot-companion"] !== "1" ||
        !/^[\w-]{1,128}$/.test(headerValue(req.headers["x-openmausbot-companion-device"]) ?? "") ||
        // a phone's allowlisted route, or the companion's own notice (an unpaired phone)
        (companionDenial({ path, method, authenticated: true }) && !isCompanionNotice(method, path))
      ) return deny(403, "invalid_companion_request", "forbidden: invalid companion request");
      return { auth: { kind: "loopback", scopes: LOOPBACK_SCOPES }, status: 401, error: "" };
    }
    if (
      options.loopbackMutationToken !== undefined &&
      mutatingPublicRoute(method, path) &&
      !secureTokenMatch(headerValue(req.headers[DESKTOP_OWNER_HEADER]), options.loopbackMutationToken)
    ) {
      return deny(403, "desktop_only", "forbidden: this change must come from the desktop app or a paired device");
    }
    // The CLI that started this server may print a pairing code and a
    // browser sign-in link, whatever the loopback trust. Its secret came over
    // the server's stdin, which no bot's shell can read.
    if (
      options.loopbackMutationToken === undefined &&
      options.cliOwnerToken && CLI_OWNER_ROUTE.test(path) && ["GET", "POST"].includes(method.toUpperCase()) &&
      secureTokenMatch(headerValue(req.headers[CLI_OWNER_HEADER]), options.cliOwnerToken)
    ) {
      return { auth: { kind: "loopback", scopes: LOOPBACK_SCOPES, cliOwner: true }, status: 401, error: "" };
    }
    if (options.loopbackMutationToken === undefined && options.loopbackTrust === "service") {
      // On a shared server "local" includes every bot's shell. Default deny:
      // only the service routes, never an admin change, without a session.
      if (!serviceAllowed(method, path)) {
        return deny(403, SERVICE_TRUST_CODE, "forbidden: on this shared server a local request without a session may only use the service routes; sign in to change settings, people or access");
      }
      return { auth: { kind: "loopback", scopes: SERVICE_SCOPES, trust: "service" }, status: 401, error: "" };
    }
    return { auth: { kind: "loopback", scopes: LOOPBACK_SCOPES }, status: 401, error: "" };
  }

  if (proxied) {
    return deny(403, "through_proxy", "forbidden: this request came through a proxy (pair this device to use the server remotely)");
  }
  if (!isLoopbackHost(headerValue(req.headers.host))) {
    return deny(403, "not_loopback_host", "forbidden: loopback host required (pair this device to use the server remotely)");
  }
  return deny(403, "cross_origin", "forbidden: cross-origin request");
}
