// A project API key (ak_…) creates/reuses one Composio Session. That
// Session owns connection state, auth links and the MCP endpoint.
import { saveConfig, type AppConfig } from "./config.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { managedConnectorUnavailableReason } from "../shared/connector-availability.ts";
import { CONNECTOR_TOOL_NAME_PATTERN, type ConnectorToolGrant } from "../shared/wire.ts";
import {
  CONNECTOR_ALLOWED_TOOLS_ENV,
  CONNECTOR_ALLOWED_TOOLS_MAX_BYTES,
  CONNECTOR_SERVICE_SLUGS_ENV,
  CONNECTOR_SERVICE_SLUGS_MAX_BYTES,
  serializeConnectorAllowedTools,
  serializeConnectorServiceSlugs,
} from "./connector-advertisement.ts";
import { type AppsUnread, grantsThatMayCover, serviceSlugFor, serviceSlugForCandidates } from "./connector-verdict.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { everyPage } from "./every-page.ts";
import { keyedFetch, RedirectRefused } from "./keyed-fetch.ts";
import { readAnswer } from "./mcp-frame.ts";

const DEFAULT_BACKEND_ORIGIN = "https://backend.composio.dev";

function apiBase() {
  return (process.env.OMB_COMPOSIO_API ?? `${DEFAULT_BACKEND_ORIGIN}/api/v3.1`).replace(/\/$/, "");
}

function toolkitBase() {
  return (process.env.OMB_COMPOSIO_TOOLKITS_API ?? `${DEFAULT_BACKEND_ORIGIN}/api/v3`).replace(/\/$/, "");
}

const sessionResponseSchema = z.object({
  session_id: z.string().min(1),
  mcp: z.object({ type: z.enum(["http", "sse"]), url: z.string().min(1) }),
  config: z.object({
    user_id: z.string().optional(),
    multi_account: z.object({
      enable: z.boolean().optional(),
      max_accounts_per_toolkit: z.number().optional(),
      require_explicit_selection: z.boolean().optional(),
    }).optional(),
    /** toolkit slug → the project's own auth config the Session uses for it */
    auth_configs: z.record(z.string(), z.string()).optional(),
  }).optional(),
});
type SessionResponse = z.infer<typeof sessionResponseSchema>;

// A project's own auth configs (bring-your-own OAuth app, API-key toolkits
// such as twitter that Composio does not manage). A Session only uses one
// when it was created with the config's id under `auth_configs`.
const authConfigItemSchema = z.object({
  id: z.string().optional(),
  status: z.string().nullable().optional(),
  is_composio_managed: z.boolean().optional(),
  is_enabled_for_tool_router: z.boolean().nullable().optional(),
  last_updated_at: z.string().nullable().optional(),
  toolkit: z.object({ slug: z.string().optional() }).optional(),
});
const authConfigsPageSchema = z.object({
  items: z.array(authConfigItemSchema).optional(),
  next_cursor: z.string().nullable().optional(),
});
/** toolkit slug (lowercase) → auth config id */
type AuthConfigMap = Record<string, string>;
const MAX_AUTH_CONFIG_PAGES = 20;

export interface ConnectedAccountSummary {
  id: string;
  alias?: string;
  status: string;
}

export interface ConnectorServiceState {
  connected: boolean;
  pending: boolean;
  status: string;
  accounts: ConnectedAccountSummary[];
}

interface AccountLinkRequest {
  toolkit: string;
  alias?: string;
}

const connectedAccountResponseSchema = z.object({
  id: z.string().optional(),
  alias: z.string().nullable().optional(),
  status: z.string().optional(),
  updated_at: z.string().optional(),
  toolkit: z.object({ slug: z.string().optional() }).optional(),
});
type ConnectedAccountResponse = z.infer<typeof connectedAccountResponseSchema>;

const connectedAccountsPageSchema = z.object({
  items: z.array(connectedAccountResponseSchema),
  next_cursor: z.string().nullable().optional(),
});

const toolkitItemSchema = z.object({
  slug: z.string().optional(),
  is_no_auth: z.boolean().optional(),
  connected_account: z.object({ id: z.string().optional(), status: z.string().optional() }).nullable().optional(),
});
type ToolkitItem = z.infer<typeof toolkitItemSchema>;
const toolkitPageSchema = z.object({
  items: z.array(toolkitItemSchema).optional(),
  next_cursor: z.string().nullable().optional(),
});

const connectorServiceSchema = z.object({
  connected: z.boolean(),
  pending: z.boolean().optional(),
  status: z.string().optional(),
  accounts: z.array(z.object({ id: z.string(), alias: z.string().optional(), status: z.string() })).optional(),
});
const connectorServicesResponseSchema = z.object({ services: z.record(z.string(), connectorServiceSchema).optional() });
const removalResponseSchema = z.object({ removed: z.number() });
const authUrlResponseSchema = z.object({ url: z.string().optional() });
const linkResponseSchema = z.object({ redirect_url: z.string().optional() });

const MULTI_ACCOUNT_CONFIG = {
  enable: true,
  max_accounts_per_toolkit: 5,
  require_explicit_selection: true,
} as const;

interface SessionCreateRequest {
  user_id: string;
  manage_connections: { enable: boolean; enable_wait_for_connections: boolean; enable_connection_removal: boolean };
  multi_account: typeof MULTI_ACCOUNT_CONFIG;
  /** toolkit slug → the project's own auth config id; named only when the
   * project has its own configs, since a Session cannot be edited afterwards
   * and an empty map would pin "no custom auth" for the Session's lifetime */
  auth_configs?: AuthConfigMap;
}
const MAX_CATALOG_PAGES = 100;
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const printableAliasSchema = z.string().min(1).max(64).refine((value) => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint < 32 || codePoint === 127) return false;
  }
  return true;
});

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface ComposioMcpIntegration {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface IntegrationContext {
  harnessUrl: string;
  commsToken: string;
  botId: string;
  threadId: string;
  /** The bot's connector tool grants (issue #1737): undefined is the
   * legacy all-tools bot and gets no advertisement filtering; a record —
   * including the empty one — filters the bridge's tools/list. */
  connectorTools?: Record<string, ConnectorToolGrant>;
}

let managedBrokerAccess: { url: string; token: string } | null | undefined;

const managedBrokerMessageSchema = z.record(z.string(), z.unknown());
const managedBrokerToken = /^[0-9a-f]{64}$/;

function normalizeManagedBrokerUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The connected-apps service URL must not include credentials, a query, or a fragment");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("The connected-apps service must use HTTPS");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function applyManagedBrokerMessage(message: unknown): boolean {
  const parsed = managedBrokerMessageSchema.safeParse(message);
  if (
    !parsed.success ||
    parsed.data.type !== "openmausbot:managed-composio" ||
    !Object.hasOwn(parsed.data, "access")
  ) {
    return false;
  }
  setManagedBrokerAccess(parsed.data.access);
  return true;
}

export function setManagedBrokerAccess(access: unknown): void {
  if (access === null) {
    managedBrokerAccess = null;
    return;
  }
  const parsed = z.object({ url: z.string().url(), token: z.string().regex(managedBrokerToken) }).strict().parse(access);
  managedBrokerAccess = { url: normalizeManagedBrokerUrl(parsed.url), token: parsed.token };
}

function brokerAccess(): { url: string; token: string } | null {
  if (managedBrokerAccess !== undefined) return managedBrokerAccess;
  const url = process.env.OMB_COMPOSIO_BROKER_URL?.trim();
  const token = process.env.OMB_COMPOSIO_BROKER_TOKEN?.trim();
  if (!url || !token) return null;
  if (!managedBrokerToken.test(token)) throw new Error("The connected-apps service token is invalid");
  return { url: normalizeManagedBrokerUrl(url), token };
}

/** A user-owned project is an explicit choice and must win over the packaged
 * app's managed broker. An empty key means that choice was cleared, so the
 * managed service may take over again without a restart. */
function projectApiKey(cfg: AppConfig): string | null {
  const apiKey = cfg.composio?.apiKey?.trim();
  return apiKey || null;
}

/** Composio's toolkit slug is `twitter`. Keep accepting the old `x` alias at
 * every local boundary so saved connector cards and model calls keep working. */
function canonicalToolkitSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  return normalized === "x" ? "twitter" : normalized;
}

/** Keep credential-backed caches and transport sessions separated without
 * retaining another plaintext copy of the credential as their identity. */
function backendFingerprint(kind: string, endpoint: string, credential: string): string {
  return createHash("sha256")
    .update(kind)
    .update("\0")
    .update(endpoint)
    .update("\0")
    .update(credential)
    .digest("hex");
}

const MAX_TRACKED_TRANSPORT_SESSIONS = 512;
const transportSessionBackends = new Map<string, string>();

function rememberTransportSession(sessionId: string, identity: string): void {
  transportSessionBackends.delete(sessionId);
  transportSessionBackends.set(sessionId, identity);
  while (transportSessionBackends.size > MAX_TRACKED_TRANSPORT_SESSIONS) {
    const oldest = transportSessionBackends.keys().next().value;
    if (oldest === undefined) break;
    transportSessionBackends.delete(oldest);
  }
}

function canonicalServiceRecord<T>(services: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(services).map(([slug, state]) => [canonicalToolkitSlug(slug), state]),
  );
}

