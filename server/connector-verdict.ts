// The harness-side verdict for connected-app tool calls (issue #1736, part
// of the per-bot Composio tool grants umbrella #1734).
//
// Every Composio tool call crosses POST /api/internal/connectors/mcp: the
// provider CLIs talk to the stdio bridge, and the bridge forwards each
// JSON-RPC frame there. So the grants verdict lives on the harness side,
// where the loopback token already names the bot and the decision log is
// native — the bridge never sees a key it could have to enforce with.
//
// Three shapes reach this module:
//
//   * a direct per-toolkit call — params.name is the tool itself, e.g.
//     GMAIL_SEND_EMAIL;
//   * the executor meta-tool — COMPOSIO_MULTI_EXECUTE_TOOL, whose
//     arguments name one or many target tools;
//   * everything else — connection cards, discovery, notifications —
//     which passes through untouched (advertisement filtering is slice 3).
//
// The route accepts exactly one JSON-RPC request object per HTTP request, with
// a method the protocol has and, for tools/call, a tool name that can be read
// (judgeConnectorFrame). Every later check reads that one object, so anything
// else is refused before them and never relayed.
//
// Unrecognized argument shapes are denied by default: a call whose target
// tools cannot be read is a call whose tools cannot be checked, and the
// grants promise — "this bot may call exactly these tools" — must hold
// even against a model that garbles the protocol.
import type { JsonObject } from "../shared/json.ts";
import { CONNECTOR_TOOL_NAME_PATTERN, type ConnectorToolGrant } from "../shared/wire.ts";

/** The executor meta-tool: the only meta-tool whose arguments name target
 * tools. Discovery and connection meta-tools keep their existing flows. */
export const COMPOSIO_MULTI_EXECUTE_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";

type RpcId = string | number | null;

/** One JSON-RPC request or notification, as the bridge and the route relay it. */
export type ConnectorRequest = JsonObject & { jsonrpc: "2.0"; method: string };

/** The one request in a body, or null when the body is anything else: a list
 * (even of one), a bare value, a response, an object that is no request. A
 * batch is refused whole: MCP had them in one revision (2025-03-26) and
 * removed them in the next, and the bridge never answered one. */
export function connectorRequestFrom(body: unknown): ConnectorRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { jsonrpc, id, method } = body as Record<string, unknown>;
  if (jsonrpc !== "2.0" || typeof method !== "string") return null;
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") return null;
  return body as ConnectorRequest;
}

export const NOT_ONE_REQUEST = "Not one JSON-RPC request object. Hattera relays one request at a time, so nothing in this message was performed. Send each request on its own.";

/** Every request a client may send an MCP server besides tools/call, in any
 * revision an engine may speak, and the extensions engines ask for. None of
 * them runs an app tool. A method missing here is answered "method not found",
 * which is how a client learns that a server lacks something newer. */
const RELAYED_METHODS: ReadonlySet<string> = new Set([
  "initialize", "ping", "tools/list",
  "resources/list", "resources/templates/list", "resources/read", "resources/subscribe", "resources/unsubscribe",
  "prompts/list", "prompts/get", "completion/complete", "logging/setLevel",
  "tasks/list", "tasks/get", "tasks/result", "tasks/cancel", "tasks/update",
  "server/discover", "subscriptions/listen",
  "resources/directory/read", "skills/list", "skills/get", "events/list", "events/poll", "events/stream",
  // The bare spelling some clients use for notifications/initialized.
  "initialized",
]);

export type ConnectorFrameJudgment =
  | { ok: true; request: ConnectorRequest }
  | {
      ok: false;
      /** The request's own id, or null when there is none to answer. */
      id: RpcId;
      code: number;
      message: string;
      /** HTTP status: 200 answers a request by its id; without one the
       * failure has to show on the HTTP response itself. */
      status: 200 | 400;
      /** For the decision log: what was asked, and why it was refused. */
      tool: string;
      reason: string;
    };

