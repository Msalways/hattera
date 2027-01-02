// A tiny OAuth 2.1 authorization server for tests: protected-resource and
// authorization-server metadata, dynamic client registration, an /authorize
// that approves at once (302 back to the redirect URI, like a person who
// clicked Allow), a token endpoint that checks PKCE, a sign-in by code (RFC
// 8628) that the test approves, and revocation.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOAuthOptions {
  /** seconds until an access token expires (default 3600) */
  expiresIn?: number;
  /** Deterministic barriers for cancellation/revocation races. */
  beforeRegister?: () => Promise<void>;
  beforeToken?: () => Promise<void>;
  /** After a renewal was carried out, before its answer is sent. */
  beforeRefreshAnswer?: () => Promise<void>;
  /** omit registration_endpoint from the metadata */
  noRegistration?: boolean;
  /** refuse to register a client for a redirect URI this matches */
  refuseRedirect?: (redirectUri: string) => boolean;
  /** answer every refresh with invalid_grant, or with this error */
  rejectRefresh?: boolean | string;
  /** /authorize answers ?error=access_denied instead of a code */
  deny?: boolean;
  /** hold every token response this long */
  tokenDelayMs?: number;
  /** answer refreshes with this status and a non-grant error */
  refreshStatus?: number;
  /** the sign-in page named in the metadata, in place of its own */
  authorizationEndpoint?: string;
  /** the MCP server names this issuer with a slash at its end, which the issuer itself does not write */
  slashInResource?: boolean;
  /** metadata claims this issuer instead of its own address */
  claimIssuer?: string;
  /** apps registered in advance: client id → its secret, or null for a
   * public app. A confidential app must prove its secret at /token. */
  preRegistered?: Record<string, string | null>;
  /** advertised token_endpoint_auth_methods_supported */
  tokenAuthMethods?: string[];
  /** offer a sign-in by code; `answer` overrides what /device/code says */
  device?: { interval?: number; expiresIn?: number; answer?: Record<string, unknown> };
  /** as GitHub does: errors come with status 200, and a dead grant has a name of its own */
  errorsAs200?: boolean;
}

/** How the last /token or /revoke request identified its client. */
export interface FakeClientAuth {
  method: "basic" | "post" | "none";
  clientId: string;
}