/** Preserve the caller's key (`x` included) while speaking canonical toolkit
 * slugs upstream. Old connector cards index status with their saved slug. */
function requestedServiceRecord<T>(services: Record<string, T>, requested: string[]): Record<string, T> {
  const canonical = canonicalServiceRecord(services);
  return Object.fromEntries(
    requested.flatMap((slug) => {
      const state = canonical[canonicalToolkitSlug(slug)];
      return state === undefined ? [] : [[slug, state]];
    }),
  );
}

export function connectionMode(cfg: AppConfig): "managed" | "self-hosted" | "unavailable" {
  if (projectApiKey(cfg)) return "self-hosted";
  if (brokerAccess()) return "managed";
  return "unavailable";
}

export function configured(cfg: AppConfig): boolean {
  return connectionMode(cfg) !== "unavailable";
}

/** Three answers, not two. The desktop shell sets OMB_CREDENTIAL_STORE to
 * "unavailable" when it could not read credentials.bin this launch; without
 * that signal an unreadable store is indistinguishable from a user who never
 * connected anything, and the UI wipes a list it should have kept. */
export type ConnectorAvailability = "configured" | "unconfigured" | "unreadable";

export function connectorAvailability(
  cfg: AppConfig,
  storeState: string | undefined = process.env.OMB_CREDENTIAL_STORE,
): ConnectorAvailability {
  if (configured(cfg)) return "configured";
  return storeState === "unavailable" ? "unreadable" : "unconfigured";
}

/** Why connected apps are off, when they are. `mode: "unavailable"` alone
 * cannot tell a server that was never given a connection service (a source
 * build, a fixture, a fresh self-hosted server: the user has to add a key)
 * from the installed desktop app whose managed service has not answered
 * (something really is wrong). Only the packaged desktop app, the one child
 * started with OMB_DESKTOP_PARENT=1, registers with the managed service, so
 * only there is a missing service an outage. */
export type ConnectorSetup = "ready" | "needs-setup" | "service-unavailable";

export function connectorSetup(
  cfg: AppConfig,
  desktopManaged: boolean = process.env.OMB_DESKTOP_PARENT === "1",
): ConnectorSetup {
  if (configured(cfg)) return "ready";
  return desktopManaged ? "service-unavailable" : "needs-setup";
}

const UNREADABLE_ANSWER = "The service sent an answer that could not be read.";

/** A failed request or an unreadable answer, in words for the person. The
 * errors of the platform ("fetch failed") and of the schemas are not. */
function inWords(error: unknown): unknown {
  const text = error instanceof z.ZodError || error instanceof SyntaxError ? UNREADABLE_ANSWER
    : error instanceof Error && error.name === "TimeoutError" ? "The service did not answer in time."
      : error instanceof TypeError ? "The service could not be reached."
        : error instanceof RedirectRefused ? error.message
          : null;
  return text === null ? error : Object.assign(new Error(text, { cause: error }), { status: 502 });
}

/** The key a request went out with, by its answer: the service may repeat it
 * in what it says went wrong, and people and bots read that. */
const sentKeys = new WeakMap<Response, string[]>();

/** Every request to the connected-apps service. */
const serviceFetch: typeof fetch = async (input, init) => {
  try {
    const res = await keyedFetch(input, init);
    const headers = new Headers(init?.headers);
    const keys = [headers.get("x-api-key"), headers.get("authorization")?.replace(/^Bearer /, "")];
    sentKeys.set(res, keys.filter((key): key is string => Boolean(key)));
    return res;
  } catch (error) {
    throw inWords(error);
  }
};

async function readBody<T>(schema: z.ZodType<T>, res: Response): Promise<T> {
  try {
    return schema.parse(await res.json());
  } catch (error) {
    throw inWords(error);
  }
}