/** Whether one HTTP body may go on to the grants, scopes and send checks. */
export function judgeConnectorFrame(body: unknown): ConnectorFrameJudgment {
  const request = connectorRequestFrom(body);
  if (!request) {
    return { ok: false, id: null, code: -32600, message: NOT_ONE_REQUEST, status: 400, tool: "tools/call", reason: "the message was not one JSON-RPC request" };
  }
  const id = (request.id ?? null) as RpcId;
  const status = id === null ? 400 : 200;
  if (request.method === "tools/call") {
    const params = request.params;
    const name = params && typeof params === "object" ? (params as { name?: unknown }).name : undefined;
    if (typeof name === "string" && name.trim()) return { ok: true, request };
    return { ok: false, id, code: -32602, message: "The call named no tool, so it was not performed. Send it again with the tool's name.", status, tool: "tools/call", reason: "the call named no tool" };
  }
  if (RELAYED_METHODS.has(request.method) || request.method.startsWith("notifications/")) return { ok: true, request };
  return { ok: false, id, code: -32601, message: "Method not found. Nothing was performed.", status, tool: request.method.slice(0, 80), reason: "the method is not one Hattera relays" };
}

/** One tools/call frame, classified for the verdict. names carries every
 * target tool in call order (duplicates preserved for the audit summary;
 * the verdict itself judges distinct names). */
export type ConnectorCall =
  | { kind: "passthrough" }
  | { kind: "tools"; invoked: string; names: string[] }
  | { kind: "unrecognized"; invoked: string; reason: string };

export interface ConnectorDenial {
  tool: string;
  /** null when the name carries no service prefix at all. */
  service: string | null;
  /** the service is granted but the exact tool is not on its list. */
  onGrantedService: boolean;
}

export interface ConnectorVerdict {
  allowed: boolean;
  /** the bot carries no connectorTools record: legacy all-tools behavior. */
  legacy: boolean;
  denials: ConnectorDenial[];
  /** the grant key that allowed the first tool, for the allow row. */
  rule: string;
}

/** The service a Composio tool name belongs to: the upper-snake prefix
 * before the first underscore, lowercased (GMAIL_SEND_EMAIL to gmail). A
 * name with no underscore names no service, so no grant can cover it. */
export function serviceSlugFor(tool: string): string | null {
  const underscore = tool.indexOf("_");
  if (underscore <= 0) return null;
  return tool.slice(0, underscore).toLowerCase();
}

/** The service a Composio tool name belongs to when the caller knows the
 * real service slugs. Slugs may contain underscores (bland_ai), which the
 * plain first-segment split above cannot see — BLAND_AI_MAKE_CALL splits
 * as "bland". When a known candidate matches the name's prefix, the
 * longest candidate wins (bland_ai over bland), so an underscored service
 * keeps its own tools; with no matching candidate the caller falls back
 * to serviceSlugFor. */
export function serviceSlugForCandidates(tool: string, candidates: readonly string[]): string | null {
  let match: string | null = null;
  for (const candidate of candidates) {
    if (tool.startsWith(candidate.toUpperCase() + "_") && (match === null || candidate.length > match.length)) {
      match = candidate;
    }
  }
  return match;
}

/** Classify one relayed JSON-RPC frame. A request that is not a tools/call,
 * or is a discovery/connection/platform meta-tool, passes through. */
export function connectorCallFromFrame(payload: unknown): ConnectorCall {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { kind: "unrecognized", invoked: "tools/call", reason: "the message was not one JSON-RPC request" };
  }
  const frame = payload as { method?: unknown; params?: unknown };
  if (frame.method !== "tools/call") return { kind: "passthrough" };
  const params = frame.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { kind: "unrecognized", invoked: "tools/call", reason: "the call carried no params object" };
  }
  const name = (params as { name?: unknown }).name;
  if (typeof name !== "string" || !name) {
    return { kind: "unrecognized", invoked: "tools/call", reason: "the call named no tool" };
  }
  if (name === COMPOSIO_MULTI_EXECUTE_TOOL) {
    return multiExecuteCall(name, (params as { arguments?: unknown }).arguments);
  }
  // Platform meta-tools (search, schemas, remote workbench) are not
  // connected-app tools; grants are keyed by service slug, and slice 3
  // owns what the model is even shown.
  if (name.startsWith("COMPOSIO_")) return { kind: "passthrough" };
  // Per-service connection cards keep their card flow in any spelling.
  if (name.endsWith("_MANAGE_CONNECTIONS") || name.endsWith("_WAIT_FOR_CONNECTIONS")) {
    return { kind: "passthrough" };
  }
  if (!CONNECTOR_TOOL_NAME_PATTERN.test(name)) {
    return { kind: "unrecognized", invoked: name, reason: "the tool name is not a Composio tool name" };
  }
  return { kind: "tools", invoked: name, names: [name] };
}