export interface FakeOAuth {
  issuer: string;
  prmUrl: string;
  /** `WWW-Authenticate` value an MCP server behind this issuer would send */
  challenge: string;
  isValid(authorization: string | undefined): boolean;
  /** a valid access token, as if issued out of band (a personal token) */
  mint(): string;
  counts: { register: number; token: number; refresh: number; revoke: number };
  lastAuthorize: URLSearchParams | null;
  /** the last request for a code, and what the next questions about it get:
   * an error, a status without one, or tokens with "approved" */
  lastDevice: URLSearchParams | null;
  deviceAnswer: string | number;
  /** when each question came, in ms */
  deviceAsked: number[];
  /** every /token and /revoke client identification, in order */
  clientAuths: FakeClientAuth[];
  options: FakeOAuthOptions;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

export async function startFakeOAuth(options: FakeOAuthOptions = {}): Promise<FakeOAuth> {
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const clients = new Set<string>();
  const counts = { register: 0, token: 0, refresh: 0, revoke: 0 };
  let issuer = "";
  const clientAuths: FakeClientAuth[] = [];
  const fake: Partial<FakeOAuth> = { lastAuthorize: null, lastDevice: null, deviceAnswer: "authorization_pending", deviceAsked: [], clientAuths, options };
  const preRegistered = options.preRegistered ?? {};

  /** The client a token request authenticates as, or null when its secret
   * is missing or wrong (RFC 6749 §2.3: one method per request). */
  const authenticate = (req: IncomingMessage, form: URLSearchParams): string | null => {
    const header = req.headers.authorization;
    let auth: FakeClientAuth;
    let secret: string | null = null;
    if (header?.startsWith("Basic ")) {
      const [id = "", key = ""] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
      const decode = (value: string) => decodeURIComponent(value.replace(/\+/g, " "));
      if (form.has("client_secret")) return null;
      auth = { method: "basic", clientId: decode(id) };
      secret = decode(key);
    } else if (form.has("client_secret")) {
      auth = { method: "post", clientId: form.get("client_id") ?? "" };
      secret = form.get("client_secret");
    } else {
      auth = { method: "none", clientId: form.get("client_id") ?? "" };
    }
    clientAuths.push(auth);
    if (Object.hasOwn(preRegistered, auth.clientId)) {
      const expected = preRegistered[auth.clientId];
      return expected === null ? (secret === null ? auth.clientId : null) : (secret === expected ? auth.clientId : null);
    }
    return clients.has(auth.clientId) && secret === null ? auth.clientId : null;
  };

  const issue = () => {
    const token = `at_${randomBytes(12).toString("hex")}`;
    const refreshToken = `rt_${randomBytes(12).toString("hex")}`;
    access.add(token);
    refresh.add(refreshToken);
    return { access_token: token, token_type: "Bearer", expires_in: options.expiresIn ?? 3600, refresh_token: refreshToken, scope: "mcp" };
  };
  const deviceCodes = new Map<string, string>();
  const json = (res: import("node:http").ServerResponse, status: number, body: object) =>
    res.writeHead(options.errorsAs200 && "error" in body ? 200 : status, { "content-type": "application/json" }).end(JSON.stringify(body));

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", issuer);
      if (req.method === "GET" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(res, 200, { resource: `${issuer}/mcp`, authorization_servers: [options.slashInResource ? `${issuer}/` : issuer], scopes_supported: ["mcp"] });
      }
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, 200, {
          issuer: options.claimIssuer ?? issuer,
          authorization_endpoint: options.authorizationEndpoint ?? `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          ...(options.noRegistration ? {} : { registration_endpoint: `${issuer}/register` }),
          revocation_endpoint: `${issuer}/revoke`,
          code_challenge_methods_supported: ["S256"],
          ...(options.device ? { device_authorization_endpoint: `${issuer}/device/code` } : {}),
          ...(options.tokenAuthMethods ? { token_endpoint_auth_methods_supported: options.tokenAuthMethods } : {}),
        });
      }
      if (req.method === "POST" && url.pathname === "/register") {
        counts.register += 1;
        await options.beforeRegister?.();
        const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[] };
        if (body.redirect_uris?.some((uri) => options.refuseRedirect?.(uri))) return json(res, 400, { error: "invalid_redirect_uri" });
        const clientId = `client_${counts.register}`;
        clients.add(clientId);
        return json(res, 201, { client_id: clientId, redirect_uris: body.redirect_uris });
      }
      if (req.method === "GET" && url.pathname === "/authorize") {
        fake.lastAuthorize = url.searchParams;
        const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
        const clientId = url.searchParams.get("client_id") ?? "";
        if (!clients.has(clientId) && !Object.hasOwn(preRegistered, clientId)) {
          redirect.searchParams.set("error", "unauthorized_client");
        } else if (options.deny) {
          redirect.searchParams.set("error", "access_denied");
        } else {
          const code = `code_${randomBytes(8).toString("hex")}`;
          codes.set(code, {
            challenge: url.searchParams.get("code_challenge") ?? "",
            clientId: url.searchParams.get("client_id") ?? "",
            redirectUri: url.searchParams.get("redirect_uri") ?? "",
          });
          redirect.searchParams.set("code", code);
        }
        res.writeHead(302, { location: redirect.toString() }).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/device/code") {
        const form = new URLSearchParams(await readBody(req));
        fake.lastDevice = form;
        const client = authenticate(req, form);
        if (!client || !options.device) return json(res, 400, { error: "device_flow_disabled" });
        const code = `dc_${randomBytes(12).toString("hex")}`;
        deviceCodes.set(code, client);
        return json(res, 200, {
          device_code: code, user_code: "WDJB-MJHT", verification_uri: `${issuer}/device`,
          expires_in: options.device.expiresIn ?? 900, interval: options.device.interval ?? 5, ...options.device.answer,
        });
      }
      if (req.method === "POST" && url.pathname === "/token") {
        const form = new URLSearchParams(await readBody(req));
        if (options.tokenDelayMs) await new Promise((resolve) => setTimeout(resolve, options.tokenDelayMs));
        const client = authenticate(req, form);
        if (!client) return json(res, 401, { error: "invalid_client" });
        if (form.get("grant_type") === "authorization_code") {
          counts.token += 1;
          await options.beforeToken?.();
          const entry = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          const verifier = form.get("code_verifier") ?? "";
          const ok = entry
            && entry.clientId === client
            && entry.redirectUri === form.get("redirect_uri")
            && createHash("sha256").update(verifier).digest("base64url") === entry.challenge;
          return ok ? json(res, 200, issue()) : json(res, 400, { error: "invalid_grant" });
        }
        if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
          fake.deviceAsked!.push(performance.now());
          await options.beforeToken?.();
          if (deviceCodes.get(form.get("device_code") ?? "") !== client) return json(res, 400, { error: "invalid_grant" });
          const answer = fake.deviceAnswer!;
          if (answer === "approved") { deviceCodes.delete(form.get("device_code")!); return json(res, 200, issue()); }
          return typeof answer === "number" ? res.writeHead(answer).end() : json(res, 400, { error: answer });
        }
        if (form.get("grant_type") === "refresh_token") {
          counts.refresh += 1;
          if (options.refreshStatus) return json(res, options.refreshStatus, { error: "slow_down" });
          const token = form.get("refresh_token") ?? "";
          if (options.rejectRefresh || !refresh.has(token)) return json(res, 400, { error: typeof options.rejectRefresh === "string" ? options.rejectRefresh : options.errorsAs200 ? "bad_refresh_token" : "invalid_grant" });
          refresh.delete(token);
          const renewed = issue();
          await options.beforeRefreshAnswer?.();
          return json(res, 200, renewed);
        }
        return json(res, 400, { error: "unsupported_grant_type" });
      }
      if (req.method === "POST" && url.pathname === "/revoke") {
        counts.revoke += 1;
        const form = new URLSearchParams(await readBody(req));
        if (!authenticate(req, form)) return json(res, 401, { error: "invalid_client" });
        access.delete(form.get("token") ?? "");
        refresh.delete(form.get("token") ?? "");
        res.writeHead(200).end();
        return;
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(fake, {
    issuer,
    prmUrl: `${issuer}/.well-known/oauth-protected-resource`,
    challenge: `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
    mint: () => issue().access_token,
    isValid: (authorization: string | undefined) => Boolean(authorization?.startsWith("Bearer ") && access.has(authorization.slice(7))),
    counts,
    options,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  }) as FakeOAuth;
}