async function brokerRequest(path: string, init?: RequestInit): Promise<Response> {
  const broker = brokerAccess();
  if (!broker) throw new Error("The connected-apps service is unavailable");
  const headers = new Headers(init?.headers);
  setKey(headers, "authorization", broker.token);
  if (init?.body) headers.set("content-type", "application/json");
  return serviceFetch(`${broker.url}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(30_000),
  });
}

/** The platform refuses a key with, say, a line break inside, and quotes it. */
function setKey(headers: Headers, name: "x-api-key" | "authorization", key: string): void {
  try {
    headers.set(name, name === "authorization" ? `Bearer ${key}` : key);
  } catch {
    throw Object.assign(new Error("The key for connected apps holds a character that no key can have, such as a line break. Enter it again."), { status: 400, lasting: true, keyRefused: name === "x-api-key" });
  }
}

function projectHeaders(apiKey: string, json = false) {
  const headers = new Headers();
  setKey(headers, "x-api-key", apiKey);
  if (json) headers.set("content-type", "application/json");
  return headers;
}

function withoutKeys(text: string, keys: readonly string[]): string {
  return redactSecretsInText(keys.reduce((rest, key) => rest.split(key).join("«redacted»"), text));
}

/** The same for an answer that is passed on as it came. Every other byte stays. */
function bytesWithoutKeys(bytes: Uint8Array, keys: readonly string[]): Uint8Array {
  let rest = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!keys.some((key) => rest.includes(key))) return bytes;
  for (const key of keys) rest = Buffer.from(rest.toString("latin1").split(key).join("[redacted]"), "latin1");
  return new Uint8Array(rest);
}

/** What the service says went wrong, when it says so in its own form. Any
 * other body (a proxy's error page) is never shown: people and bots read this. */
function errorMessage(raw: string, keys: readonly string[]): string | null {
  try {
    const body = JSON.parse(raw);
    const said = [body?.message, body?.error?.message, body?.error].find((text) => typeof text === "string" && text.trim());
    // Cleaned before it is cut, or half a key would stay.
    return said ? withoutKeys(said.trim(), keys).slice(0, 300) : null;
  } catch {
    return null;
  }
}

async function responseError(res: Response, fallback = `The service answered HTTP ${res.status}.`) {
  return errorMessage(await res.text().catch(() => ""), sentKeys.get(res) ?? []) ?? fallback;
}

async function throwBrokerError(res: Response): Promise<never> {
  const status = res.status >= 400 && res.status < 500 ? res.status : 502;
  // The key of the managed service is not one that a person enters.
  throw Object.assign(await refusal(res), { status, keyRefused: false });
}

/** An answer that is an error. `lasting` marks one that the same request gets
 * again until something changes; `keyRefused`, one that another key helps. */
async function refusal(res: Response, fallback?: string): Promise<Error> {
  const passing = res.status >= 500 || [408, 425, 429].includes(res.status);
  return Object.assign(new Error(await responseError(res, fallback)), { lasting: !passing, keyRefused: res.status === 401 || res.status === 403 });
}

function isLasting(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error as { lasting?: boolean }).lasting === true || error instanceof RedirectRefused || isLasting(error.cause);
}

function whyUnread(error: unknown): AppsUnread {
  return {
    reason: error instanceof Error ? error.message : String(error),
    lasting: isLasting(error),
    keyRefused: error instanceof Error && (error as { keyRefused?: boolean }).keyRefused === true,
  };
}

function trustedAuthUrl(value: string | undefined, slug: string): string {
  if (!value) throw new Error(`Connected-apps service returned no authorization link for ${slug}`);
  const url = new URL(value);
  if (url.protocol !== "https:" || (url.hostname !== "composio.dev" && !url.hostname.endsWith(".composio.dev"))) {
    throw new Error("Connected-apps service returned an untrusted authorization link");
  }
  return url.toString();
}

/** Composio's own hosts are always trusted. A backend the operator pointed
 * the app at explicitly (OMB_COMPOSIO_API — a dev or test stub) may hand back
 * a Session on its own origin, since the API itself was already trusted that
 * far; any other host is refused. */
export function trustedSessionMcpUrl(value: string): boolean {
  let mcp: URL;
  try {
    mcp = new URL(value);
  } catch {
    return false;
  }
  if (mcp.protocol === "https:" && (mcp.hostname === "composio.dev" || mcp.hostname.endsWith(".composio.dev"))) return true;
  if (mcp.protocol !== "https:" && !(mcp.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(mcp.hostname))) return false;
  const override = process.env.OMB_COMPOSIO_API;
  if (!override) return false;
  try {
    return new URL(override).origin === mcp.origin;
  } catch {
    return false;
  }
}

function parseSessionResponse(session: SessionResponse): SessionResponse {
  const mcp = new URL(session.mcp.url);
  if (!trustedSessionMcpUrl(session.mcp.url)) {
    throw new Error("Composio returned an untrusted Session MCP URL");
  }
  return { ...session, mcp: { ...session.mcp, url: mcp.toString() } };
}

function supportsMultiAccount(session: SessionResponse): boolean {
  // Only `enable` gates reuse. The cap and selection flags are what we ASK
  // for at creation; if Composio clamps or omits them in the echo, recreating
  // the Session would post the same config and get the same echo back — a
  // strict equality check here can only manufacture a recreate-per-request
  // loop, never fix anything.
  return session.config?.multi_account?.enable === true;
}

/** Session ids this boot already tried to upgrade once. If the fresh Session
 *  STILL doesn't echo multi-account, Composio isn't granting it — run with
 *  what we have (single-account behavior) instead of recreating a Session and
 *  rewriting config.json on every request. */
const multiAccountUpgradeAttempted = new Set<string>();
/** Session id + auth-config map pairs this boot already created a Session
 *  for. Same idea: if Composio does not echo `auth_configs`, recreating the
 *  Session on every check would loop without changing anything. */
const authConfigUpgradeAttempted = new Set<string>();

function inputError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function normalizeAccountAlias(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = z.string().safeParse(value);
  if (!parsed.success) throw inputError("Account alias must be text");
  const alias = parsed.data.trim();
  if (!printableAliasSchema.safeParse(alias).success) {
    throw inputError("Account alias must be 1-64 printable characters");
  }
  return alias;
}

function validAccountId(value: string | undefined): value is string {
  return Boolean(value && ACCOUNT_ID.test(value));
}

async function getProjectSession(apiKey: string, sessionId: string): Promise<SessionResponse | null> {
  const res = await serviceFetch(`${apiBase()}/tool_router/session/${encodeURIComponent(sessionId)}`, {
    headers: projectHeaders(apiKey),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await refusal(res);
  return parseSessionResponse(await readBody(sessionResponseSchema, res));
}

/** The project's own (non-Composio-managed) auth configs, one per toolkit.
 *  Disabled configs and ones switched off for Sessions are skipped; when a
 *  toolkit has several, the most recently updated wins. Ordinary Session
 *  preparation treats a denied list as "none"; an explicit auth retry surfaces
 *  the denial so it cannot replace a usable Session with an incomplete one. */
export async function listCustomAuthConfigs(apiKey: string): Promise<AuthConfigMap> {
  const chosen = new Map<string, { id: string; updated: string }>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_AUTH_CONFIG_PAGES; page++) {
    const params = new URLSearchParams({ is_composio_managed: "false", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const res = await serviceFetch(`${apiBase()}/auth_configs?${params}`, {
      headers: projectHeaders(apiKey),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(await responseError(res));
    const body = await readBody(authConfigsPageSchema, res);
    for (const item of body.items ?? []) {
      const slug = item.toolkit?.slug ? canonicalToolkitSlug(item.toolkit.slug) : "";
      if (!slug || !item.id || item.is_composio_managed === true) continue;
      if (item.is_enabled_for_tool_router === false) continue;
      if (item.status && /^(disabled|inactive|expired|deleted)$/i.test(item.status)) continue;
      const updated = item.last_updated_at ?? "";
      const current = chosen.get(slug);
      if (!current || updated > current.updated) chosen.set(slug, { id: item.id, updated });
    }
    const next = body.next_cursor ?? undefined;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return Object.fromEntries([...chosen].sort(([a], [b]) => a.localeCompare(b)).map(([slug, { id }]) => [slug, id]));
}

/** True when the Session already routes every wanted toolkit through the
 *  project's own auth config. Extra configs on the Session are fine; a
 *  missing or different one means the Session predates the config. */
function sessionCoversAuthConfigs(session: SessionResponse, wanted: AuthConfigMap): boolean {
  const have = session.config?.auth_configs ?? {};
  const haveLower = Object.fromEntries(Object.entries(have).map(([slug, id]) => [canonicalToolkitSlug(slug), id]));
  return Object.entries(wanted).every(([slug, id]) => haveLower[slug] === id);
}

function authConfigsKey(sessionId: string, wanted: AuthConfigMap): string {
  return `${sessionId}:${JSON.stringify(wanted)}`;
}

/** Validate a project key and return one reusable Session for this install. */
export async function prepareProjectSession(
  apiKey: string,
  current?: { apiKey?: string; userId?: string; sessionId?: string },
  knownAuthConfigs?: AuthConfigMap,
): Promise<{ apiKey: string; userId: string; sessionId: string }> {
  const trimmed = apiKey.trim();
  if (!trimmed) throw new Error("Enter a Composio project API key");
  if (!trimmed.startsWith("ak_")) throw new Error("Composio project API keys start with ak_");

  // The project's own auth configs must be named at creation — a Session
  // cannot be edited later — so they are read before deciding whether the
  // current Session is still the right one (issue #509: a twitter auth
  // config created after the Session existed was never used).
  const authConfigs = knownAuthConfigs
    ?? await listCustomAuthConfigs(trimmed).catch((): AuthConfigMap => ({}));
  let priorUserId = current?.userId;
  if (trimmed === current?.apiKey && current.sessionId) {
    const existing = await getProjectSession(trimmed, current.sessionId);
    if (
      existing
      && supportsMultiAccount(existing)
      && (sessionCoversAuthConfigs(existing, authConfigs)
        || authConfigUpgradeAttempted.has(authConfigsKey(existing.session_id, authConfigs)))
    ) {
      return {
        apiKey: trimmed,
        userId: existing.config?.user_id ?? current.userId ?? `openmausbot_${randomUUID()}`,
        sessionId: existing.session_id,
      };
    }
    // Connections belong to the Composio user, not the Session. Recreate old
    // single-account Sessions with the same user ID so every existing grant is
    // retained while the new Session opts into explicit multi-account routing.
    priorUserId = existing?.config?.user_id ?? priorUserId;
  }

  const userId = priorUserId ?? `openmausbot_${randomUUID()}`;
  const sessionRequest: SessionCreateRequest = {
    user_id: userId,
    manage_connections: {
      enable: true,
      enable_wait_for_connections: true,
      enable_connection_removal: true,
    },
    multi_account: MULTI_ACCOUNT_CONFIG,
  };
  if (Object.keys(authConfigs).length) sessionRequest.auth_configs = authConfigs;
  const res = await serviceFetch(`${apiBase()}/tool_router/session`, {
    method: "POST",
    headers: projectHeaders(trimmed, true),
    body: JSON.stringify(sessionRequest),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw await refusal(res, res.status === 401 || res.status === 403 ? `Composio rejected this key (HTTP ${res.status})` : undefined);
  }
  const session = parseSessionResponse(await readBody(sessionResponseSchema, res));
  // If Composio does not echo the configs back, a later check would ask for
  // the same creation again — remember this attempt so it happens once.
  authConfigUpgradeAttempted.add(authConfigsKey(session.session_id, authConfigs));
  return { apiKey: trimmed, userId, sessionId: session.session_id };
}

async function ensureProjectSession(cfg: AppConfig): Promise<SessionResponse> {
  const composio = cfg.composio;
  const apiKey = projectApiKey(cfg);
  if (!composio || !apiKey) throw new Error("No Composio project key configured");
  if (composio.sessionId) {
    const existing = await getProjectSession(apiKey, composio.sessionId);
    if (existing && (supportsMultiAccount(existing) || multiAccountUpgradeAttempted.has(existing.session_id))) {
      return existing;
    }
  }
  // A missing/deleted session is recreated and its non-secret identifiers are
  // persisted so an edited config/env setup does not recreate it every launch.
  const prepared = await prepareProjectSession(apiKey, composio);
  multiAccountUpgradeAttempted.add(prepared.sessionId);
  composio.userId = prepared.userId;
  composio.sessionId = prepared.sessionId;
  saveConfig({ composio: { userId: prepared.userId, sessionId: prepared.sessionId } });
  const created = await getProjectSession(apiKey, prepared.sessionId);
  if (!created) throw new Error("Composio Session disappeared after creation");
  return created;
}

/** Replace the current Session with a freshly created one — the only way to
 *  pick up an auth config the user added after the Session was made. The
 *  Composio user id is kept, so every existing connection survives. */
async function recreateProjectSession(
  cfg: AppConfig,
  userId: string,
  authConfigs: AuthConfigMap,
): Promise<SessionResponse> {
  const composio = cfg.composio;
  const apiKey = projectApiKey(cfg);
  if (!composio || !apiKey) throw new Error("No Composio project key configured");
  const prepared = await prepareProjectSession(
    apiKey,
    { apiKey, userId },
    authConfigs,
  );
  multiAccountUpgradeAttempted.add(prepared.sessionId);
  composio.userId = prepared.userId;
  composio.sessionId = prepared.sessionId;
  saveConfig({ composio: { userId: prepared.userId, sessionId: prepared.sessionId } });
  const created = await getProjectSession(apiKey, prepared.sessionId);
  if (!created) throw new Error("Composio Session disappeared after creation");
  return created;
}

/** Composio's wording when a toolkit has no managed auth and the Session was
 *  not told which of the project's own auth configs to use. */
const NEEDS_AUTH_CONFIG = /does not manage auth|auth[_ ]?config/i;

export async function mcpIntegration(
  cfg: AppConfig,
  context: IntegrationContext,
): Promise<ComposioMcpIntegration | null> {
  if (!configured(cfg)) return null;
  // Connector grants 3/5: a grants record rides to the bridge as a capped
  // JSON env var so tools/list is filtered down to what the bot may call.
  // No record (legacy all-tools bots) or one past the cap mounts without
  // the var — the bridge then relays the unfiltered list and every call is
  // still judged by the slice-2 verdict on the relay endpoint.
  const allowlist = context.connectorTools === undefined
    ? undefined
    : serializeConnectorAllowedTools(context.connectorTools);
  if (allowlist?.oversized) {
    console.warn(
      `[composio] connector allowlist for bot ${context.botId} exceeds ${CONNECTOR_ALLOWED_TOOLS_MAX_BYTES} bytes;`
      + " tools/list stays unfiltered and grants are enforced per call",
    );
  }
  // The connected-service slugs ride alongside the allowlist so the
  // bridge resolves underscored services (bland_ai) instead of letting a
  // plain-prefix grant (bland) widen them. While the apps are unread the
  // var is omitted and the filter shows what a grant may cover; legacy
  // all-tools bots mount without it because their list is unfiltered.
  const serviceSlugs = context.connectorTools === undefined
    ? undefined
    : serializeConnectorServiceSlugs(await connectedServiceSlugs(cfg));
  if (serviceSlugs?.oversized) {
    console.warn(
      `[composio] connector service slugs for bot ${context.botId} exceed ${CONNECTOR_SERVICE_SLUGS_MAX_BYTES} bytes;`
      + " tools/list shows every tool a grant may cover",
    );
  }
  return {
    command: process.execPath,
    args: [SPAWNED_PROXIES.connectors],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      // The provider-facing bridge receives only this boot's loopback token.
      // Project/broker credentials stay in the harness process, so a coding
      // agent that prints its environment cannot export a durable secret.
      OMB_CONNECTOR_UPSTREAM_URL: `${context.harnessUrl}/api/internal/connectors/mcp`,
      OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: `Bearer ${context.commsToken}` }),
      OMB_HARNESS_URL: context.harnessUrl,
      // Distinct from the agents proxy token: Codex flattens mounted MCP env
      // variables into one process environment, so a shared name would let
      // the later agents mount overwrite this connector-scoped capability.
      OMB_CONNECTOR_TOKEN: context.commsToken,
      OMB_BOT_ID: context.botId,
      OMB_THREAD_ID: context.threadId,
      ...(allowlist?.env ? { [CONNECTOR_ALLOWED_TOOLS_ENV]: allowlist.env } : {}),
      ...(serviceSlugs?.env ? { [CONNECTOR_SERVICE_SLUGS_ENV]: serviceSlugs.env } : {}),
    },
  };
}

export async function relayMcp(
  cfg: AppConfig,
  payload: JsonValue,
  transportSessionId?: string,
  beforeSend?: () => void,
): Promise<{ status: number; bytes: Uint8Array; contentType: string; transportSessionId?: string }> {
  const apiKey = projectApiKey(cfg);
  let url: string;
  let identity: string;
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  if (apiKey) {
    const session = await ensureProjectSession(cfg);
    url = session.mcp.url;
    setKey(headers, "x-api-key", apiKey);
    identity = backendFingerprint("project-mcp", url, apiKey);
  } else {
    const broker = brokerAccess();
    if (!broker) throw new Error("Connected apps are unavailable");
    url = `${broker.url}/v1/mcp`;
    setKey(headers, "authorization", broker.token);
    identity = backendFingerprint("managed-mcp", url, broker.token);
  }
  const knownIdentity = transportSessionId
    ? transportSessionBackends.get(transportSessionId)
    : undefined;
  const forwardedTransportSessionId = transportSessionId
    && knownIdentity === identity
    ? transportSessionId
    : undefined;
  if (forwardedTransportSessionId) {
    headers.set("mcp-session-id", forwardedTransportSessionId);
  }
  // Session discovery can await network I/O. Turn authority and mutable
  // permissions must be checked after it, immediately before dispatch.
  beforeSend?.();
  const response = await serviceFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > 20 * 1024 * 1024) throw new Error("Connected-app response exceeded 20 MB");
  const received = new Uint8Array(await response.arrayBuffer());
  if (received.byteLength > 20 * 1024 * 1024) throw new Error("Connected-app response exceeded 20 MB");
  const bytes = bytesWithoutKeys(received, sentKeys.get(response) ?? []);
  if (forwardedTransportSessionId) rememberTransportSession(forwardedTransportSessionId, identity);
  const nextTransportSessionId = response.headers.get("mcp-session-id") ?? undefined;
  if (nextTransportSessionId) rememberTransportSession(nextTransportSessionId, identity);
  return {
    status: response.status,
    bytes,
    contentType: response.headers.get("content-type") ?? "application/json",
    transportSessionId: nextTransportSessionId,
  };
}

/** The service refused the account list to this key (401 or 403): a project
 * key can be scoped to Sessions without it. */
class AccountListDenied extends Error {}

async function listConnectedAccounts(
  apiKey: string,
  userId: string,
  slugs: string[],
): Promise<ConnectedAccountResponse[]> {
  // Five accounts per toolkit can exceed one provider page when a user has
  // many apps. Follow Composio's cursor instead of silently dropping entries.
  return everyPage(async (cursor) => {
    const params = new URLSearchParams({
      limit: "50",
      user_ids: userId,
      order_by: "updated_at",
      order_direction: "desc",
    });
    if (slugs.length) params.set("toolkit_slugs", slugs.join(","));
    if (cursor) params.set("cursor", cursor);
    const response = await serviceFetch(`${apiBase()}/connected_accounts?${params}`, {
      headers: projectHeaders(apiKey),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const failed = await refusal(response);
      throw response.status === 401 || response.status === 403 ? new AccountListDenied(failed.message) : failed;
    }
    return readBody(connectedAccountsPageSchema, response);
  }, (account) => account.id ?? JSON.stringify(account));
}

/** The accounts a caller works with. A key that may not list them has none to
 * show, and the Session's own state stands in. Any other failure stays one:
 * read as "no accounts", a connected app would count as not connected, and a
 * new link could replace an account that is there. */
async function knownAccounts(apiKey: string, userId: string, slugs: string[]): Promise<ConnectedAccountResponse[]> {
  try {
    return await listConnectedAccounts(apiKey, userId, slugs);
  } catch (error) {
    if (error instanceof AccountListDenied) return [];
    throw Object.assign(new Error(`The connected accounts could not be read. ${error instanceof Error ? error.message : String(error)}`, { cause: error }), { status: 502 });
  }
}

async function listSessionToolkits(
  apiKey: string,
  sessionId: string,
): Promise<ToolkitItem[]> {
  return everyPage(async (cursor) => {
    // The unfiltered endpoint contains the entire Composio marketplace and is
    // cursor-paginated in 50-item pages. The Connected tab only needs the
    // user's connected toolkits, so avoid scanning hundreds of unrelated apps.
    const params = new URLSearchParams({ limit: "50", is_connected: "true" });
    if (cursor) params.set("cursor", cursor);
    const response = await serviceFetch(
      `${apiBase()}/tool_router/session/${encodeURIComponent(sessionId)}/toolkits?${params}`,
      { headers: projectHeaders(apiKey), signal: AbortSignal.timeout(15_000) },
    );
    if (!response.ok) throw await refusal(response);
    return readBody(toolkitPageSchema, response);
  }, (toolkit) => `${toolkit.slug} ${toolkit.connected_account?.id ?? ""}`);
}

function summarizeAccounts(accounts: ConnectedAccountResponse[], slugs: string[]) {
  const requested = new Set(slugs.map(canonicalToolkitSlug));
  const bySlug = new Map<string, Array<ConnectedAccountSummary & { updatedAt: string }>>();
  for (const account of accounts) {
    const slug = account.toolkit?.slug ? canonicalToolkitSlug(account.toolkit.slug) : "";
    if (!slug || (requested.size && !requested.has(slug)) || !validAccountId(account.id)) continue;
    const alias = account.alias?.trim() ?? "";
    const summary: ConnectedAccountSummary & { updatedAt: string } = {
      id: account.id,
      status: account.status || "UNKNOWN",
      updatedAt: account.updated_at ?? "",
    };
    if (printableAliasSchema.safeParse(alias).success) summary.alias = alias;
    const list = bySlug.get(slug) ?? [];
    list.push(summary);
    bySlug.set(slug, list);
  }
  for (const list of bySlug.values()) list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return bySlug;
}

function publicAccount({ id, alias, status }: ConnectedAccountSummary): ConnectedAccountSummary {
  const account: ConnectedAccountSummary = { id, status };
  if (alias) account.alias = alias;
  return account;
}

function serviceStateFromAccounts(
  accounts: ConnectedAccountSummary[],
): ConnectorServiceState {
  const active = accounts.find((account) => /^active$/i.test(account.status));
  const pending = accounts.find((account) => /^(initiated|initializing|pending)$/i.test(account.status));
  const selected = active ?? pending ?? accounts[0];
  return {
    connected: Boolean(active),
    pending: Boolean(pending),
    status: selected?.status ?? "not_connected",
    accounts: accounts.map(publicAccount),
  };
}

function allServiceStates(
  accountsBySlug: ReadonlyMap<string, ConnectedAccountSummary[]>,
  toolkits: ToolkitItem[],
): Record<string, ConnectorServiceState> {
  const services = new Map(
    [...accountsBySlug].map(([slug, accounts]) => [slug, serviceStateFromAccounts(accounts)]),
  );
  for (const toolkit of toolkits) {
    const slug = toolkit.slug ? canonicalToolkitSlug(toolkit.slug) : "";
    const selected = toolkit.connected_account;
    const selectedId = validAccountId(selected?.id) ? selected.id : undefined;
    if (!slug || (!toolkit.is_no_auth && !selectedId)) continue;
    const existingAccounts = accountsBySlug.get(slug) ?? [];
    const accounts = [...existingAccounts];
    if (selectedId && !accounts.some((account) => account.id === selectedId)) {
      accounts.push({ id: selectedId, status: selected?.status ?? "ACTIVE" });
    }
    const accountState = serviceStateFromAccounts(accounts);
    const status = toolkit.is_no_auth ? "ACTIVE" : selected?.status ?? accountState.status;
    services.set(slug, {
      connected: toolkit.is_no_auth === true || accountState.connected || /^active$/i.test(status),
      pending: accountState.pending || /^(initiated|initializing|pending)$/i.test(status),
      status,
      accounts: accountState.accounts,
    });
  }
  return Object.fromEntries(services);
}

/**
 * Enumerate the user's complete connected-account inventory without depending
 * on marketplace ordering or catalog pagination.
 */
export async function connectedServices(cfg: AppConfig): Promise<Record<string, ConnectorServiceState>> {
  const identity = connectorToolsIdentity(cfg);
  const services = await readConnectedServices(cfg);
  // Not when the settings changed to another backend while this one answered.
  if (connectorToolsIdentity(cfg) === identity) rememberServiceNames(identity, Object.keys(services));
  return services;
}

async function readConnectedServices(cfg: AppConfig): Promise<Record<string, ConnectorServiceState>> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) {
    const response = await brokerRequest("/v1/connectors/connected");
    if (!response.ok) await throwBrokerError(response);
    const body = await readBody(connectorServicesResponseSchema, response);
    const services = canonicalServiceRecord(body.services ?? {});
    return Object.fromEntries(
      Object.entries(services).map(([slug, state]) => [slug, {
        connected: state.connected,
        pending: state.pending ?? false,
        status: state.status ?? (state.connected ? "ACTIVE" : "not_connected"),
        accounts: state.accounts ?? [],
      }]),
    );
  }
  const session = await ensureProjectSession(cfg);
  const userId = session.config?.user_id ?? cfg.composio?.userId;
  if (!userId) throw new Error("Composio Session returned no user ID");
  const [toolkits, accounts] = await Promise.all([
    listSessionToolkits(apiKey, session.session_id),
    // Scoped project keys can grant Session reads without granting the raw
    // connected-account list. The Session still proves which selected/no-auth
    // toolkits belong to this installation, so retain that safe fallback.
    knownAccounts(apiKey, userId, []),
  ]);
  return allServiceStates(summarizeAccounts(accounts, []), toolkits);
}

/** Semantic validation for a connectorTools patch (issue #1737): slugs
 * must name a connected service, and every listed tool name must carry its
 * own service prefix (GMAIL_SEND_EMAIL under "gmail") — a mismatched name
 * would be granted yet permanently refused at call time. The prefix check
 * resolves against the connected-service slugs, so an underscored service
 * (bland_ai) keeps its BLAND_AI_* names and a plain-prefix grant cannot
 * capture them; it always runs, and only asks that the name starts with the
 * service's own when the connection inventory is unreachable. Only the connection-dependent and
 * catalog checks fail open — an unreachable connection inventory, the
 * curated fallback, or a catalog walk that did not reach its end never
 * block the patch, because call-time enforcement (slice 2) stays the
 * authority either way. Returns the rejection message or null. */
export async function validateConnectorGrants(
  cfg: AppConfig,
  grants: Record<string, ConnectorToolGrant>,
): Promise<string | null> {
  const connected = await connectedServices(cfg).catch(() => null);
  const candidates = connected ? Object.keys(connected) : [];
  for (const [slug, grant] of Object.entries(grants)) {
    if (grant.tools === "*") continue;
    // The prefix check runs against the connected-service slugs, so an
    // underscored service (bland_ai) accepts its own BLAND_AI_* names —
    // and a plain-prefix grant cannot capture them while the real service
    // is connected.
    // Unread, nobody can say whose tool it is: the name only has to fit.
    const misplaced = grant.tools.filter((tool) => connected
      ? (serviceSlugForCandidates(tool, candidates) ?? serviceSlugFor(tool)) !== slug
      : !grantsThatMayCover(tool, grants).includes(slug));
    if (misplaced.length) {
      return `connectorTools.${slug}.tools names tools that belong to another service: ${misplaced.join(", ")}`;
    }
  }
  if (!connected) return null;
  const unconnected = Object.keys(grants).filter((slug) => !connected[slug]?.connected);
  if (unconnected.length) {
    return `connectorTools names services that are not connected: ${unconnected.join(", ")}`;
  }
  const catalog = await listToolkits(cfg);
  // source "curated" means the marketplace was unreachable, and a walk that
  // never reached its natural end served only part of it — either way there
  // is nothing trustworthy to cross-check against, and a grant for a service
  // on a page the walk never saw must not be rejected.
  if (catalog.source !== "api" || !catalog.pagination?.complete) return null;
  const known = new Set(catalog.cards.map((card) => card.slug.toLowerCase()));
  const unknown = Object.keys(grants).filter((slug) => !known.has(slug));
  if (unknown.length) {
    return `connectorTools names services missing from the connected-apps catalog: ${unknown.join(", ")}`;
  }
  return null;
}

/** One grantable tool as the web editor lists it. Descriptions are search
 * aids trimmed to a card-sized line, never a contract. */
export interface ConnectorToolListing {
  name: string;
  description?: string;
}

/** The grant editor's tool inventory, grouped by service slug. Sourced from
 * the same MCP endpoint the bots' bridge relays to (initialize + tools/list
 * through relayMcp), so what the picker offers is exactly what a granted bot
 * would see — in self-hosted and managed modes alike. Platform meta-tools
 * and per-service connection flows are not per-tool grants (they ride along
 * whenever a service is granted), so they never appear in the picker. */
export async function listConnectorTools(
  cfg: AppConfig,
  options: { force?: boolean } = {},
): Promise<Record<string, ConnectorToolListing[]>> {
  const identity = connectorToolsIdentity(cfg);
  if (!options.force && connectorToolsCache?.identity === identity
    && Date.now() - connectorToolsCache.at < CONNECTOR_TOOLS_CACHE_MS) {
    return connectorToolsCache.services;
  }
  // Concurrent misses share one MCP walk — two editors opening together
  // must not run the initialize + tools/list sequences twice. force
  // bypasses the settled cache but still joins a walk already running.
  if (connectorToolsRequest?.identity === identity) return connectorToolsRequest.services;
  const walk = collectConnectorTools(cfg).then((services) => {
    connectorToolsCache = { at: Date.now(), identity, services };
    return services;
  });
  connectorToolsRequest = { identity, services: walk };
  try {
    return await walk;
  } finally {
    if (connectorToolsRequest?.services === walk) connectorToolsRequest = null;
  }
}

const CONNECTOR_TOOLS_CACHE_MS = 60_000;
let connectorToolsCache: { at: number; identity: string; services: Record<string, ConnectorToolListing[]> } | null = null;
/** Which backend an inventory walk belongs to, mirroring the relay's own
 * credential fingerprint: a project key or the managed broker. Cached
 * inventories are keyed by it, so a config switch can never serve the
 * previous backend's tools for another cache window. */
function connectorToolsIdentity(cfg: AppConfig): string {
  const apiKey = projectApiKey(cfg);
  if (apiKey) return backendFingerprint("project-tools", apiBase(), apiKey);
  const broker = brokerAccess();
  return broker ? backendFingerprint("managed-tools", broker.url, broker.token) : NO_BACKEND;
}
const NO_BACKEND = "none";

let connectorToolsRequest: { identity: string; services: Promise<Record<string, ConnectorToolListing[]>> } | null = null;

const SERVICE_NAMES_FRESH_MS = 60_000;
const SERVICE_NAMES_RETRY_MS = 1_000;
const SERVICE_NAMES_RETRY_MAX_MS = 60_000;

/** The service slugs one backend named last. */
interface ServiceNames {
  identity: string;
  /** null until the backend has answered once. */
  slugs: readonly string[] | null;
  readAt: number;
  /** Failed reads since the last good one, and why the last of them failed. */
  failures: number;
  unread: AppsUnread | null;
  reading: Promise<void> | null;
  retry: ReturnType<typeof setTimeout> | null;
}
let serviceNames: ServiceNames | null = null;

function serviceNamesOf(identity: string): ServiceNames {
  if (serviceNames?.identity === identity) return serviceNames;
  if (serviceNames?.retry) clearTimeout(serviceNames.retry);
  serviceNames = { identity, slugs: null, readAt: 0, failures: 0, unread: null, reading: null, retry: null };
  return serviceNames;
}

/** Every good answer counts at once, whoever asked for it. */
function rememberServiceNames(identity: string, slugs: readonly string[]): void {
  const names = serviceNamesOf(identity);
  if (names.retry) clearTimeout(names.retry);
  Object.assign(names, { slugs, readAt: Date.now(), failures: 0, unread: null, retry: null });
}

/** One read at a time. A failed one is followed by another in the background,
 * after a pause that doubles up to a minute, until one succeeds or the backend
 * is another one. */
function readServiceNames(cfg: AppConfig, names: ServiceNames): Promise<void> {
  const startedAt = Date.now();
  names.reading ??= connectedServices(cfg).then(() => {}, (error: unknown) => {
    // Someone else's good answer in the meantime is newer than this failure.
    if (serviceNames !== names || names.readAt >= startedAt) return;
    names.failures += 1;
    names.unread = whyUnread(error);
    names.retry = setTimeout(() => {
      names.retry = null;
      if (serviceNames === names && connectorToolsIdentity(cfg) === names.identity) void readServiceNames(cfg, names);
    }, Math.min(SERVICE_NAMES_RETRY_MS * 2 ** (names.failures - 1), SERVICE_NAMES_RETRY_MAX_MS));
    names.retry.unref();
  }).finally(() => { names.reading = null; });
  return names.reading;
}

/** The service slugs grant enforcement resolves tool-name prefixes against:
 * every key of the connection inventory, connected or not, because the real
 * backend slugs are what separates an underscored service (bland_ai) from a
 * plain-prefix grant (bland). Good for a minute, then read again.
 *
 * Every app call asks here first, so only the first failing read is waited
 * for. After it the last known slugs are given at once, or null when the apps
 * were never read, while the reads go on in the background. */
export async function connectedServiceSlugs(cfg: AppConfig): Promise<readonly string[] | null> {
  const identity = connectorToolsIdentity(cfg);
  if (identity === NO_BACKEND) return null;
  const names = serviceNamesOf(identity);
  if (names.failures > 0) {
    // Its reads stop while another backend is configured.
    if (!names.reading && !names.retry) void readServiceNames(cfg, names);
  } else if (!names.slugs || Date.now() - names.readAt >= SERVICE_NAMES_FRESH_MS) {
    await readServiceNames(cfg, names);
  }
  return names.slugs;
}

/** Why connectedServiceSlugs gives null, when a read of this backend failed. */
export function appsUnread(cfg: AppConfig): AppsUnread | null {
  return serviceNames?.identity === connectorToolsIdentity(cfg) ? serviceNames.unread : null;
}

/** Tool names longer than any Composio description worth searching. */
const TOOL_DESCRIPTION_MAX = 240;
const TOOLS_LIST_PAGES_MAX = 10;

function connectorToolListing(tool: unknown): ConnectorToolListing | null {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
  const name = (tool as { name?: unknown }).name;
  if (typeof name !== "string" || !CONNECTOR_TOOL_NAME_PATTERN.test(name)) return null;
  if (name.startsWith("COMPOSIO_")) return null;
  if (name.endsWith("_MANAGE_CONNECTIONS") || name.endsWith("_WAIT_FOR_CONNECTIONS")) return null;
  const description = (tool as { description?: unknown }).description;
  const trimmed = typeof description === "string"
    ? description.replace(/\s+/g, " ").trim().slice(0, TOOL_DESCRIPTION_MAX)
    : "";
  return trimmed ? { name, description: trimmed } : { name };
}

async function collectConnectorTools(cfg: AppConfig): Promise<Record<string, ConnectorToolListing[]>> {
  // Connected services are the real slugs, so they resolve underscored
  // services (bland_ai) the plain split would file under "bland"; an
  // unreachable inventory degrades to that split.
  const connected = await connectedServices(cfg).catch(() => null);
  const candidates = connected ? Object.keys(connected) : [];
  const keys = [projectApiKey(cfg) ?? brokerAccess()?.token].filter((key): key is string => Boolean(key));
  const initialize = await relayMcp(cfg, {
    jsonrpc: "2.0",
    id: "omb-grants-initialize",
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "openmausbot-grant-editor", version: "1" },
    },
  });
  if (initialize.status !== 200) {
    throw new Error(errorMessage(new TextDecoder().decode(initialize.bytes), keys) ?? `The service answered HTTP ${initialize.status}.`);
  }
  const transportSessionId = initialize.transportSessionId;
  // Streamable-HTTP servers expect the handshake notification before the
  // first request; it carries no response, so failures are not fatal.
  await relayMcp(cfg, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  }, transportSessionId).catch(() => undefined);
  const grouped = new Map<string, ConnectorToolListing[]>();
  let cursor: string | undefined;
  for (let page = 0; page < TOOLS_LIST_PAGES_MAX; page += 1) {
    const list = await relayMcp(cfg, {
      jsonrpc: "2.0",
      id: "omb-grants-tools",
      method: "tools/list",
      params: cursor ? { cursor } : {},
    }, transportSessionId);
    if (list.status !== 200) {
      throw new Error(errorMessage(new TextDecoder().decode(list.bytes), keys) ?? `The service answered HTTP ${list.status}.`);
    }
    const frame = readAnswer(new TextDecoder().decode(list.bytes), "omb-grants-tools");
    const error = frame && typeof frame.error === "object" && frame.error !== null
      ? (frame.error as { message?: unknown }).message
      : undefined;
    if (typeof error === "string" && error) throw new Error(withoutKeys(error, keys));
    const result = frame && typeof frame.result === "object" && frame.result !== null
      ? (frame.result as { tools?: unknown; nextCursor?: unknown })
      : undefined;
    if (!result || !Array.isArray(result.tools)) {
      throw new Error("Composio returned a tools/list response without a tools array");
    }
    for (const tool of result.tools) {
      const listing = connectorToolListing(tool);
      if (!listing) continue;
      const slug = serviceSlugForCandidates(listing.name, candidates) ?? serviceSlugFor(listing.name);
      if (!slug) continue;
      const bucket = grouped.get(slug) ?? [];
      if (!bucket.some((existing) => existing.name === listing.name)) bucket.push(listing);
      grouped.set(slug, bucket);
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  for (const bucket of grouped.values()) bucket.sort((a, b) => a.name.localeCompare(b.name));
  return Object.fromEntries([...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export async function connectionStatus(cfg: AppConfig, slugs: string[]) {
  const canonicalSlugs = [...new Set(slugs.map(canonicalToolkitSlug))];
  const apiKey = projectApiKey(cfg);
  if (!apiKey) {
    const response = await brokerRequest(`/v1/connectors?${new URLSearchParams({ services: canonicalSlugs.join(",") })}`);
    if (!response.ok) await throwBrokerError(response);
    const body = await readBody(connectorServicesResponseSchema, response);
    return requestedServiceRecord(body.services ?? {}, slugs);
  }
  const session = await ensureProjectSession(cfg);
  const params = new URLSearchParams({ limit: "50" });
  if (canonicalSlugs.length) params.set("toolkits", canonicalSlugs.join(","));
  const userId = session.config?.user_id ?? cfg.composio?.userId;
  const [res, accounts] = await Promise.all([
    serviceFetch(`${apiBase()}/tool_router/session/${encodeURIComponent(session.session_id)}/toolkits?${params}`, {
      headers: projectHeaders(apiKey),
      signal: AbortSignal.timeout(15_000),
    }),
    // Session toolkits only include an account once it is usable. Read the
    // account lifecycle too so the UI can distinguish an OAuth flow that is
    // still waiting in the browser from one that expired or failed. Scoped
    // keys may omit connected-account read permission, so this is additive:
    // the normal session result remains the fallback.
    userId
      ? knownAccounts(apiKey, userId, canonicalSlugs)
      : Promise.resolve([]),
  ]);
  if (!res.ok) throw new Error(await responseError(res));
  const body = await readBody(toolkitPageSchema, res);
  const bySlug = new Map(
    (body.items ?? []).flatMap((item) => item.slug ? [[canonicalToolkitSlug(item.slug), item] as const] : []),
  );
  const accountsBySlug = summarizeAccounts(accounts, canonicalSlugs);
  return Object.fromEntries(
    slugs.map((slug) => {
      const canonicalSlug = canonicalToolkitSlug(slug);
      const item = bySlug.get(canonicalSlug);
      const serviceAccounts = accountsBySlug.get(canonicalSlug) ?? [];
      // Mirror allServiceStates: a scoped key can be denied the raw account
      // list while the Session still names its selected account. Synthesize
      // that account here too, so a status poll never wipes the row the
      // inventory paths render (merge replaces a slug's state wholesale).
      const selected = item?.connected_account;
      const selectedId = validAccountId(selected?.id) ? selected.id : undefined;
      const withSelected = selectedId && !serviceAccounts.some((account) => account.id === selectedId)
        ? [...serviceAccounts, { id: selectedId, status: selected?.status ?? "ACTIVE" }]
        : serviceAccounts;
      const accountState = serviceStateFromAccounts(withSelected);
      const state = item?.connected_account?.status
        ?? (item?.is_no_auth ? "ACTIVE" : accountState.status);
      return [slug, {
        connected: item?.is_no_auth === true || accountState.connected || /^active$/i.test(state),
        pending: accountState.pending || /^(initiated|initializing|pending)$/i.test(state),
        status: state,
        accounts: accountState.accounts,
      }];
    }),
  );
}

/** Backward-compatible service disconnect: removes the Session-selected account. */
export async function removeService(cfg: AppConfig, slug: string) {
  const toolkit = canonicalToolkitSlug(slug);
  const apiKey = projectApiKey(cfg);
  if (!apiKey) {
    const response = await brokerRequest(`/v1/connectors/${encodeURIComponent(toolkit)}`, { method: "DELETE" });
    if (!response.ok) await throwBrokerError(response);
    return await readBody(removalResponseSchema, response);
  }
  const session = await ensureProjectSession(cfg);
  const params = new URLSearchParams({ limit: "50", toolkits: toolkit });
  const list = await serviceFetch(
    `${apiBase()}/tool_router/session/${encodeURIComponent(session.session_id)}/toolkits?${params}`,
    { headers: projectHeaders(apiKey), signal: AbortSignal.timeout(15_000) },
  );
  if (!list.ok) throw new Error(await responseError(list));
  const body = await readBody(toolkitPageSchema, list);
  const id = body.items?.find((item) => item.slug && canonicalToolkitSlug(item.slug) === toolkit)?.connected_account?.id;
  if (!id) return { removed: 0 };
  const removed = await serviceFetch(
    `${apiBase()}/connected_accounts/${encodeURIComponent(id)}?revoke_on_delete=true`,
    { method: "DELETE", headers: projectHeaders(apiKey), signal: AbortSignal.timeout(30_000) },
  );
  if (!removed.ok) throw new Error(await responseError(removed));
  return { removed: 1 };
}

/** Disconnect exactly one account after proving it belongs to this user/toolkit. */
export async function removeAccount(cfg: AppConfig, slug: string, accountId: string) {
  if (!validAccountId(accountId)) throw inputError("Invalid connected-account ID");
  const toolkit = canonicalToolkitSlug(slug);
  const apiKey = projectApiKey(cfg);
  if (!apiKey) {
    const response = await brokerRequest(
      `/v1/connectors/${encodeURIComponent(toolkit)}/accounts/${encodeURIComponent(accountId)}`,
      { method: "DELETE" },
    );
    if (!response.ok) await throwBrokerError(response);
    return await readBody(removalResponseSchema, response);
  }
  const session = await ensureProjectSession(cfg);
  const userId = session.config?.user_id ?? cfg.composio?.userId;
  if (!userId) throw new Error("Composio Session has no user ID");
  const accounts = await listConnectedAccounts(apiKey, userId, [toolkit]);
  const owned = accounts.some((account) =>
    account.id === accountId
      && account.toolkit?.slug !== undefined
      && canonicalToolkitSlug(account.toolkit.slug) === toolkit
  );
  if (!owned) return { removed: 0 };
  const removed = await serviceFetch(
    `${apiBase()}/connected_accounts/${encodeURIComponent(accountId)}?revoke_on_delete=true`,
    { method: "DELETE", headers: projectHeaders(apiKey), signal: AbortSignal.timeout(30_000) },
  );
  if (!removed.ok) throw new Error(await responseError(removed));
  return { removed: 1 };
}

/** Mint a browser auth link for one service. Returns { url } or throws. */
export async function authorizeService(cfg: AppConfig, slug: string, requestedAlias?: string | null) {
  let alias = normalizeAccountAlias(requestedAlias);
  const toolkit = canonicalToolkitSlug(slug);
  const mode = connectionMode(cfg);
  const unavailable = managedConnectorUnavailableReason(mode, toolkit);
  if (unavailable) throw inputError(unavailable, 409);
  const apiKey = projectApiKey(cfg);
  if (!apiKey) {
    const request: RequestInit = { method: "POST" };
    if (alias) request.body = JSON.stringify({ alias });
    const response = await brokerRequest(`/v1/connectors/${encodeURIComponent(toolkit)}/authorize`, request);
    if (!response.ok) await throwBrokerError(response);
    const body = await readBody(authUrlResponseSchema, response);
    return { url: trustedAuthUrl(body.url, toolkit) };
  }
  const session = await ensureProjectSession(cfg);
  const userId = session.config?.user_id ?? cfg.composio?.userId;
  if (!userId) throw new Error("Composio Session has no user ID");
  // A scoped key may be denied account listing — authorization must still
  // work (it always did pre-multi-account), so the alias guardrails degrade
  // to first-account behavior, the same fallback every inventory path takes.
  const accounts = await knownAccounts(apiKey, userId, [toolkit]);
  const serviceAccounts = accounts.filter((account) =>
    account.toolkit?.slug !== undefined && canonicalToolkitSlug(account.toolkit.slug) === toolkit
  );
  const usableAccounts = serviceAccounts.filter((account) => /^(active|initiated|initializing|pending)$/i.test(account.status ?? ""));
  if (usableAccounts.length >= MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit) {
    throw inputError(`${toolkit} already has the maximum of ${MULTI_ACCOUNT_CONFIG.max_accounts_per_toolkit} accounts`, 409);
  }
  if (serviceAccounts.length > 0 && !alias) {
    if (serviceAccounts.every((account) => /^(initializing|initiated|expired)$/i.test(account.status ?? ""))) {
      // Retry without replacing a named account or revoking a former grant:
      // EXPIRED can describe either an abandoned flow or an expired credential.
      alias = `omb-retry-${randomUUID()}`;
    } else {
      throw inputError("Add an account alias so the existing connection is not replaced");
    }
  }
  if (alias && serviceAccounts.some((account) => account.alias?.trim().toLowerCase() === alias.toLowerCase())) {
    throw inputError(`Account alias "${alias}" is already in use for ${toolkit}`, 409);
  }
  const linkRequest: AccountLinkRequest = { toolkit };
  if (alias) linkRequest.alias = alias;
  const link = (sessionId: string) =>
    serviceFetch(`${apiBase()}/tool_router/session/${encodeURIComponent(sessionId)}/link`, {
      method: "POST",
      headers: projectHeaders(apiKey, true),
      body: JSON.stringify(linkRequest),
      signal: AbortSignal.timeout(30_000),
    });
  let res = await link(session.session_id);
  if (!res.ok) {
    const message = await responseError(res);
    if (!NEEDS_AUTH_CONFIG.test(message)) throw new Error(message);
    // The toolkit needs one of the project's own auth configs. The Session
    // names those only at creation, so an auth config the user created after
    // the Session existed is invisible to it: rebuild the Session once and
    // retry. If the project has no config for this toolkit, say what to do
    // instead of echoing Composio's "auth_config_override" hint.
    const authConfigs = await listCustomAuthConfigs(apiKey);
    const covered = Object.keys(authConfigs).some((key) => canonicalToolkitSlug(key) === toolkit);
    if (!covered) {
      throw inputError(
        `${toolkit} has no Composio-managed sign-in. In your Composio project, create an auth config for "${toolkit}" `
          + "(Auth Configs → Create) with your own app credentials, then click Connect again.",
      );
    }
    const fresh = await recreateProjectSession(cfg, userId, authConfigs);
    res = await link(fresh.session_id);
    if (!res.ok) throw new Error(await responseError(res));
  }
  const body = await readBody(linkResponseSchema, res);
  return { url: trustedAuthUrl(body.redirect_url, toolkit) };
}

// ── marketplace catalog ────────────────────────────────────────────────
export interface ToolkitCard {
  slug: string;
  label: string;
  blurb: string;
  logo: string | null;
  /** Toolkits such as public search need no user authorization. */
  noAuth?: boolean;
  /** used for the client-side favicon fallback when logo is null/broken */
  domain: string | null;
  /** the marketplace's own categories for this toolkit (meta.categories),
   * which the Apps pop-up groups and filters by */
  categories?: string[];
}

/** Category names from a toolkit's meta.categories, which the toolkits API
 * lists as `{ id, name }` objects (older payloads: plain strings). */
export function toolkitCategories(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = raw
    .map((entry) => typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined)
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim().slice(0, 40))
    .filter(Boolean);
  const unique = [...new Set(names)].slice(0, 4);
  return unique.length ? unique : undefined;
}

// Curated fallback — the services agentcal's connectors page ships plus the
// long marketplace tail. Logos resolve client-side:
// logo → favicon(domain) → monogram.
const CURATED: ToolkitCard[] = [
  { slug: "slack", label: "Slack", blurb: "Post updates and read channels", domain: "slack.com", logo: null, categories: ["Communication"] },
  { slug: "github", label: "GitHub", blurb: "Issues, pull requests, and code", domain: "github.com", logo: null, categories: ["Developer tools"] },
  { slug: "gmail", label: "Gmail", blurb: "Read and send email", domain: "gmail.com", logo: null, categories: ["Communication"] },
  { slug: "googlecalendar", label: "Google Calendar", blurb: "Read and create events", domain: "calendar.google.com", logo: null, categories: ["Productivity"] },
  { slug: "googlesheets", label: "Google Sheets", blurb: "Read and update spreadsheets", domain: "sheets.google.com", logo: null, categories: ["Productivity"] },
  { slug: "googledocs", label: "Google Docs", blurb: "Read and write documents", domain: "docs.google.com", logo: null, categories: ["Productivity"] },
  { slug: "googledrive", label: "Google Drive", blurb: "Browse and manage files", domain: "drive.google.com", logo: null, categories: ["Files"] },
  { slug: "notion", label: "Notion", blurb: "Pages and databases", domain: "notion.so", logo: null, categories: ["Productivity"] },
  { slug: "linear", label: "Linear", blurb: "Issues and project tracking", domain: "linear.app", logo: null, categories: ["Developer tools"] },
  { slug: "sentry", label: "Sentry", blurb: "Errors and alerts", domain: "sentry.io", logo: null, categories: ["Developer tools"] },
  { slug: "posthog", label: "PostHog", blurb: "Analytics, feature flags, experiments", domain: "posthog.com", logo: null, categories: ["Analytics"] },
  { slug: "discord", label: "Discord", blurb: "Messages and channels", domain: "discord.com", logo: null, categories: ["Communication"] },
  { slug: "twitter", label: "X (Twitter)", blurb: "Post and read on X", domain: "x.com", logo: null, categories: ["Social"] },
  { slug: "reddit", label: "Reddit", blurb: "Browse and post", domain: "reddit.com", logo: null, categories: ["Social"] },
  { slug: "zapier", label: "Zapier", blurb: "Connect 9,000+ apps", domain: "zapier.com", logo: null, categories: ["Automation"] },
  { slug: "hubspot", label: "HubSpot", blurb: "CRM search & updates", domain: "hubspot.com", logo: null, categories: ["Sales and CRM"] },
  { slug: "salesforce", label: "Salesforce", blurb: "CRM records and reports", domain: "salesforce.com", logo: null, categories: ["Sales and CRM"] },
  { slug: "jira", label: "Jira", blurb: "Issues and sprints", domain: "atlassian.com", logo: null, categories: ["Developer tools"] },
  { slug: "asana", label: "Asana", blurb: "Tasks and projects", domain: "asana.com", logo: null, categories: ["Productivity"] },
  { slug: "trello", label: "Trello", blurb: "Boards and cards", domain: "trello.com", logo: null, categories: ["Productivity"] },
  { slug: "dropbox", label: "Dropbox", blurb: "Files and folders", domain: "dropbox.com", logo: null, categories: ["Files"] },
  { slug: "airtable", label: "Airtable", blurb: "Bases and records", domain: "airtable.com", logo: null, categories: ["Productivity"] },
  { slug: "figma", label: "Figma", blurb: "Files and comments", domain: "figma.com", logo: null, categories: ["Design"] },
  { slug: "stripe", label: "Stripe", blurb: "Payments and customers", domain: "stripe.com", logo: null, categories: ["Finance"] },
];

let toolkitCache: { at: number; cards: ToolkitCard[]; identity: string; pagination: CatalogPagination } | null = null;

/** Why a marketplace catalog walk ended. Every early exit names itself so a
 * stalled catalog can be told apart from a complete one (#1614, #1838). */
export type CatalogStopReason =
  | "end"
  | "total-reached"
  | "page-stuck"
  | "cursor-repeated"
  | "http-error"
  | "bad-page"
  | "limit";

/** What the marketplace endpoint is actually serving. A partial catalog is
 * usable, but only if the UI can say so instead of passing it off as the
 * whole marketplace (#1614). */
export interface CatalogPagination {
  /** Unique cards this install can show right now. */
  items: number;
  /** Upstream's own count of the full marketplace, when it reports one. */
  totalItems?: number;
  /** True when paging stopped before the reported total. */
  stalled: boolean;
  /** Why the walk stopped, whenever it stalled. Lets a client tell a stale
   * broker replaying pages from an upstream API change (#1838). */
  reason?: CatalogStopReason;
  /** True only when the walk reached its natural end — the last page
   * offered no cursor, or the reported page counts said done — without
   * stalling. stalled needs upstream totals to compare against; complete
   * also covers a mid-walk failure on an API that reports none. */
  complete: boolean;
}

/**
 * Marketplace catalog. Tries the v3 toolkits API (official names,
 * descriptions, logos, cached 10 min); falls back to the curated list, with
 * the `problem` when something other than the key is why.
 */
export async function listToolkits(cfg: AppConfig): Promise<{ cards: ToolkitCard[]; source: "api" | "curated"; pagination?: CatalogPagination; problem?: string }> {
  const backendKey = projectApiKey(cfg);
  const broker = backendKey ? null : brokerAccess();
  const identity = backendKey
    ? backendFingerprint("project-catalog", toolkitBase(), backendKey)
    : broker
      ? backendFingerprint("managed-catalog", broker.url, broker.token)
      : null;
  if (identity && toolkitCache?.identity === identity && Date.now() - toolkitCache.at < 10 * 60_000) {
    return { cards: toolkitCache.cards, source: "api", pagination: toolkitCache.pagination };
  }
  let problem: string | undefined;
  if (backendKey || broker) {
    try {
      // The marketplace runs to well over a thousand toolkits and the endpoint
      // is cursor-paginated, so one page stops partway through the alphabet.
      // Follow next_cursor, and keep the pages already collected if a later
      // one fails — a partial catalog still beats the curated two dozen.
      const items: any[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let lastReportedPage: number | undefined;
      let reportedTotalItems: number | undefined;
      let reportedTotalPages: number | undefined;
      // Why the walk ended. "limit" means the loop ran out of iterations;
      // every early exit names itself so a stalled catalog can be logged
      // instead of silently posing as the complete marketplace.
      let stop: CatalogStopReason = "limit";
      for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
        const params = new URLSearchParams({ limit: "500", sort_by: "usage" });
        if (cursor) params.set("cursor", cursor);
        const res = backendKey
          ? await serviceFetch(`${toolkitBase()}/toolkits?${params}`, {
              headers: projectHeaders(backendKey),
              signal: AbortSignal.timeout(15_000),
            })
          : await brokerRequest(cursor ? `/v1/catalog?cursor=${encodeURIComponent(cursor)}` : "/v1/catalog", {
              signal: AbortSignal.timeout(15_000),
            });
        if (!res.ok) {
          stop = "http-error";
          if (res.status !== 401 && res.status !== 403) problem = await responseError(res);
          break;
        }
        const json: any = await readBody(z.any(), res);
        const pageItems = json.items ?? json.data ?? [];
        if (!Array.isArray(pageItems)) {
          stop = "bad-page";
          problem = UNREADABLE_ANSWER;
          break;
        }
        items.push(...pageItems);
        const pageTotalItems = Number(json.total_items);
        if (Number.isFinite(pageTotalItems) && pageTotalItems > 0) reportedTotalItems = pageTotalItems;
        // Composio reports current_page and total_pages beside next_cursor.
        // A broker that drops the cursor (or an upstream regression) can replay
        // a page while minting fresh cursors, so trust page movement: once it
        // stops advancing, the catalog is stuck and paging stops cleanly.
        const reportedPage = Number(json.current_page);
        if (Number.isFinite(reportedPage)) {
          if (lastReportedPage !== undefined && reportedPage <= lastReportedPage) {
            stop = "page-stuck";
            break;
          }
          lastReportedPage = reportedPage;
        }
        const pageTotalPages = Number(json.total_pages);
        if (Number.isFinite(pageTotalPages) && pageTotalPages > 0) reportedTotalPages = pageTotalPages;
        if (
          lastReportedPage !== undefined &&
          Number.isFinite(pageTotalPages) &&
          pageTotalPages > 0 &&
          lastReportedPage >= pageTotalPages
        ) {
          stop = "total-reached";
          break;
        }
        const next = typeof json.next_cursor === "string" ? json.next_cursor.trim() : "";
        if (!next) {
          stop = "end";
          break;
        }
        if (seenCursors.has(next)) {
          stop = "cursor-repeated";
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      if (items.length) {
        const cards: ToolkitCard[] = items.map((t: any) => ({
          slug: canonicalToolkitSlug(String(t.slug ?? t.key ?? t.name ?? "")),
          label: t.name ?? t.slug ?? "",
          blurb: (t.meta?.description ?? t.description ?? "").slice(0, 90),
          logo: t.meta?.logo ?? t.logo ?? null,
          noAuth: t.no_auth === true,
          domain: null,
          ...(toolkitCategories(t.meta?.categories) ? { categories: toolkitCategories(t.meta?.categories) } : {}),
        }));
        const uniqueCards = cards.filter(
          (card, index) => card.slug && cards.findIndex((candidate) => candidate.slug === card.slug) === index,
        );
        const shortOfReportedTotal = reportedTotalItems !== undefined && uniqueCards.length < reportedTotalItems;
        // Trust reported page counts even when the walk ends "cleanly": an
        // endpoint that stops at page 1 of 4 without a cursor is still partial.
        const pagingStoppedEarly = lastReportedPage !== undefined
          && reportedTotalPages !== undefined
          && lastReportedPage < reportedTotalPages;
        const stalled = shortOfReportedTotal || pagingStoppedEarly;
        // "end" and "total-reached" are the walk's natural finishes; every
        // other stop reason left pages unread even when the API reports no
        // totals for stalled to compare against.
        const complete = (stop === "end" || stop === "total-reached") && !stalled;
        const pagination: CatalogPagination = { items: uniqueCards.length, stalled, complete };
        if (reportedTotalItems !== undefined) pagination.totalItems = reportedTotalItems;
        if (pagination.stalled) pagination.reason = stop;
        if (pagination.stalled) {
          console.warn(
            `[composio] marketplace catalog paging stopped early (${stop}) after ${uniqueCards.length} toolkits`
              + (reportedTotalItems !== undefined ? ` of ~${reportedTotalItems}` : "")
              + "; serving a partial marketplace",
          );
        }
        toolkitCache = { at: Date.now(), cards: uniqueCards, identity: identity!, pagination };
        return { cards: uniqueCards, source: "api", pagination };
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  return { cards: CURATED, source: "curated", ...(problem ? { problem } : {}) };
}

export async function toolkitCard(cfg: AppConfig, slug: string): Promise<ToolkitCard> {
  const normalized = canonicalToolkitSlug(slug);
  const { cards } = await listToolkits(cfg);
  return cards.find((card) => card.slug.toLowerCase() === normalized)
    ?? CURATED.find((card) => card.slug === normalized)
    ?? {
      slug: normalized,
      label: normalized.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()),
      blurb: "Connect this app so your bot can continue",
      logo: null,
      domain: null,
    };
}

export const CURATED_SLUGS = CURATED.map((c) => c.slug);