/** Read the target tools out of COMPOSIO_MULTI_EXECUTE_TOOL arguments:
 * the upstream schema is a 1-50 item tools array of { tool_slug,
 * arguments }; a legacy single { tool_slug } object is accepted too.
 * Anything else cannot be checked, so it is denied. */
function multiExecuteCall(invoked: string, args: unknown): ConnectorCall {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { kind: "unrecognized", invoked, reason: "the arguments were not an object" };
  }
  const tools = (args as { tools?: unknown }).tools;
  const singleSlug = (args as { tool_slug?: unknown }).tool_slug;
  if (Array.isArray(tools)) {
    if (tools.length === 0) {
      return { kind: "unrecognized", invoked, reason: "the tools list was empty" };
    }
    const names: string[] = [];
    for (const item of tools) {
      const slug = item && typeof item === "object" && !Array.isArray(item)
        ? (item as { tool_slug?: unknown }).tool_slug
        : undefined;
      if (typeof slug !== "string" || !slug) {
        return { kind: "unrecognized", invoked, reason: "an entry in the tools list named no tool_slug" };
      }
      names.push(slug);
    }
    return { kind: "tools", invoked, names };
  }
  if (typeof singleSlug === "string" && singleSlug) {
    return { kind: "tools", invoked, names: [singleSlug] };
  }
  return { kind: "unrecognized", invoked, reason: "the arguments named no tools to execute" };
}

/** Judge distinct target names against a bot's grants. grants undefined
 * is the legacy all-tools bot and passes everything; an explicit record —
 * including the empty one — allows only what it names. Service keys are
 * read as own properties only: a name like CONSTRUCTOR_X maps to the
 * "constructor" service, and the inherited property must never pose as
 * a grant.
 * candidates are the caller's connected-service slugs: the real backend
 * slugs, so an underscored service (bland_ai) keeps its own tools instead
 * of a plain-prefix grant (bland) capturing them. An empty list means the
 * connected-service catalog was unreachable, and the plain first-segment
 * split stands as the fallback — call-time enforcement degrades open, the
 * same way advertisement filtering does. */
export function evaluateConnectorTools(
  names: string[],
  grants: Record<string, ConnectorToolGrant> | undefined,
  candidates: readonly string[] = [],
): ConnectorVerdict {
  if (grants === undefined) {
    return { allowed: true, legacy: true, denials: [], rule: "composio" };
  }
  const denials: ConnectorDenial[] = [];
  let rule = "";
  for (const tool of new Set(names)) {
    const service = serviceSlugForCandidates(tool, candidates) ?? serviceSlugFor(tool);
    const grant = service !== null && Object.hasOwn(grants, service)
      ? grants[service]
      : undefined;
    if (grant && (grant.tools === "*" || grant.tools.includes(tool))) {
      if (!rule) rule = "connectorTools." + service;
      continue;
    }
    denials.push({ tool, service, onGrantedService: Boolean(grant) });
  }
  return { allowed: denials.length === 0, legacy: false, denials, rule };
}

/** Safe to hand straight to the model: names the refused tool and says who
 * can change it. It never lists what the bot could have called instead —
 * a refusal that enumerates adjacent grants teaches the model to probe. */
export function connectorRefusalText(denials: ConnectorDenial[]): string {
  const named = denials.map((denial) => '"' + denial.tool + '"').join(", ");
  const one = denials.length === 1;
  return [
    named + " " + (one ? "is" : "are") + " not granted to this bot.",
    "This call was not performed.",
    "Ask the person to grant " + (one ? "it" : "these tools") + " in Hattera if they want " + (one ? "it" : "them") + " run.",
  ].join(" ");
}

/** The unrecognized-shape refusal: names the meta-tool and what could not
 * be read, and still points at the person rather than at any tool list. */
export function connectorUnrecognizedText(invoked: string, reason: string): string {
  return [
    "A " + invoked + " call arrived in a shape Hattera could not read (" + reason + "), so it was not performed.",
    "Send a well-formed call that names the tools to execute.",
    "Ask the person to grant any tool this bot needs.",
  ].join(" ");
}
