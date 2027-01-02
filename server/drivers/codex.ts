import { codexHasOwnHelpers, hasHatteraHelpers } from "./own-helpers.ts";
import { codexAllowance } from "./codex-allowance.ts";
import { codexToolSurfaceArgs } from "./codex-tool-surface.ts";
// Codex driver — upstream CodexDriver skeleton over agentcal's
// drivers/codex.js runtime: the official `codex` CLI headless over its
// app-server JSON-RPC protocol (newline-delimited JSON on stdio).
// Completion is a real `turn/completed` notification; approval requests
// arrive as in-process server→client JSON-RPC requests and surface as
// canonical request.opened events (answered via respondToRequest — no MCP
// proxy or unix socket needed, unlike claude). Verified against
// codex-cli 0.144.4 by agentcal.
//
// resumeCursor is the codex thread id; a later turn tries thread/resume
// and preserves that history or reports a failed resume.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tokenUsage, tokenCount, type TokenUsage } from "../../shared/token-usage.ts";
import { join } from "node:path";
import { homedir } from "node:os";
import { codexConfigMcpServerNames, mountedMcpServerName } from "./codex-mcp-names.ts";

import { DATA_DIR, stripWorkspaceCredentialEnv } from "../config.ts";
import { laterStartup, openStartupModelCatalog, writeStartupModelCache } from "../startup-model-catalog.ts";
import { hostedWorkspaceConfigured } from "../enterprise.ts";
import { cloudHomeConfigured } from "../cloud-home.ts";
import { serverVersion } from "../environment.ts";
import { CODEX_API_KEY_ENV } from "../../shared/codex-api-key.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { describeSpawnFailure, execCli, killCliTree, probeTimedOut, spawnCli } from "../procs.ts";
import { isHarnessOwnedMcpEnvName } from "../mcp-registry.ts";

import type {
  RequestOutcome,
  DriverCreateInput,
  McpServerSpec,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  StdioMcpSpec,
  SteerOutcome,
  TextGenerationOptions,
  TextGenerationUsage,
} from "../contracts.ts";
import { newEventId, newId, sessionKeyOf } from "../contracts.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";
import { codexLocalProviderArgs } from "./local-inject.ts";
import { inReviewFolder, PLAIN_TEXT_MAX_CHARS, REVIEW_MAX_CHARS, REVIEW_TIMEOUT_MS, reviewAborted, reviewAnswer, reviewModel } from "./review-call.ts";
import { augmentedPath, splitCliString } from "../env-path.ts";
import { awakeLimit } from "../awake-limit.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "./retry.ts";
import { appendNative } from "./native.ts";
import { KeptAnswers, type AskedAction } from "../kept-answers.ts";
import { permissionCommand, permissionLaunchCwd } from "./permission-command.ts";
import { commandSummary, toolDetailPreview } from "../tool-summary.ts";
import { codexToolFacts, codexToolResult } from "./tool-facts.ts";
import { codexDeveloperInstructions, forgetCodexVolatile, syncCodexInstructions } from "./codex-instructions.ts";
import { changedPartsText, toldParts, volatileContextNote, withContextNote } from "./prompt-split.ts";
import { chatLimitSetting } from "../context-budget.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { CodexBrowserAuthController, CodexDeviceAuthController } from "./codex-device-auth.ts";
import { codexAccountEmail, codexHome, codexAccountRequests } from "./codex-identity.ts";
import { codexActivityMetrics, codexMetrics, observeMetrics } from "../account-metrics.ts";
import { keyRejected, noteKeyAccepted, noteKeyRejected } from "../key-rejections.ts";
import { classifyResumeFailure, mayReplay, rebuiltSessionNotice, recoveryPromptFor } from "../resume-recovery.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";
import { redactSecretsInText } from "../redact.ts";
import { parseProtocolAskQuestions, questionAnswersById, questionChoices } from "../../shared/ask-question.ts";
import { codexVersionBehind, readLatestCodexRelease } from "./codex-release.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { assertToolScopeSupported } from "../../shared/tool-scope-support.ts";
import { gateServer, mcpStdioServer } from "../mcp-gate-config.ts";
import { CALL_TOOL, DESCRIBE_TOOL, SEARCH_TOOL, directoryCallTarget } from "../mcp-directory.ts";

export { decodeCodexSelection, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";

const DRIVER_KIND = "codex";

/** How `login status` says this login is paid for. Undefined when it does not
 * say: Hattera then asks the owner before it runs work there. */
export function codexLoginBilling(said: string): ProviderSnapshot["billing"] {
  return /^logged in\b.*\bchatgpt\b/im.test(said) ? "subscription" : /^logged in\b.*\bapi key\b/im.test(said) ? "metered" : undefined;
}

export function codexUserError(value: string, chatgptPlan: boolean): string {
  if (chatgptPlan && value.includes("subscription_sharing_usage_limit_exceeded")) {
    return "subscription_sharing_usage_limit_exceeded: Your ChatGPT plan usage limit was reached. Manage usage in ChatGPT Settings, or explicitly choose another provider.";
  }
  if (value.includes("provider_not_configured")) {
    return chatgptPlan
      ? "provider_not_configured: ChatGPT has not enabled this model for the selected account. Refresh models or reconnect ChatGPT plan in Settings. API billing will not be used."
      : "provider_not_configured: This Codex account cannot use the selected route. For the new ChatGPT plan models, choose ChatGPT plan in Settings → Engines and Continue with ChatGPT, then select a model from that account.";
  }
  return value.slice(0, 400);
}

// Codex's own words when OpenAI refuses its stored ChatGPT login (codex-cli
// 0.160 login/src/auth: workspace routing, token refresh, auth storage).
const CODEX_SIGN_IN_REFUSED = /workspace routing discovery unauthorized|access token could not be refreshed|authentication session could not be refreshed|ChatGPT login is required|auth data is not available|please (?:log out and )?sign in again/i;

/** A turn error (TurnError: message, codexErrorInfo) that says Codex's own
 * sign-in was refused: `unauthorized`, a 401 from the model backend, or one
 * of Codex's sign-in messages. A 401 from an MCP server or a tool reaches the
 * model as a tool result, never as a turn error, so it cannot land here. */
export function codexSignInRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { message, codexErrorInfo: info } = error as { message?: unknown; codexErrorInfo?: unknown };
  if (info === "unauthorized") return true;
  if (info && typeof info === "object" &&
    Object.values(info).some((variant) => (variant as { httpStatusCode?: unknown } | null)?.httpStatusCode === 401)) return true;
  return typeof message === "string" && CODEX_SIGN_IN_REFUSED.test(message);
}

export const CODEX_SIGN_IN_EXPIRED = "Codex's ChatGPT sign-in has expired. Sign in again in Settings → Model providers → Codex.";

/** The plain sentence first, so a peer bot's one-line report keeps it;
 * Codex's own words follow as the detail. */
export function codexSignInExpired(raw: string): string {
  return `${CODEX_SIGN_IN_EXPIRED} Codex said: ${raw.slice(0, 300)}`;
}

class CodexRpcError extends Error {
  code: unknown;

  constructor(error: { code?: unknown; message?: string }) {
    super(error.message ?? JSON.stringify(error));
    this.code = error.code;
  }
}

function missingNativeCodexThread(error: unknown, cursor: string): boolean {
  // Codex's local thread/resume rejection, verified with an empty native home.
  // A generic 404, auth error, timeout or prose mentioning a missing thread is
  // not evidence that the native history was lost. Unknown versions fail closed.
  return error instanceof CodexRpcError && error.code === -32600 &&
    error.message === `no rollout found for thread id ${cursor}`;
}

/** Ask the configured executable to update itself. This matters when the user
 * selected a non-PATH Codex: installing a second global copy would leave
 * Hattera pointing at the old binary. */
export function codexUpdateCommand(cli: string, platform: NodeJS.Platform = process.platform): string {
  if (cli === "codex") return "codex update";
  const trimmed = cli.trim();
  // Match resolveCliSpawn's one tokenizer pass, including its exception for
  // real unquoted paths containing spaces. A wrapper's fixed arguments must
  // precede `update`, just as they precede `app-server` and `--version`.
  const tokens = trimmed.includes(" ") && existsSync(trimmed)
    ? [trimmed]
    : splitCliString(trimmed);
  const quote = platform === "win32"
    ? (token: string) => `'${token.replaceAll("'", "''")}'`
    : (token: string) => `'${token.replaceAll("'", `'\\''`)}'`;
  const command = (tokens.length > 0 ? tokens : [trimmed]).map(quote).join(" ");
  return platform === "win32" ? `& ${command} update` : `${command} update`;
}

async function codexReleaseUpdate(version: string, cli: string): Promise<ProviderSnapshot["update"] | undefined> {
  const latest = await readLatestCodexRelease();
  if (!latest || !codexVersionBehind(version, latest)) return undefined;
  return {
    title: `Update Codex to ${latest}`,
    message: `A newer stable Codex CLI is available (installed: ${version}). Update it, then refresh models. Model availability also depends on your signed-in account.`,
    command: codexUpdateCommand(cli),
  };
}

export interface CodexConfig {
  cli: string;
  fullAuto: boolean;
  authMode?: "chatgpt-plan" | "browser-cli" | "api-key";
  /** Ephemeral Company routing, supplied by the trusted desktop parent. */
  managed?: { url: string; models: string[] };
}

function decodeConfig(raw: unknown): CodexConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const authMode = o.authMode === "chatgpt-plan" || o.authMode === "browser-cli" || o.authMode === "api-key" ? o.authMode : undefined;
  if (o.authMode !== undefined && !authMode) throw new Error("Unknown Codex sign-in mode.");
  if (o.authMode && o.managed) throw new Error("ChatGPT sign-in and Company billing cannot be combined.");
  return {
    cli: typeof o.cli === "string" ? o.cli : "codex",
    fullAuto: o.fullAuto === true,
    ...(authMode ? { authMode } : {}),
    ...(o.managed && typeof o.managed === "object" ? { managed: decodeManagedCodex(o.managed) } : {}),
  };
}

/** The size at which Codex shortens a conversation, which it otherwise leaves
 * until the model's window is nearly full: requests of more than 450k tokens
 * were seen. A limit in the person's own Codex configuration stands.
 * OMB_CODEX_AUTOCOMPACT is read like Claude's (chatLimitSetting). */
export function codexAutoCompactLimit(env: NodeJS.ProcessEnv, effectiveConfig: unknown): number | null {
  if (typeof plainRecord(effectiveConfig)?.model_auto_compact_token_limit === "number") return null;
  const limit = chatLimitSetting(env.OMB_CODEX_AUTOCOMPACT);
  return typeof limit === "number" ? limit : null;
}

/** The documented token-sharing Responses bridge carries no hosted
 * tool_search (#2035 verified Codex 0.159.0 sends none), so a plan turn's
 * MCP tools are all loaded up front. Its URL servers go through the remote
 * proxy's tool directory instead (mcp-directory.ts). */
export function chatgptPlanCodexArgs(): string[] {
  return [
    "-c", 'model_provider="openai_chatgpt_plan"',
    "-c", 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    "-c", 'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
    "-c", 'model_providers.openai_chatgpt_plan.env_key="OPENMAUSBOT_CHATGPT_TOKEN"',
    "-c", 'model_providers.openai_chatgpt_plan.wire_api="responses"',
    "-c", "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
    "-c", "model_providers.openai_chatgpt_plan.supports_websockets=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
    "-c", "features.tool_search=false",
    "-c", "shell_environment_policy.ignore_default_excludes=false",
    // OPENMAUSBOT_CHATGPT_TOKEN is excluded on the thread, in the policy's
    // own representation (extendShellExclusions): a `-c exclude` here would
    // replace the lower layers' list and drop their filters.
  ];
}

/** Codex on the OpenAI key saved in Settings, billed per use. The key stays in
 * the environment, and no ChatGPT login is read or written. */
export function codexApiKeyArgs(): string[] {
  return [
    "-c", 'model_provider="openai_api_key"',
    "-c", 'model_providers.openai_api_key.name="OpenAI API"',
    "-c", 'model_providers.openai_api_key.base_url="https://api.openai.com/v1"',
    "-c", `model_providers.openai_api_key.env_key="${CODEX_API_KEY_ENV}"`,
    "-c", 'model_providers.openai_api_key.wire_api="responses"',
    "-c", "model_providers.openai_api_key.requires_openai_auth=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
    "-c", "shell_environment_policy.ignore_default_excludes=false",
  ];
}
const NO_OPENAI_KEY = "No API key. Save an OpenAI API key in Settings → API keys.";

function decodeManagedCodex(raw: object): NonNullable<CodexConfig["managed"]> {
  const value = raw as { url?: unknown; models?: unknown };
  if (typeof value.url !== "string" || !Array.isArray(value.models) || !value.models.length || value.models.some(model => typeof model !== "string" || !/^[\w][\w./+-]*$/.test(model))) {
    throw new Error("Invalid Company Codex configuration.");
  }
  const url = new URL(value.url);
  // Plain HTTP leaks the Company API key; allow it only on loopback hosts,
  // where a local proxy terminates TLS on the trusted machine instead.
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) throw new Error("Invalid Company Codex endpoint.");
  return { url: url.href.replace(/\/$/, ""), models: value.models as string[] };
}

export function managedCodexArgs(config: NonNullable<CodexConfig["managed"]>): string[] {
  // Credential stays in the instance environment, never argv or config.toml.
  // https://learn.chatgpt.com/docs/config-file/config-reference
  return [
    "-c", 'model_provider="openmaus_company"',
    "-c", 'model_providers.openmaus_company.name="Company"',
    "-c", `model_providers.openmaus_company.base_url=${JSON.stringify(config.url)}`,
    "-c", 'model_providers.openmaus_company.env_key="OPENMAUSBOT_COMPANY_API_KEY"',
    "-c", 'model_providers.openmaus_company.wire_api="responses"',
    "-c", "model_providers.openmaus_company.requires_openai_auth=false",
    "-c", 'cli_auth_credentials_store="ephemeral"',
    "-c", "shell_environment_policy.ignore_default_excludes=false",
  ];
}

/** Names of variable families mounts write, excluded by one pattern each:
 * gate and remote-proxy private records (a URL server's address and header
 * values live in the latter). */
const PRIVATE_ENV_FAMILIES = ["OMB_GATE_CONFIG_", "OMB_REMOTE_MCP_CONFIG_"];
/** The remote proxy's settings that are not secret (mcp-gate-config.ts). */
const PROXY_LITERAL_ENV = ["NODE_USE_ENV_PROXY", "NO_PROXY", "no_proxy"];
/** Variables a shell cannot work without: never excluded, whoever set them. */
const SHELL_ESSENTIALS = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "TZ"]);

const DENY_TIMEOUT_NOTE =
  "Hattera: nobody answered this permission request in time. Skip this action and finish what you can without it.";

const GRANT_ROOT_ID = "grant-root";
const NO_ONE_TIME_YES_NOTE =
  "This request cannot be allowed just this once: it asks to edit files in a folder for the rest of the session. The change was refused.";
const NO_SUCH_LASTING_YES_NOTE = "That lasting permission was not offered for this request, so the request was refused.";

type CodexAskFinish = (
  behavior: "allow" | "deny" | "answer", message?: string, source?: "user" | "timeout" | "system", lastingId?: string,
) => RequestOutcome;

const renamedMcpServers = new Set<string>();
/** Logged once per name: the rename is deliberate, not a lost server. */
function noteRenamedMcpServer(name: string, mountName: string): void {
  if (renamedMcpServers.has(name)) return;
  renamedMcpServers.add(name);
  console.error(`codex: MCP server ${JSON.stringify(name)} is also declared in Codex's own config.toml — mounted as ${JSON.stringify(mountName)} for this bot so the two do not merge`);
}

/** A TOML inline table for a `-c key=value` override; JSON string quoting
 * is valid TOML basic-string quoting. */
function tomlInlineTable(entries: Record<string, string>): string {
  return `{ ${Object.entries(entries).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ")} }`;
}

interface CodexApprovalParams {
  thread: Record<string, unknown>;
  turn: Record<string, unknown>;
  /** Safe legacy settings used only when an older app-server rejects the
   * negotiated named-profile field. */
  fallback?: Omit<CodexApprovalParams, "fallback">;
}

/** RequestPermissionProfile uses null for permission families that were not
 * requested; GrantedPermissionProfile requires those keys to be absent. */
function grantedPermissions(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([, value]) => value !== null && value !== undefined),
  );
}

function additionalPermissionSummary(permissions: unknown, reason: unknown): string {
  const requested = grantedPermissions(permissions);
  const exact = JSON.stringify(requested);
  const prefix = typeof reason === "string" && reason.trim() ? `${reason.trim()} — ` : "";
  return `${prefix}Requested permissions: ${exact}`;
}

type McpApprovalForm = {
  tool: string;
  summary: string;
  allowResult: { action: "accept"; content: Record<string, string> };
};

const plainRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const containsControlCharacter = (value: string): boolean => {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

function boundedLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label && label.length <= 160 && !containsControlCharacter(label) ? label : null;
}

function lastingApprovalValue(value: string): boolean {
  return /session|always|permanent|forever|persistent/.test(value.trim().toLowerCase());
}

function ordinaryApprovalValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (lastingApprovalValue(value)) return false;
  return normalized === "once" || /^(?:accept|approve|allow)(?:ed|[-_]?once)?$/.test(normalized);
}

/** Recognize only schema-backed app-access approvals. Arbitrary MCP forms
 * (credentials, free text, URLs, or required fields without a one-time enum)
 * remain user input and are declined; Full access never fabricates them. */
function mcpAppApprovalForm(params: unknown): McpApprovalForm | null {
  const request = plainRecord(params);
  if (!request || request.mode !== "form") return null;
  const metadata = plainRecord(request._meta);
  const target = plainRecord(metadata?.target);
  const toolParams = plainRecord(metadata?.tool_params);
  const message = boundedLabel(request.message) ?? "App access requested";
  const appName = [
    metadata?.app_name,
    metadata?.appName,
    metadata?.app,
    target?.app,
    target?.name,
    toolParams?.app_name,
    toolParams?.app,
    metadata?.connector_name,
    metadata?.connectorName,
  ].map(boundedLabel).find(Boolean) ?? message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1]?.trim();
  // The application identity is the second half of the discriminator. A
  // required approval-looking enum by itself must not turn an arbitrary form
  // into a permission prompt.
  if (!appName) return null;

  const schema = plainRecord(request.requestedSchema);
  const properties = plainRecord(schema?.properties);
  const required = schema?.required;
  if (
    !properties ||
    !Array.isArray(required) ||
    required.length === 0 ||
    required.length > 8 ||
    !required.every((key) => typeof key === "string" && key.length > 0 && key.length <= 100)
  ) return null;

  const content: Record<string, string> = {};
  for (const key of required as string[]) {
    const field = plainRecord(properties[key]);
    if (!field) return null;
    const enumValues = Array.isArray(field.enum)
      ? field.enum.filter((value): value is string => typeof value === "string")
      : [];
    const oneOfValues = Array.isArray(field.oneOf)
      ? field.oneOf
          .map((option) => boundedLabel(plainRecord(option)?.const))
          .filter((value): value is string => Boolean(value))
      : [];
    const chosen = [...oneOfValues, ...enumValues].find(ordinaryApprovalValue);
    if (!chosen) return null;
    content[key] = chosen;
  }

  const tool = boundedLabel(appName) ?? boundedLabel(request.serverName) ?? "app_access";
  return { tool, summary: message, allowResult: { action: "accept", content } };
}

/** What the owner reads when a form is declined without a card: which one,
 * and why. Only the app's own message is quoted, never a field's value. */
function declinedFormNote(params: unknown): string {
  const request = plainRecord(params);
  const properties = plainRecord(plainRecord(request?.requestedSchema)?.properties) ?? {};
  const values = Object.values(properties).map((value) => {
    const field = plainRecord(value);
    return [
      ...(Array.isArray(field?.enum) ? field.enum : []),
      ...(Array.isArray(field?.oneOf) ? field.oneOf.map((option) => plainRecord(option)?.const) : []),
    ].filter((option): option is string => typeof option === "string");
  });
  const lastingOnly = values.length > 0 && values.every((offered) => offered.some(lastingApprovalValue) && !offered.some(ordinaryApprovalValue));
  // the transcript shows 240 characters of a notice: the reason must fit
  const from = (boundedLabel(request?.serverName) ?? "a connected app").slice(0, 40);
  const asked = boundedLabel(request?.message)?.slice(0, 60);
  const what = `Declined a request from ${from}${asked ? ` (${redactSecretsInText(asked)})` : ""}`;
  return lastingOnly
    ? `${what}: it can only be allowed for longer than this one time, and that choice cannot be made here. Nothing was allowed.`
    : `${what}: it asks for details that cannot be entered here. Nothing was sent.`;
}

/** Codex's own helpers off. */
const CODEX_HELPERS_OFF_ARGS = ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "agents.enabled=false"] as const;

/** What a guest-driven turn's app-server starts with: the shell, unified
 * exec and image reads off (codex-cli 0.159.0 `features`), web search too.
 * ChatGPT apps, Codex's own plugins and helper agents too: each can bring
 * connections of its own, outside the `mcp_servers` a turn checks. Helpers
 * have two switches, since a model's own entry can choose them over the
 * feature. And hooks: one can answer a request before the person sees it. */
export const GUEST_CONFINED_CODEX_ARGS = [
  "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.view_image=false", "-c", 'web_search="disabled"',
  "-c", "features.apps=false", "-c", "features.plugins=false",
  ...CODEX_HELPERS_OFF_ARGS,
  "-c", "features.hooks=false",
] as const;

/** Codex's own memory, for a turn on text from outside: nothing of it is
 * read there, and nothing said there is kept in it. */
const CODEX_MEMORY_OFF_ARGS = ["-c", "features.memories=false", "-c", "memories.generate_memories=false", "-c", "memories.use_memories=false"] as const;

/** Each feature those switches turn off, the older name Codex still takes for
 * it, and what it is called on screen. */
const CONFINED_OFF = [
  ["shell_tool", null, "shell"], ["unified_exec", "experimental_use_unified_exec_tool", "shell"], ["view_image", null, "shell"],
  ["apps", "connectors", "apps"], ["plugins", null, "plugins"],
  ["multi_agent", "collab", "helper agents"], ["multi_agent_v2", null, "helper agents"],
  ["hooks", "codex_hooks", "hooks"],
] as const;

/** What a confined turn needs off and the effective config (config/read)
 * does not show as off, or null. Codex applies the settings of the profile in
 * use after every `-c`, so that profile may not turn it on again. */
export function codexStillOn(config: unknown): string | null {
  const root = plainRecord(config);
  const features = plainRecord(root?.features);
  const profile = typeof root?.profile === "string" ? plainRecord(plainRecord(root.profiles)?.[root.profile]) : null;
  const profileFeatures = plainRecord(profile?.features);
  const set = (value: unknown) => value !== undefined && value !== null && value !== false;
  for (const [name, older, what] of CONFINED_OFF) {
    if (features?.[name] !== false || set(profileFeatures?.[name])) return what;
    // Codex goes through one table's keys in the order of the alphabet, so
    // there an older name counts only when it comes after the new one.
    if (older !== null && ((older > name && set(features[older])) || set(profileFeatures?.[older]) || set(profile?.[older]))) return what;
  }
  if (plainRecord(root?.agents)?.enabled !== false) return "helper agents";
  const search = profile?.web_search ?? "disabled";
  return root?.web_search === "disabled" && search === "disabled" ? null : "web search";
}

/** Thread-config overrides that add `patterns` to the person's shell
 * exclusions, given the effective shell_environment_policy (config/read).
 * Codex keeps two representations: the legacy `exclude`/`include_only`
 * lists and the keyed `filters` table (pattern → "exclude" | "include").
 * A higher layer that writes one drops the other from the layers below
 * (codex-cli 0.160), so the person's rules are extended in the
 * representation they use. codex-cli 0.160 also reports every unset field
 * as null: null means absent. Anything else unexpected refuses the turn. */
function extendShellExclusions(policy: Record<string, unknown>, patterns: readonly string[]): Record<string, unknown> {
  const unconfirmed = () => new Error("Codex could not confirm its shell environment exclusions. No prompt was sent.");
  const exclude = policy.exclude ?? undefined;
  const filters = policy.filters ?? undefined;
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.some(name => typeof name !== "string"))) throw unconfirmed();
  if (filters === undefined) {
    return { "shell_environment_policy.exclude": [...new Set([...(exclude ?? []) as string[], ...patterns])] };
  }
  const table = plainRecord(filters);
  if (!table || Object.values(table).some(action => action !== "exclude" && action !== "include")) throw unconfirmed();
  // One Codex layer cannot mix the two; writing filters would drop the lists.
  if (exclude !== undefined || (policy.include_only ?? undefined) !== undefined) throw unconfirmed();
  // Patterns match, merge across layers, and must be unique ignoring case.
  const ours = new Set(patterns.map(pattern => pattern.toLowerCase()));
  return { "shell_environment_policy.filters": Object.fromEntries([
    ...Object.entries(table).filter(([pattern]) => !ours.has(pattern.toLowerCase())),
    ...patterns.map(pattern => [pattern, "exclude"]),
  ]) };
}

// ── Permission review (ProviderInstance.reviewPermission) ──
// How a Codex review is kept isolated and unable to act:
// - its own `codex app-server` process (never a chat's), started in the empty
//   temp folder inReviewFolder makes, on an ephemeral thread, so it lands in
//   no conversation's history and reads no project config;
// - no tools: the guest-confined overrides (shell, unified exec and image
//   reads off, web search disabled), the desktop tool surface off, apps and
//   tool search off, every MCP server in the person's config.toml disabled
//   and none of Hattera's mounted; config/read must prove the shell is off
//   and every MCP server disabled before the prompt goes out;
// - thread and turn run with no environment (`environments: []`), a
//   read-only sandbox and an approval policy that asks before anything runs;
//   any request Codex still makes is refused and ends the review, and so does
//   any item that is not plain text or reasoning (a tool starting);
// - the prompt travels only on stdin, as the turn's input text;
// - bounded by the caller's signal, REVIEW_TIMEOUT_MS, a stdout byte cap and
//   reviewAnswer; the process is dead before the call returns.
const CODEX_REVIEW_ENGINE = "Codex";
/** Far more stdout than one short review turn produces. */
const CODEX_REVIEW_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
/** Tool surfaces a review, and a turn on text from outside, turn off on top
 * of GUEST_CONFINED_CODEX_ARGS. */
const CODEX_REVIEW_ARGS = ["-c", "features.apps=false", "-c", "features.tool_search=false"] as const;
/** Items a review may produce. Anything else is a tool and ends it. */
const CODEX_REVIEW_ITEMS = new Set(["userMessage", "agentMessage", "reasoning"]);
/** Item notifications that carry only text. */
const CODEX_REVIEW_TEXT_EVENTS = new Set([
  "item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded",
]);
/** Both the thread and the turn: nothing runs unasked, the reviewer is the
 * caller (who refuses), and the sandbox cannot write. */
/** Items that are the model's own output, not a tool at work. */
const NOT_AT_WORK = new Set(["userMessage", "agentMessage", "reasoning", "plan", "contextCompaction"]);

/** What a conversation is told once Hattera ended its turn with
 * turn/interrupt, which Codex records there as a break by the user. */
const FINISHED_NOTE = {
  type: "message", role: "developer",
  content: [{ type: "input_text", text: "The last turn was not broken off. Hattera had taken the result of its last tool call and ended the turn there, since nothing was left to do. That call succeeded." }],
} as const;

const CODEX_REVIEW_APPROVAL = { approvalPolicy: "untrusted", approvalsReviewer: "user" } as const;

/** The refusal for a request a review turn raised; an unknown one gets a
 * JSON-RPC error. */
function codexReviewRefusal(method: string): { result: unknown } | { error: unknown } {
  if (method === "execCommandApproval" || method === "applyPatchApproval") return { result: { decision: "denied" } };
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") return { result: { decision: "decline" } };
  if (method === "item/permissions/requestApproval") return { result: { permissions: {}, scope: "turn" } };
  if (method === "mcpServer/elicitation/request") return { result: { action: "decline" } };
  return { error: { code: -32601, message: `Unsupported server request: ${method}` } };
}

export interface CodexReviewLaunch {
  cli: string;
  /** Everything after the binary, `app-server` first. */
  args: string[];
  env: Record<string, string | undefined>;
  model: string | null;
  modelProvider: string | null;
  /** Variables the (already disabled) shell must never see. */
  shellExclusions: readonly string[];
}

/** What a question may have that a review does not: more time, a longer answer
 * and its usage reported. */
interface CodexTextLimits {
  timeoutMs?: number;
  maxChars?: number;
  onUsage?: (usage: Omit<TextGenerationUsage, "model">) => void;
}

/** One isolated, tool-free turn on a fresh app-server: a review, or a question. */
function runCodexReview(launch: CodexReviewLaunch, prompt: string, signal?: AbortSignal, limits: CodexTextLimits = {}): Promise<string> {
  const maxChars = limits.maxChars ?? REVIEW_MAX_CHARS;
  if (signal?.aborted) return Promise.reject(reviewAborted(CODEX_REVIEW_ENGINE));
  return inReviewFolder(CODEX_REVIEW_ENGINE, (cwd) => new Promise<string>((resolve, reject) => {
    const child = spawnCli(launch.cli, launch.args, { cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>();
    let nextId = 1;
    let threadId: string | null = null;
    let turnId: string | null = null;
    let finalText = "";
    let streamed = "";
    let lastError = "";
    let used: Omit<TextGenerationUsage, "model"> | undefined;
    let stderr = "";
    let stdoutBytes = 0;
    let settled = false;
    const write = (frame: object) => {
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); } catch { /* exit reports it */ }
    };
    const call = (method: string, params: unknown) => new Promise<any>((resolveCall, rejectCall) => {
      const id = nextId++;
      pending.set(id, { method, resolve: resolveCall, reject: rejectCall });
      write({ id, method, params });
    });
    /** Ends the review: the process is stopped first, whatever the outcome.
     * After a refused request, Codex is first asked to end the turn so the
     * refusal is read before the kill. */
    const finish = (error: Error | null, interruptFirst = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const grace = interruptFirst && threadId && turnId
        ? Promise.race([call("turn/interrupt", { threadId, turnId }).catch(() => undefined), new Promise((wake) => setTimeout(wake, 1_000))])
        : Promise.resolve();
      void grace.then(() => killCliTree(child)).then((stopped) => {
        for (const entry of pending.values()) entry.reject(new Error(`${CODEX_REVIEW_ENGINE} review ended`));
        pending.clear();
        if (used) limits.onUsage?.(used);
        if (!stopped) return reject(new Error(`${CODEX_REVIEW_ENGINE} review process did not stop`));
        if (error) return reject(error);
        try { resolve(reviewAnswer(finalText || streamed, CODEX_REVIEW_ENGINE, maxChars)); } catch (refused) { reject(refused as Error); }
      });
    };
    const fail = (message: string, interruptFirst = false) => finish(new Error(`${CODEX_REVIEW_ENGINE} review ${message}`), interruptFirst);
    const onAbort = () => finish(reviewAborted(CODEX_REVIEW_ENGINE));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => fail("timed out"), limits.timeoutMs ?? REVIEW_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();

    const handle = (msg: any) => {
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) return entry.reject(new CodexRpcError(msg.error));
        // Bound now: a request can follow the ack in the same chunk.
        if (entry.method === "turn/start" && typeof msg.result?.turn?.id === "string" && msg.result.turn.id) turnId = msg.result.turn.id;
        entry.resolve(msg.result);
        return;
      }
      if (settled || typeof msg.method !== "string") return;
      if (msg.id !== undefined) {
        // Codex asked for something (a command, an edit, a permission, a
        // form): refuse it, and the review is over.
        write({ id: msg.id, ...codexReviewRefusal(msg.method) });
        return fail(`was refused: Codex asked to act (${msg.method.slice(0, 80)})`, true);
      }
      const p = msg.params ?? {};
      if (msg.method === "item/started" || msg.method === "item/completed") {
        const type = typeof p.item?.type === "string" ? p.item.type : "unknown";
        if (!CODEX_REVIEW_ITEMS.has(type)) return fail(`was refused: Codex started a tool (${type.slice(0, 80)})`);
        if (msg.method === "item/completed" && type === "agentMessage" && p.threadId === threadId && typeof p.item.text === "string" && p.item.text.trim()) {
          finalText = p.item.text;
        }
        return;
      }
      if (msg.method.startsWith("item/") && !CODEX_REVIEW_TEXT_EVENTS.has(msg.method)) {
        return fail(`was refused: Codex started a tool (${msg.method.slice(0, 80)})`);
      }
      if (!threadId || p.threadId !== threadId) return;
      if (msg.method === "item/agentMessage/delta" && typeof p.delta === "string") {
        streamed += p.delta;
        if (streamed.length > maxChars) fail("answer exceeded its limit");
      } else if (msg.method === "thread/tokenUsage/updated") {
        // The thread is this one turn's, so its total is the turn's.
        const total = p.tokenUsage?.total;
        const counts = total && tokenUsage(total.inputTokens, total.outputTokens);
        const cached = tokenCount(total?.cachedInputTokens);
        if (counts) used = { input: counts.input, output: counts.output, ...(cached === undefined ? {} : { cachedInput: cached }) };
      } else if (msg.method === "error" && p.willRetry !== true) {
        const error = p.error && typeof p.error === "object" ? p.error : { message: p.message };
        if (typeof error.message === "string" && error.message) lastError = error.message;
      } else if (msg.method === "turn/completed") {
        const turn = p.turn ?? {};
        if (turn.status === "completed") return finish(null);
        const reason = typeof turn.error?.message === "string" && turn.error.message ? turn.error.message : lastError || turn.status || "failed";
        fail(`failed: ${String(reason).slice(0, 300)}`);
      }
    };

    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > CODEX_REVIEW_MAX_STDOUT_BYTES) return fail("output exceeded its limit");
      buffer += chunk.toString("utf8");
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let msg: unknown;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && typeof msg === "object") handle(msg);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2_048); });
    child.on("error", (error) => fail(`could not start: ${describeSpawnFailure(error, launch.cli).message}`));
    child.on("close", (code, exitSignal) => {
      if (!settled) fail(`ended early: codex exited ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`);
    });

    const run = async () => {
      await call("initialize", {
        clientInfo: { name: "openmausbot", title: "Hattera", version: serverVersion() },
        // `environments` on thread/start and turn/start needs it.
        capabilities: { experimentalApi: true },
      });
      write({ method: "initialized", params: {} });
      let effective: Record<string, unknown> | null;
      try {
        effective = plainRecord((await call("config/read", { cwd, includeLayers: false }))?.config);
      } catch (error) {
        if (settled) return;
        // The config can hold secrets: never pass its error along.
        throw new Error(`${CODEX_REVIEW_ENGINE} review could not read Codex configuration. No prompt was sent.`, { cause: error });
      }
      const stillOn = codexStillOn(effective);
      if (stillOn !== null) throw new Error(`${CODEX_REVIEW_ENGINE} review could not turn the ${stillOn} off. Update Codex, or check its own settings. No prompt was sent.`);
      const servers = effective?.mcp_servers ?? {};
      const mounted = plainRecord(servers);
      if (!mounted || Object.values(mounted).some((entry) => plainRecord(entry)?.enabled !== false)) {
        throw new Error(`${CODEX_REVIEW_ENGINE} review could not disable every MCP server in Codex's configuration. No prompt was sent.`);
      }
      let threadConfig: Record<string, unknown> | undefined;
      if (launch.shellExclusions.length) {
        const policy = effective?.shell_environment_policy;
        if (policy !== undefined && policy !== null && !plainRecord(policy)) throw new Error(`${CODEX_REVIEW_ENGINE} review could not confirm its shell environment policy. No prompt was sent.`);
        threadConfig = extendShellExclusions(plainRecord(policy) ?? {}, launch.shellExclusions);
      }
      const started = await call("thread/start", {
        ...(threadConfig ? { config: threadConfig } : {}),
        cwd,
        ...(launch.model ? { model: launch.model } : {}),
        ...(launch.modelProvider ? { modelProvider: launch.modelProvider } : {}),
        ...CODEX_REVIEW_APPROVAL,
        sandbox: "read-only",
        environments: [],
        ephemeral: true,
      });
      if (typeof started?.thread?.id !== "string" || !started.thread.id) throw new Error(`${CODEX_REVIEW_ENGINE} review did not get a thread.`);
      threadId = started.thread.id;
      await call("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt }],
        ...CODEX_REVIEW_APPROVAL,
        sandboxPolicy: { type: "readOnly" },
        environments: [],
      });
    };
    run().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  }));
}

/** Codex persists these values on its native thread. Keep them explicit on
 * start, resume, and every turn so switching modes cannot leave a more
 * permissive sandbox/reviewer stuck to the next request. */
/** Ask and Edits both run Codex's workspace-write sandbox with the person as
 * reviewer: Codex has no narrower "edits only" mode, so the selector never
 * offers Edits for it (supportsApprovalMode) and a stray value asks. */
function namedApprovalParams(mode: Exclude<ApprovalMode, "custom">): CodexApprovalParams {
  if (mode === "full") {
    return {
      thread: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: "danger-full-access",
      },
      turn: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      },
    };
  }
  return {
    thread: {
      approvalPolicy: "on-request",
      approvalsReviewer: mode === "auto" ? "auto_review" : "user",
      sandbox: "workspace-write",
    },
    turn: {
      approvalPolicy: "on-request",
      approvalsReviewer: mode === "auto" ? "auto_review" : "user",
      sandboxPolicy: { type: "workspaceWrite" },
    },
  };
}

/** A confined turn asks like Ask and writes nowhere: it has no environment to
 * write in, and Codex trusts a new folder, and loads the settings in it, as
 * soon as a thread that may write starts there. */
const CONFINED_APPROVAL: CodexApprovalParams = {
  thread: { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only" },
  turn: { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly" } },
};

/** Where Codex found its `mcp_servers`, from the layers of config/read (the
 * highest first). `waiting`: in settings it does not count yet, those of a
 * folder nobody has trusted. `folder`: in any folder's settings. `below`:
 * only in layers under Hattera's own, so the thread can switch it off. */
function mcpServerLayers(layers: unknown) {
  const waiting = new Map<string, Record<string, unknown> | null>();
  const folder = new Set<string>();
  const below = new Set<string>();
  const above = new Set<string>();
  let own = false;
  for (const layer of Array.isArray(layers) ? layers.map(plainRecord) : []) {
    const type = plainRecord(layer?.name)?.type;
    if (type === "sessionFlags") { own = true; continue; }
    for (const [name, entry] of Object.entries(plainRecord(plainRecord(layer?.config)?.mcp_servers) ?? {})) {
      (own ? below : above).add(name);
      if (type === "project") folder.add(name);
      if (typeof layer?.disabledReason === "string") waiting.set(name, plainRecord(entry));
    }
  }
  for (const name of above) below.delete(name);
  return { waiting, folder, below };
}

/** Keep the turn on the complete sandbox resolved by native start/resume. */
function withResolvedSandbox(params: CodexApprovalParams, session: unknown): CodexApprovalParams {
  const requested = plainRecord(params.turn.sandboxPolicy);
  // Named permission profiles own their policy; do not mix both selectors.
  if (!requested) return params;
  const sandbox = plainRecord(plainRecord(session)?.sandbox);
  if (!sandbox || typeof sandbox.type !== "string") {
    throw new Error("Codex did not return its resolved sandbox policy. Update Codex, then retry; the turn was not started because its permissions could not be verified.");
  }
  if (sandbox.type !== requested.type) {
    if (process.platform === "win32" && requested.type === "workspaceWrite" && sandbox.type === "readOnly") {
      throw new Error("Codex resolved workspace-write to read-only on Windows. Set [windows] sandbox = \"elevated\" in this connection's CODEX_HOME/config.toml, then retry.");
    }
    throw new Error("Codex did not apply the requested sandbox mode; cannot safely start the turn.");
  }
  return { ...params, turn: { ...params.turn, sandboxPolicy: sandbox } };
}

function effectiveApprovalPolicy(value: unknown): unknown {
  if (value === "untrusted" || value === "on-request" || value === "never") return value;
  const granular = plainRecord(plainRecord(value)?.granular);
  if (
    granular &&
    typeof granular.mcp_elicitations === "boolean" &&
    typeof granular.rules === "boolean" &&
    typeof granular.sandbox_approval === "boolean" &&
    (granular.request_permissions === undefined || typeof granular.request_permissions === "boolean") &&
    (granular.skill_approval === undefined || typeof granular.skill_approval === "boolean")
  ) {
    return {
      granular: {
        mcp_elicitations: granular.mcp_elicitations,
        rules: granular.rules,
        sandbox_approval: granular.sandbox_approval,
        ...(typeof granular.request_permissions === "boolean"
          ? { request_permissions: granular.request_permissions }
          : {}),
        ...(typeof granular.skill_approval === "boolean"
          ? { skill_approval: granular.skill_approval }
          : {}),
      },
    };
  }
  return "on-request";
}

function effectiveApprovalsReviewer(value: unknown): string {
  return value === "auto_review" || value === "guardian_subagent" ? value : "user";
}

function legacyCustomApprovalParams(config: Record<string, unknown>): CodexApprovalParams {
  const approvalPolicy = effectiveApprovalPolicy(config.approval_policy);
  const approvalsReviewer = effectiveApprovalsReviewer(config.approvals_reviewer);
  const sandbox = config.sandbox_mode === "workspace-write" ||
    config.sandbox_mode === "danger-full-access" ||
    config.sandbox_mode === "read-only"
    ? config.sandbox_mode
    : "read-only";
  let sandboxPolicy: Record<string, unknown>;
  if (sandbox === "danger-full-access") sandboxPolicy = { type: "dangerFullAccess" };
  else if (sandbox === "read-only") sandboxPolicy = { type: "readOnly" };
  else {
    const workspace = config.sandbox_workspace_write && typeof config.sandbox_workspace_write === "object"
      ? config.sandbox_workspace_write as Record<string, unknown>
      : {};
    sandboxPolicy = {
      type: "workspaceWrite",
      ...(Array.isArray(workspace.writable_roots) ? { writableRoots: workspace.writable_roots } : {}),
      ...(typeof workspace.network_access === "boolean" ? { networkAccess: workspace.network_access } : {}),
      ...(typeof workspace.exclude_slash_tmp === "boolean" ? { excludeSlashTmp: workspace.exclude_slash_tmp } : {}),
      ...(typeof workspace.exclude_tmpdir_env_var === "boolean"
        ? { excludeTmpdirEnvVar: workspace.exclude_tmpdir_env_var }
        : {}),
    };
  }
  return {
    thread: { approvalPolicy, approvalsReviewer, sandbox },
    turn: { approvalPolicy, approvalsReviewer, sandboxPolicy },
  };
}

/** config/read is the app-server's parsed, effective config boundary. Keep the
 * remaining wire validation deliberately small so quoted user profile ids are
 * not accidentally reinterpreted or logged as arbitrary config. */
function configuredPermissionProfile(config: Record<string, unknown>): string | null {
  if (typeof config.default_permissions !== "string") return null;
  const profile = config.default_permissions.trim();
  if (!profile || profile.length > 240 || containsControlCharacter(profile)) return null;
  return profile;
}

function customApprovalParams(raw: unknown): CodexApprovalParams {
  const config = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const fallback = legacyCustomApprovalParams(config);
  const permissions = configuredPermissionProfile(config);
  const approvalPolicy = effectiveApprovalPolicy(config.approval_policy);
  const approvalsReviewer = effectiveApprovalsReviewer(config.approvals_reviewer);
  // Codex 0.151 profiles define the sandbox, but approval policy remains an
  // independent setting. Reassert both approval fields so a resumed Full
  // thread cannot keep `never`; omit only the mutually-exclusive sandboxes.
  return permissions
    ? {
        thread: { permissions, approvalPolicy, approvalsReviewer },
        turn: { permissions, approvalPolicy, approvalsReviewer },
        fallback,
      }
    : fallback;
}

function permissionProfileUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:experimental api|invalid params|unknown field|unknown.*permissions|permissions.*(?:unsupported|sandbox)|cannot.*permissions)/i.test(message);
}

/** Keep native instructions and private host paths out of diagnostics while
 * preserving enough of the input shape to debug delivery. The unmodified request is
 * still written to the provider immediately after this log copy is made. */
function codexNativeLogMessage(message: unknown): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  const params = record.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return message;
  if (record.method === "thread/start" || record.method === "thread/resume") {
    return { ...record, params: { ...params, developerInstructions: "[developer instructions omitted]" } };
  }
  if (record.method === "thread/inject_items") {
    return { ...record, params: { ...params, items: "[developer instruction update omitted]" } };
  }
  if (record.method !== "turn/start") return message;
  const input = (params as Record<string, unknown>).input;
  if (!Array.isArray(input)) return message;
  return {
    ...record,
    params: {
      ...params,
      input: input.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const entry = item as Record<string, unknown>;
        return entry.type === "localImage"
          ? { ...entry, path: "[private attachment path omitted]" }
          : item;
      }),
    },
  };
}

/** Sanitize provider responses before the native diagnostic tee. Sensitive
 * request ids outlive the request promise, so a response arriving after its
 * timeout is still omitted rather than becoming a secret-bearing orphan. */
export function codexNativeIncomingLogMessage(
  message: any,
  sensitiveResponseIds: ReadonlySet<number>,
): unknown {
  if (message?.id !== undefined && sensitiveResponseIds.has(message.id)) {
    return {
      jsonrpc: message.jsonrpc,
      id: message.id,
      ...(message.error !== undefined
        ? { error: "[config/read error omitted]" }
        : { result: "[effective config omitted]" }),
    };
  }
  if (message?.method === "item/completed" && message.params?.item?.type === "imageGeneration") {
    return {
      ...message,
      params: {
        ...message.params,
        item: {
          ...message.params.item,
          result: `[generated image omitted · ${String(message.params.item.result ?? "").length} base64 chars]`,
          savedPath: undefined,
        },
      },
    };
  }
  return message;
}

/** Codex's default for one MCP server's tools (codex-rs #17843): "auto"
 * runs without asking only tools the server marks read-only, "approve" runs
 * every tool without asking, "prompt" asks for each call. */
type McpApprovalMode = "approve" | "auto" | "prompt";

/** Every mount is a command Codex starts: URL servers arrive here already
 * behind Hattera's remote proxy (see scopedServer in sendTurn). */
function mountMcpServer(
  appServerArgs: string[],
  env: Record<string, string | undefined>,
  name: string,
  server: StdioMcpSpec,
  approval: McpApprovalMode = "auto",
  /** Settings that are not secret, written into the mount's own `env`
   * table: its process gets them, the shell Codex runs commands in does not. */
  literalEnv: Record<string, string> = {},
  /** Collects every variable name this mount writes into `env`. */
  written: Set<string> = new Set(),
): void {
  const prefix = `mcp_servers.${name}`;
  Object.assign(env, server.env);
  for (const name of Object.keys(server.env)) written.add(name);
  appServerArgs.push(
    "-c", `${prefix}.command=${JSON.stringify(server.command)}`,
    "-c", `${prefix}.args=${JSON.stringify(server.args)}`,
    // Values stay in the child environment; argv contains names only so
    // credentials never appear in process listings or diagnostics.
    "-c", `${prefix}.env_vars=${JSON.stringify(Object.keys(server.env))}`,
  );
  if (Object.keys(literalEnv).length) appServerArgs.push("-c", `${prefix}.env=${tomlInlineTable(literalEnv)}`);
  // Harness-owned servers are pre-quieted; a user-configured server keeps
  // codex's on-request policy so its tool calls become approval cards.
  if (approval !== "prompt") appServerArgs.push("-c", `${prefix}.default_tools_approval_mode="${approval}"`);
}

export const CodexDriver: ProviderDriver<CodexConfig> = {
  driverKind: DRIVER_KIND,
  allowance: codexAllowance,
  metadata: { displayName: "Codex", supportsMultipleInstances: true },
  install: {
    command: {
      darwin: "npm install -g @openai/codex",
      linux: "npm install -g @openai/codex",
      win32: "npm install -g @openai/codex",
    },
    needsNode: true,
    docsUrl: "https://github.com/openai/codex",
    signInCommand: "codex login",
  },
  models: STATIC_CODEX_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<CodexConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const plan = config.authMode === "chatgpt-plan";
    const keyed = config.authMode === "api-key";
    /** The credential a route of Hattera's own puts in the environment. */
    const routeSecrets = plan ? ["OPENMAUSBOT_CHATGPT_TOKEN"] : keyed ? [CODEX_API_KEY_ENV] : [];
    const routeArgs = (env: Record<string, string | undefined>, model: string | null | undefined) => plan ? chatgptPlanCodexArgs()
      : keyed ? codexApiKeyArgs() : config.managed ? managedCodexArgs(config.managed) : codexLocalProviderArgs(env, model);
    const routeSelection = (model: string | undefined) => config.managed ? { model, modelProvider: "openmaus_company" }
      : plan ? { model, modelProvider: "openai_chatgpt_plan" }
      : keyed ? { model, modelProvider: "openai_api_key" } : decodeCodexSelection(model);
    const planUnavailable = plan && (hostedWorkspaceConfigured() || cloudHomeConfigured())
      ? "ChatGPT plan sign-in for hosted Pro requires OpenAI's hosted-app approval. Use a Company model or API key until that integration is approved; the local desktop flow cannot be used here."
      : undefined;
    // Provider homes are excluded from portable backups and Move to Cloud.
    const planDirectory = join(DATA_DIR, "providers", "chatgpt-plan", createHash("sha256").update(instanceId).digest("hex"));
    const childEnv = (): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        ...input.environment,
        PATH: augmentedPath(),
        NPM_CONFIG_LOGLEVEL: "error",
      };
      // The CLI owns its own ChatGPT login; a leaked API key silently flips
      // billing to pay-as-you-go (agentcal).
      delete env.OPENAI_API_KEY;
      // The harness process may hold workspace credentials (xai/box/voice
      // keys, env-injected at boot); none of them are this CLI's to see.
      stripWorkspaceCredentialEnv(env);
      delete env.OPENMAUSBOT_CHATGPT_TOKEN;
      if (plan) env.CODEX_HOME = join(planDirectory, "codex");
      // Never another engine's: only the key saved for this entry.
      delete env[CODEX_API_KEY_ENV];
      if (keyed) {
        // A home of its own: the person's ChatGPT login and their own model
        // providers have no part in a turn billed to the key.
        env.CODEX_HOME = join(DATA_DIR, "providers", "codex-api-key", createHash("sha256").update(instanceId).digest("hex"));
        mkdirSync(env.CODEX_HOME, { recursive: true, mode: 0o700 });
        if (input.environment[CODEX_API_KEY_ENV]) env[CODEX_API_KEY_ENV] = input.environment[CODEX_API_KEY_ENV];
      }
      return env;
    };
    const catalogEnv = childEnv();
    const planAuth = plan ? new ChatGptPlanAuthController({ directory: planDirectory }) : null;
    let planGeneration = 0;
    let planSigningOut = false;
    let disposed = false;
    let planWarning: string | undefined;
    let models = plan ? { default: "", options: [] } : config.managed ? { default: config.managed.models[0], options: config.managed.models.map(id => ({ id, label: id })) } : STATIC_CODEX_MODELS;
    const refreshModels = async (preserveExisting = false) => {
      if (config.managed) return;
      if (planAuth) {
        const generation = planGeneration;
        const kept = preserveExisting && models.options.length > 0 ? models : null;
        if (!kept) models = { default: "", options: [] };
        try {
          if (!planUnavailable && !planSigningOut && !disposed) {
            const catalog = await planAuth.models();
            if (generation === planGeneration && !planSigningOut && !disposed && (!kept || catalog.options.length)) models = catalog;
          }
        } catch (error) {
          // A deferred refresh keeps the list already being served. An
          // explicit refresh still clears first and reports the error.
          if (!kept) throw error;
        }
      } else {
        try {
          const resolved = await readCodexModelCatalog(catalogEnv, fetch, config.cli);
          // A local model is its own provider, which this entry never uses.
          const options = keyed ? resolved.options.filter((option) => decodeCodexSelection(option.id).modelProvider === OFFICIAL_CODEX_PROVIDER) : resolved.options;
          if (options.length) models = { ...resolved, options };
        } catch {
          // Keep the last usable catalog when a local provider is down.
        }
      }
      try { writeStartupModelCache(instanceId, models); } catch { /* derived cache */ }
    };
    // A revoked grant or a temporary catalog outage must leave the account
    // reachable in Settings for reconnect; it must not become a shadow.
    // A later start serves the saved list and refreshes behind listen.
    let startupModelRefresh: Promise<void> | null = null;
    if (config.managed) {
      await refreshModels();
    } else {
      startupModelRefresh = (await openStartupModelCatalog({
        instanceId,
        use: (catalog) => { models = catalog; },
        current: () => models,
        refresh: async () => {
          if (planAuth) {
            try { await refreshModels(laterStartup()); } catch { /* Explicit refresh reports the error. */ }
          } else await refreshModels();
        },
      }))?.pending ?? null;
    }
    // Codex's own ChatGPT login (not ChatGPT plan, whose tokens Hattera
    // holds, nor Company routing) can be refused by OpenAI while `codex login
    // status` still reports it. A refusal marks it the way a rejected API key
    // is marked (key-rejections.ts): its credential home, plus the stored
    // auth file, so a sign-in made anywhere else starts over. A later turn
    // that succeeds, a new sign-in and sign-out clear it. Only a stored
    // ChatGPT login is marked: an API-key login (`codex login --with-api-key`)
    // cannot be fixed by the ChatGPT sign-in Settings offers.
    const ownLogin = !plan && !keyed && !config.managed;
    // No model means the catalog's default, which is provider-qualified when
    // config.toml picks another provider.
    const onOfficialProvider = (model: string | undefined) =>
      decodeCodexSelection(model || models.default).modelProvider === OFFICIAL_CODEX_PROVIDER;
    const loginMark = (): [string, string] | null => {
      const home = ownLogin ? codexHome(childEnv()) : null;
      if (!home) return null;
      let stored = "";
      try { stored = readFileSync(join(home, "auth.json"), "utf8"); } catch { return null; /* keyring, or none */ }
      try {
        const auth = JSON.parse(stored) as { auth_mode?: unknown; tokens?: unknown };
        const chatgpt = typeof auth.auth_mode === "string" ? /chatgpt/i.test(auth.auth_mode) : Boolean(auth.tokens);
        if (!chatgpt) return null;
      } catch { return null; }
      return [`codex-login:${home}`, stored];
    };
    const loginRefused = () => { const mark = loginMark(); if (mark) noteKeyRejected(...mark); };
    const loginAccepted = (mark = loginMark()) => { if (mark) noteKeyAccepted(...mark); };
    const loginRejected = () => { const mark = loginMark(); return mark !== null && keyRejected(...mark); };
    const authenticationOptions = {
      cli: config.cli,
      environment: childEnv,
      signInRejected: loginRejected,
      onAuthenticated: async () => { loginAccepted(); await refreshModels(); },
    };
    const deviceAuthentication = new CodexDeviceAuthController(authenticationOptions);
    const browserAuthentication = new CodexBrowserAuthController(authenticationOptions);
    const defaultAuthentication = config.authMode === "browser-cli" ? browserAuthentication : deviceAuthentication;
    let activeAuthentication = defaultAuthentication;
    const listeners = new Set<RuntimeEventListener>();
    interface Turn {
      stop: () => Promise<boolean>;
      /** Fold new user input into the running native turn (turn/steer).
       * "refused" when this attempt has nothing steerable; the caller
       * queues. "indeterminate" when delivery happened but the answer did
       * not come back — the caller must not re-queue those words. */
      steer?: (text: string) => Promise<SteerOutcome>;
      /** The adapter's finishTurn for this attempt (contracts.ts). */
      finish?: () => Promise<boolean>;
      turnId: string;
      asks: Map<string, CodexAskFinish>;
    }
    const active = new Map<string, Turn>();
    const kept = (input.keptAnswers ?? new KeptAnswers()).forEngine(instanceId);

    const emit = (event: RuntimeEvent) => {
      for (const l of Array.from(listeners)) l(event);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });

    const PLAN_MODEL_UNAVAILABLE = "This model is not available to the selected ChatGPT plan. Refresh models and choose a listed model; API billing will not be used.";
    /** A Company turn or review needs an approved model and its credentials. */
    const assertRouteReady = (model: string | undefined) => {
      if (keyed && !input.environment[CODEX_API_KEY_ENV]) throw new Error(NO_OPENAI_KEY);
      if (!config.managed) return;
      // One blanket refusal hides which prerequisite broke; name it so the
      // person can fix the actual gap instead of reconnecting blind.
      if (!model) {
        throw new Error("Company model access is unavailable: no model is selected. Reconnect your organization; personal billing will not be used.");
      }
      if (!config.managed.models.includes(model)) {
        throw new Error("Company model access is unavailable: " + model + " is not approved for your organization. Reconnect your organization; personal billing will not be used.");
      }
      if (!input.environment.OPENMAUSBOT_COMPANY_API_KEY) {
        throw new Error("Company model access is unavailable: OPENMAUSBOT_COMPANY_API_KEY is missing. Reconnect your organization; personal billing will not be used.");
      }
      if (!input.environment.CODEX_HOME) {
        throw new Error("Company model access is unavailable: CODEX_HOME is missing. Reconnect your organization; personal billing will not be used.");
      }
    };

    const sendTurn = async (turn: SendTurnInput) => {
      if (startupModelRefresh) await startupModelRefresh;
      turn = { ...turn, toolScope: assertToolScopeSupported(DRIVER_KIND, turn.toolScope) };
      const generation = planGeneration;
      const assertPlanCurrent = () => {
        if (disposed) throw new Error("This provider was removed. Select a connected account and send again.");
        if (planAuth && (planSigningOut || generation !== planGeneration)) throw new Error("The ChatGPT account changed while this message was preparing. Select a connected account and send again.");
      };
      assertPlanCurrent();
      if (planUnavailable) throw new Error(planUnavailable);
      const planToken = planAuth ? await planAuth.accessToken() : undefined;
      assertPlanCurrent();
      if (planAuth) {
        if (!turn.model || !models.options.some(model => model.id === turn.model)) {
          await refreshModels();
          assertPlanCurrent();
          if (!turn.model || !models.options.some(model => model.id === turn.model)) throw new Error(PLAN_MODEL_UNAVAILABLE);
        }
        mkdirSync(join(planDirectory, "codex"), { recursive: true, mode: 0o700 });
      }
      assertRouteReady(turn.model);
      // One driver instance serves many threads. Interrupt state belongs to
      // this turn so activity elsewhere cannot cancel or revive its retry.
      let stopRequested = false;
      let promptSubmitted = false;
      let recoveredMissingSession = false;
      // Wakes a retry backoff the moment Stop arrives, so the turn settles
      // now rather than after the full wait.
      const stopSignal = new AbortController();
      const { threadId } = turn;
      // The app-server process and its stop handle belong to the session, so
      // two keys on one thread run side by side and stop separately.
      const key = sessionKeyOf(turn);
      // Direct adapter callers predating the per-bot selector retain the
      // instance's legacy fullAuto setting. Harness turns always send an
      // explicit mode, which takes precedence.
      const approvalMode: ApprovalMode = turn.approvalMode ?? (config.fullAuto ? "full" : "ask");
      for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
        if ("url" in server) continue;
        const reserved = Object.keys(server.env).find(isHarnessOwnedMcpEnvName);
        if (reserved) {
          throw new Error(`Custom MCP server “${name}” cannot set reserved environment variable “${reserved}”`);
        }
      }
      // Any other level lets Codex or its reviewing model say yes.
      if (turn.guestConfined && approvalMode !== "ask") throw new Error("This turn runs only in Ask.");
      let autoAcceptPermissions = approvalMode === "full";
      if (active.has(key)) throw new Error("a turn is already running in this session");
      const turnId = newId();
      // a retry relaunches the whole app-server; the backoff is scaled down in
      // tests so a fake's transient failures don't stall real seconds
      const retryScale = Number(process.env.FAKE_CODEX_RETRY_SCALE ?? "1");

      // Only a turn on the official provider says anything about Codex's
      // ChatGPT login: a custom provider's 401 is its own key's, and its
      // success proves nothing about ChatGPT. No model means the catalog's
      // default, which is provider-qualified when config.toml picks another.
      const chatgptTurn = ownLogin && onOfficialProvider(turn.model);
      let launched = false;
      /** A launch that threw before its process was there to end the turn. */
      const launchFailed = (error: unknown) => {
        const held = active.get(key);
        // Ended already, or another turn's.
        if (launched ? held?.turnId !== turnId : held) return;
        active.delete(key);
        if (!launched) emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({ ...base(threadId, turnId), type: "runtime.error", message: `${error instanceof Error ? error.message : String(error)}${turn.confinedWhy ? ` ${turn.confinedWhy}` : ""}` });
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "launch_failed", cost: null });
      };
      const launchAttempt = async (attempt: number): Promise<void> => {
        const env = childEnv();
        if (planToken) env.OPENMAUSBOT_CHATGPT_TOKEN = planToken;
        // Every connection stands behind Hattera's gate, and the thread's
        // `mcp_servers` has no other: a tool selection, or a confined turn (which
        // has each connection whole when the bot has no selection).
        const gated = turn.toolScope !== undefined || turn.guestConfined === true;
        const appServerArgs = ["app-server", ...routeArgs(env, turn.model), ...codexToolSurfaceArgs(),
          // Native snapshots can restore inherited variables after the shell
          // policy has filtered them. Scoped MCP gate settings must stay private.
          // Codex asks the model after a second, with or without the tools of
          // its connections, and each one starts slower behind the gate. One
          // that never answers costs a turn this whole wait.
          ...(gated ? ["-c", "features.shell_snapshot=false", "-c", "mcp_optional_startup_grace_ms=5000"] : []),
          // A guest-driven turn (SendTurnInput.guestConfined): no shell and
          // no file reads, whatever the person's own config says (-c wins
          // over config files). The turn also starts with no environment.
          ...(turn.guestConfined ? GUEST_CONFINED_CODEX_ARGS
            : hasHatteraHelpers(turn.integrations?.agents) && !codexHasOwnHelpers(env, turn.cwd ?? homedir()) ? CODEX_HELPERS_OFF_ARGS : []),
          // Text from outside (SendTurnInput.outsideText): none of the
          // person's own Codex apps either, as for a review.
          ...(turn.outsideText ? [...CODEX_REVIEW_ARGS, ...CODEX_MEMORY_OFF_ARGS] : [])];
        // What the environment holds before any MCP mount writes to it, and
        // every name the mounts write.
        const baseEnv = new Map(Object.entries(env).filter(([, value]) => value !== undefined));
        const mountedNames = new Set<string>();
        const selectedMcp = new Map<string, StdioMcpSpec>();
        const selectedApprovals = new Map<string, McpApprovalMode>();
        /** Mounts whose big catalog is searched (plan turns' URL servers). */
        const directoryMounts = new Set<string>();
        /** Each mount's settings that are not secret (mountMcpServer's literalEnv). */
        const literalEnvs = new Map<string, Record<string, string>>();
        const scopedServer = (name: string, mountName: string, server: McpServerSpec): StdioMcpSpec | null => {
          if (!canUseMcpServer(turn.toolScope, name)) return null;
          // Every URL server is reached through Hattera's remote proxy,
          // on every Codex login, never by Codex's own MCP client: the proxy
          // opens the connection with the same minimal handshake as Settings
          // → Test (mcp-http.ts). Codex's own client adds capability fields
          // (codex-cli 0.160.1 sends elicitation.form/url; rmcp 3.2's form
          // capability can carry schemaValidation) that a strict server
          // refuses: a Voluum server answered "Unrecognized field
          // 'schemaValidation'", Codex started the thread without its tools,
          // and every call came back "Tool not found" while Settings → Test
          // listed 100+ tools. The proxy also speaks SSE, which Codex does not.
          // Only a turn on Codex's own sign-in, with a model of its own
          // provider, has its hosted tool_search, so only there the catalog
          // passes through whole. On a plan (chatgptPlanCodexArgs), another
          // provider's model and a company's own address, where it
          // was seen to list all of a server's tools, a URL server is
          // searched through the proxy's tool directory.
          const directory = !chatgptTurn && "url" in server;
          if (!gated && !("url" in server)) return server;
          // One Hattera cannot mount is left out, unless it was selected.
          if (turn.toolScope === undefined && !mcpStdioServer(server)) return null;
          const hash = createHash("sha256").update(mountName).digest("hex");
          // A proxy's network settings come from the environment Codex runs
          // with: Codex itself starts MCP children with only a few names.
          const proxy = !gated
            ? mcpStdioServer(server, { nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(directory ? { directory: { name } } : {}), configEnvName: `OMB_REMOTE_MCP_CONFIG_${hash}`, sourceEnv: env })
            : gateServer({ name, server, threadId, budget: 0, toolScope: turn.toolScope ?? { allow: [`mcp:${name}:*`] }, toolsOnly: turn.guestConfined === true, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
              configEnvName: `OMB_GATE_CONFIG_${hash}`, directory, sourceEnv: env });
          if (proxy && directory) directoryMounts.add(mountName);
          if (!proxy) return null;
          // The proxy's own network switches go in its env table, so the
          // shell keeps the person's NO_PROXY and never gets the switch. A
          // gate already carries them inside its private record.
          const shared = { ...proxy.env };
          if (!gated) {
            const literal = Object.fromEntries(Object.entries(shared).filter(([key]) => PROXY_LITERAL_ENV.includes(key)));
            for (const key of PROXY_LITERAL_ENV) delete shared[key];
            if (Object.keys(literal).length) literalEnvs.set(mountName, literal);
          }
          return { command: proxy.command, args: proxy.args ?? [], env: shared };
        };
        const mountSelected = (name: string, mountName: string, server: McpServerSpec, wanted: McpApprovalMode = "auto") => {
          // A confined turn asks for every connection but Hattera's own.
          const approval = turn.guestConfined && name !== "agents" ? "prompt" : wanted;
          const selected = scopedServer(name, mountName, server);
          if (selected) {
            selectedMcp.set(mountName, selected);
            selectedApprovals.set(mountName, approval);
            mountMcpServer(appServerArgs, env, mountName, selected, approval, literalEnvs.get(mountName), mountedNames);
            // The person may have one of the same name, switched off.
            if (gated) appServerArgs.push("-c", `mcp_servers.${mountName}.enabled=true`);
            if (gated && approval === "prompt") appServerArgs.push("-c", `mcp_servers.${mountName}.default_tools_approval_mode="prompt"`);
          }
        };
        if (turn.integrations?.composio) {
          mountSelected("composio", "openmausbot_connectors", turn.integrations.composio);
        }
        if (turn.integrations?.agents) {
          // Hattera's own coordination tools never ask, as on Claude
          // (mcp__agents is pre-allowed): "auto" quiets only read-only tools,
          // so coordinate_bots raised a card on every hand-off and an
          // unattended Chief's job died when the card timed out. A teammate's
          // own work still follows its own level; computer, browser,
          // connector and custom servers keep their approvals.
          mountSelected("agents", "agents", turn.integrations.agents, "approve");
        }
        if (turn.integrations?.localComputer) {
          // The host daemon and isolated Local VM both arrive as a direct Cua
          // Driver stdio MCP server. Codex sees the same computer tool surface.
          mountSelected("computer", "computer", turn.integrations.localComputer);
        }
        if (turn.integrations?.browser) {
          mountSelected("browser", "browser", turn.integrations.browser);
        }
        if (turn.integrations?.data) {
          mountSelected("data", "data", turn.integrations.data);
        }
        // A custom server named like one in the user's own config.toml would
        // be merged with it by the `-c` override — a stdio command over a
        // remote url is "invalid configuration" and kills the turn before the
        // model is asked. Such a server mounts under a name of its own.
        const declaredInCodexConfig = codexConfigMcpServerNames(env);
        for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
          const mountName = mountedMcpServerName(name, declaredInCodexConfig);
          if (mountName !== name) noteRenamedMcpServer(name, mountName);
          mountSelected(name, mountName, server, "prompt");
        }
        if (turn.integrations?.phone) {
          if (gated) {
            mountSelected("phone", "openmausbot_phone", turn.integrations.phone);
          } else {
          const bridge = turn.integrations.phone;
          Object.assign(env, bridge.env);
          for (const name of Object.keys(bridge.env)) mountedNames.add(name);
          const prefix = "mcp_servers.openmausbot_phone";
          appServerArgs.push(
            "-c", `${prefix}.command=${JSON.stringify(bridge.command)}`,
            "-c", `${prefix}.args=${JSON.stringify(bridge.args)}`,
            "-c", `${prefix}.env_vars=${JSON.stringify(Object.keys(bridge.env))}`,
            "-c", `${prefix}.default_tools_approval_mode="auto"`,
          );
          }
        }

        // After every mount, so none of them is switched off. A name with a
        // dot cannot be written this way (Codex splits there); the thread's
        // own table switches that one off.
        if (gated) {
          for (const name of declaredInCodexConfig) if (!selectedMcp.has(name) && !/[.=]/.test(name)) appServerArgs.push("-c", `mcp_servers.${name}.enabled=false`);
        }

        // Codex hands its MCP children their variables from the one
        // environment it also runs shell commands in. Every variable a mount
        // writes there (a command server's token, a harness mount's
        // capability, a gate's or remote proxy's private record, which holds
        // a URL server's header values) is excluded from that shell below,
        // and shell snapshots, which can restore what the policy removed,
        // are off.
        // Not excluded: a value the environment already held that a mount
        // passes along unchanged (the person's proxy settings), and the few
        // variables no shell works without. ELECTRON_RUN_AS_NODE is never the
        // person's setting, so it is excluded wherever a mount sets it.
        const mountedEnv = [...mountedNames].filter((name) => env[name] !== undefined && !SHELL_ESSENTIALS.has(name) && !name.startsWith("LC_")
          && (name === "ELECTRON_RUN_AS_NODE" || baseEnv.get(name) !== env[name]));
        const privateEnv = [...new Set([
          ...(gated ? ["OMB_GATE_CONFIG_*"] : []),
          ...PRIVATE_ENV_FAMILIES.filter((family) => mountedEnv.some((name) => name.startsWith(family))).map((family) => `${family}*`),
          ...mountedEnv.filter((name) => !PRIVATE_ENV_FAMILIES.some((family) => name.startsWith(family))).sort(),
        ])];
        // Records this turn writes for the gate or a searched server
        // never run without proof that snapshots are off. The rest was there
        // before that guarantee, so a Codex that cannot say keeps working,
        // only with the exclusions.
        const provenPrivateEnv = gated || directoryMounts.size > 0;
        if (privateEnv.length && !gated) appServerArgs.push("-c", "features.shell_snapshot=false");

        // For a gated turn: the thread's own table of servers, filled once the
        // effective configuration is known.
        const selectionConfig: { config?: Record<string, unknown> } = {};

        const commandCwd = permissionLaunchCwd(turn.cwd ?? homedir());
        const child = spawnCli(config.cli, appServerArgs, {
          cwd: turn.cwd ?? homedir(),
          env,
          stdio: ["pipe", "pipe", "pipe"],
        }, { threadId: turn.threadId });

      let abandoned = false;
      let codexThreadId: string | null = null;
      let codexTurnId: string | null = null;
      let startingNativeTurn = false;
      const earlyNotifications: any[] = [];
      const state = {
        settled: false,
        /** Codex shortened the conversation during this turn */
        compacted: false,
        lastError: "",
        // whether lastError went out marked setup (a sign-in to fix)
        lastErrorSetup: false,
        // an error Codex said it would retry itself (willRetry), kept only
        // to explain a turn that then fails without words of its own
        retryError: "",
        // Codex started recovering its model provider's sign-in this turn
        authRecovery: false,
        lastText: "",
        sawStreamDelta: false,
        // codex reports token usage as a running total for this app-server
        // process. The harness wants this turn's figure: the total minus
        // whatever the process already carried before turn/start (a resumed
        // thread may restore earlier usage), banked on settle.
        usage: undefined as TokenUsage | undefined,
        usageBaseline: undefined as (TokenUsage & { cachedInput: number }) | undefined,
      };

      const asks = new Map<string, CodexAskFinish>();
      let nextId = 1;
      const sensitiveResponseIds = new Set<number>();
      const rpcPending = new Map<number, {
        resolve: (v: any) => void;
        reject: (e: Error) => void;
      }>();

      const send = (obj: unknown) => {
        try {
          child.stdin.write(JSON.stringify(obj) + "\n");
        } catch {}
        appendNative(threadId, {
          dir: "out",
          source: "codex.app-server",
          msg: codexNativeLogMessage(obj),
        });
      };
      const request = (method: string, params: unknown, timeoutMs = 60_000) =>
        new Promise<any>((resolve, reject) => {
          const id = nextId++;
          if (method === "config/read") sensitiveResponseIds.add(id);
          // a wedged app-server can accept stdin and never reply; without this
          // the handshake await hangs forever and the bot stays busy for good
          const limit = awakeLimit(timeoutMs, () => {
            if (rpcPending.delete(id)) reject(new Error(`codex ${method} timed out after ${timeoutMs}ms`));
          });
          rpcPending.set(id, {
            resolve: (v) => {
              limit.cancel();
              if (method === "thread/start" || method === "thread/resume") {
                // Notifications can follow the thread response in the same
                // stdout chunk, before the handshake await resumes.
                const returnedId = v?.thread?.id;
                const requestedId = method === "thread/resume"
                  && params && typeof params === "object" && "threadId" in params
                  ? params.threadId : null;
                if (typeof returnedId === "string" && returnedId) codexThreadId = returnedId;
                else if (typeof requestedId === "string" && requestedId) codexThreadId = requestedId;
              }
              if (method === "turn/start") {
                if (typeof v?.turn?.id !== "string" || !v.turn.id) {
                  reject(new Error("Codex did not return a native turn id"));
                  return;
                }
                // Bind synchronously: a single stdout chunk can contain the
                // response, streamed events, completion and a late request.
                codexTurnId = v.turn.id;
                startingNativeTurn = false;
                for (const notification of earlyNotifications.splice(0)) {
                  if (state.settled) break;
                  handleNotification(notification);
                }
              }
              resolve(v);
            },
            reject: (e) => {
              limit.cancel();
              reject(e);
            },
          });
          send({ jsonrpc: "2.0", id, method, params });
        });

      let stopping: Promise<boolean> | undefined;
      const terminate = () => stopping ??= killCliTree(child).then((stopped) => {
        if (!stopped) stopping = undefined;
        return stopped;
      });
      let completeStoppedTurn: (() => void) | undefined;
      // Stop asks the app-server to end the turn itself before any process
      // signal. Killing first surfaced routine stops as "codex exited null
      // (signal SIGTERM) before turn/completed"; the protocol interrupt keeps
      // the session the authority, and the kill below is only escalation for
      // a server that will not answer. settle() runs with state.settled
      // already true, so ordinary completion still tears down immediately.
      let interruptRequested = false;
      const stop = async () => {
        stopRequested = true;
        stopSignal.abort();
        if (!state.settled && !interruptRequested && codexThreadId && codexTurnId &&
            child.exitCode === null && child.signalCode === null) {
          interruptRequested = true;
          const graceMs = Math.max(1, Number(process.env.FAKE_CODEX_INTERRUPT_GRACE_MS ?? 750) || 750);
          try {
            await request("turn/interrupt", { threadId: codexThreadId, turnId: codexTurnId }, graceMs);
          } catch {
            // Old CLI without the method, or a wedged server: escalate below.
          }
          const deadline = Date.now() + graceMs;
          while (!state.settled && Date.now() < deadline) {
            await new Promise((wake) => setTimeout(wake, 15));
          }
          // Protocol completion is not process termination. In particular,
          // sign-out must wait until the child holding its token has exited.
        }
        const stopped = await terminate();
        if (stopped) completeStoppedTurn?.();
        return stopped;
      };

      const settle = async (ok: boolean, stopReason: string | null) => {
        if (state.settled) return;
        state.settled = true;
        for (const finish of Array.from(asks.values())) finish("deny", "Hattera: the turn ended", "system");
        for (const p of rpcPending.values()) p.reject(new Error("turn settled"));
        rpcPending.clear();
        const complete = () => {
          if (active.get(key)?.stop !== stop) return;
          active.delete(key);
          emit({ ...base(threadId, turnId), type: "turn.completed", ok, stopReason, cost: null, ...(state.usage ? { usage: state.usage } : {}) });
        };
        completeStoppedTurn = complete;
        if (!(await stop())) {
          emit({ ...base(threadId, turnId), type: "runtime.error", message: "codex did not shut down after termination was requested" });
        }
      };

      // Live steering folds new input into the running turn without ending
      // it. expectedTurnId is the protocol's precondition: a turn that moved
      // on (or a CLI without turn/steer) answers with an explicit RPC error,
      // which becomes "refused" here so the caller queues for the next turn —
      // the child is never killed to steer. A timeout after delivery, a dead
      // transport, or a turn that settles while the answer is in flight is
      // "indeterminate": the words may already be running, so the caller must
      // not re-queue them.
      const steerActiveTurn = async (text: string): Promise<SteerOutcome> => {
        if (state.settled || abandoned || stopRequested || finishing || !codexThreadId || !codexTurnId) return "refused";
        if (child.exitCode !== null || child.signalCode !== null) return "refused";
        try {
          steered = true;
          const steerTimeoutMs = Math.max(1, Number(process.env.FAKE_CODEX_STEER_TIMEOUT_MS ?? 10_000) || 10_000);
          await request("turn/steer", {
            threadId: codexThreadId,
            input: [{ type: "text", text }],
            expectedTurnId: codexTurnId,
          }, steerTimeoutMs);
          return "steered";
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (state.settled || message.includes("timed out")) return "indeterminate";
          return "refused";
        }
      };

      /** The items this native turn has started and not ended. */
      const running = new Map<string, string>();
      /** Words sent into this turn: Codex does not say when its model reads them. */
      let steered = false;
      let finishing = false;
      // Codex has one way to end a turn early, turn/interrupt. Sent while the
      // tool call that finished the work is still being answered, it stops the
      // turn before the next model call and still reports what the last one
      // used. It also leaves "aborted by user" on that tool call, so the
      // conversation is told the truth after it (FINISHED_NOTE). An app-server
      // that cannot take that note refuses the method by name: its turn is
      // left alone. So is one with another tool at work, which would be cut.
      const finishActiveTurn = async (): Promise<boolean> => {
        const at = { threadId: codexThreadId, turnId: codexTurnId };
        const only = () => !state.settled && !abandoned && !stopRequested && !steered && !asks.size
          && codexTurnId === at.turnId && running.size === 1 && [...running.values()][0] === "mcpToolCall";
        if (!at.threadId || !at.turnId || !only()) return false;
        const graceMs = Math.max(1, Number(process.env.FAKE_CODEX_INTERRUPT_GRACE_MS ?? 750) || 750);
        const takesNotes = await request("thread/inject_items", { threadId: at.threadId, items: [] }, graceMs)
          .then(() => true, (error: Error) => /must not be empty/i.test(error.message));
        if (!takesNotes || !only()) return false;
        finishing = true;
        try {
          await request("turn/interrupt", at, graceMs);
        } catch (error) {
          // Settled meanwhile: it ended as asked. Unanswered: it may yet.
          if (!state.settled && !(error instanceof Error && error.message.includes("timed out"))) finishing = false;
        }
        return finishing;
      };

      // server→client approval request → canonical request.opened
      // Host-scope tagging mirrors claude.ts: when this turn mounts the real
      // Mac (not a VM), every card carries approvalScope so the harness's
      // local-computer-block backstop applies to remembered always-allows.
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      const handleServerRequest = (msg: any) => {
        const method = msg.method as string;
        const params = msg.params ?? {};
        const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
        const isMcpElicitation = method === "mcpServer/elicitation/request";
        const isLegacyMcpPermission =
          method === "mcpServer/elicitation/request" &&
          params?._meta?.codex_approval_kind === "mcp_tool_call";
        const mcpAppApproval = isMcpElicitation ? mcpAppApprovalForm(params) : null;
        const isMcpPermission = isLegacyMcpPermission || mcpAppApproval !== null;
        const isQuestion = method === "item/tool/requestUserInput";
        const isAdditionalPermission = method === "item/permissions/requestApproval";
        const isPermission = legacy || isMcpPermission || isAdditionalPermission ||
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval";
        // A normal MCP elicitation is a form or URL asking for real user input,
        // not a permission. We cannot safely synthesize its structured answer.
        // Unknown future server requests also fail closed instead of being
        // mistaken for commands and accepted by Full Access.
        if (!isQuestion && !isPermission) {
          if (isMcpElicitation) {
            send({ jsonrpc: "2.0", id: msg.id, result: { action: "decline" } });
            emit({ ...base(threadId, turnId), type: "runtime.notice", message: declinedFormNote(params) });
          } else {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Unsupported server request: ${method}` },
            });
          }
          return;
        }
        // The whole set rides one card, answered per id: the protocol pairs
        // each question with its own id, and the card's single reply is
        // mapped back block by block (or as the flat single-question
        // fallback). The only refusal left is an ask with nothing answerable
        // — #1237 is closed: a bundle no longer copies one answer into
        // every id.
        const protocolQuestions = isQuestion ? parseProtocolAskQuestions(params.questions) : null;
        if (isQuestion && !protocolQuestions) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32602,
              message: Array.isArray(params.questions)
                ? "ask needs at least one answerable question — a string id and question text each; this request sent none."
                : "ask needs params.questions to be an array of questions, each with a string id and question text.",
            },
          });
          return;
        }
        // Codex asks 'Allow the <server> MCP server to run tool "<tool>"?'.
        // The tool is everything from the first quote to the closing `"?`,
        // so a tool named `web_search" …` cannot pass for web_search.
        const mcpMessage = typeof params.message === "string" ? params.message : "";
        const mcpTool = isLegacyMcpPermission ? / to run tool "(.*)"\?$/.exec(mcpMessage)?.[1] : undefined;
        // A searched server (mcp-directory.ts): its catalog reads run no
        // tool and pass without a card, as the tools/list they replace did,
        // but only when Codex asks about exactly them; call_tool is shown as
        // the tool it runs.
        const searchedServer = isLegacyMcpPermission && typeof params.serverName === "string" && directoryMounts.has(params.serverName);
        const asksAbout = (tool: string) => mcpMessage === `Allow the ${params.serverName} MCP server to run tool "${tool}"?`;
        if (searchedServer && (asksAbout(SEARCH_TOOL) || asksAbout(DESCRIBE_TOOL))) {
          send({ jsonrpc: "2.0", id: msg.id, result: { action: "accept", content: {} } });
          return;
        }
        const runs = searchedServer && asksAbout(CALL_TOOL) ? directoryCallTarget(CALL_TOOL, params._meta?.tool_params) : undefined;
        const tool =
          mcpAppApproval
            ? mcpAppApproval.tool
            : isLegacyMcpPermission
            ? (runs ?? mcpTool ?? "mcp")
            : isAdditionalPermission
              ? "permissions"
            : method === "item/fileChange/requestApproval" || method === "applyPatchApproval"
            ? "edit"
            : isQuestion
              ? "ask_user"
              : "shell";
        // A file change that names a root asks for writes under it for the rest
        // of the session. The protocol has no yes for this one change, so it
        // is offered as the lasting yes it is.
        const grantRoot = (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") &&
          typeof params.grantRoot === "string" && params.grantRoot ? params.grantRoot : null;
        // Kept here because Codex's own grant may end with its process, one
        // per turn, and matched by the folder it names.
        const rootAsk: AskedAction = { tool, input: {}, keys: grantRoot ? [`folder:${grantRoot}`] : [],
          summary: typeof params.reason === "string" ? params.reason : grantRoot ?? tool };
        const rootChoices = grantRoot && !controlsHost
          ? kept.offers(turn, rootAsk, [{ id: GRANT_ROOT_ID, scope: { kind: "folder-edits", folder: grantRoot }, lasts: "conversation" }]) : [];
        const lastingAllows = rootChoices.length ? rootChoices : undefined;
        const permissionResult = (allow: boolean) =>
          isMcpPermission
            ? allow
              ? (mcpAppApproval?.allowResult ?? { action: "accept", content: {} })
              : { action: "decline" }
            : isAdditionalPermission
              ? { permissions: allow ? grantedPermissions(params.permissions) : {}, scope: "turn" }
              : { decision: allow ? (legacy ? "approved" : "accept") : legacy ? "denied" : "decline" };
        const rootKept = lastingAllows ? kept.covering(turn, rootAsk) : null;
        if (rootKept) kept.used(rootKept, rootAsk);
        if (isPermission && (rootKept || (autoAcceptPermissions && !grantRoot))) {
          return send({
            jsonrpc: "2.0",
            id: msg.id,
            result: permissionResult(true),
          });
        }
        const requestId = newId();
        const summary =
          isAdditionalPermission
            ? additionalPermissionSummary(params.permissions, params.reason)
            : isMcpPermission
            ? (mcpAppApproval?.summary ?? (runs ? `Allow the ${params.serverName} MCP server to run tool ${JSON.stringify(runs)}?`
              : typeof params.message === "string" ? params.message : "MCP access requested"))
            : typeof params.command === "string"
            ? params.command
            : protocolQuestions
              ? protocolQuestions.map(({ question }) => question.question).join(" · ")
            : Array.isArray(params.questions)
              ? params.questions.map((q: any) => q.question ?? q.header).filter(Boolean).join(" · ")
              : typeof params.reason === "string"
                ? params.reason
                : tool;
        // Flat choices only when one non-multiselect question can actually
        // be answered by a bare reply; a bundle's first-question buttons
        // would be an unusable lie for flat clients.
        const choices =
          isQuestion && protocolQuestions ? questionChoices(protocolQuestions.map(({ question }) => question)) : undefined;
        const finish: CodexAskFinish = (answered, message, source = "user", lastingId) => {
          if (!asks.delete(requestId)) return "unavailable";
          clearTimeout(timer);
          const picked = lastingAllows?.some((choice) => choice.id === lastingId) === true;
          const refused = answered === "allow" && isPermission && (grantRoot ? !picked : lastingId !== undefined);
          const behavior = refused ? "deny" : answered;
          if (picked && behavior === "allow") kept.keep(turn, rootAsk, lastingAllows![0]!, requestId, rootAsk.keys[0]);
          if (refused) emit({ ...base(threadId, turnId), type: "runtime.error", message: grantRoot ? NO_ONE_TIME_YES_NOTE : NO_SUCH_LASTING_YES_NOTE });
          if (isQuestion) {
            // Only the person's reply is filed: Q:/A: blocks mapped to the
            // id that asked them, or the flat fallback for a single
            // question. Timeout and turn teardown send empty answers so
            // every id reads unanswered — system notes never occupy the
            // slot the model reads as the person's words (the rule
            // permission-proxy already follows).
            const mapped =
              behavior === "answer" && source === "user" && typeof message === "string"
                ? questionAnswersById(message, protocolQuestions ?? [])
                : {};
            // Null prototype so an opaque id like __proto__ becomes a real
            // answer key instead of hitting the inherited setter.
            const answers: Record<string, { answers: string[] }> = Object.create(null);
            for (const [id, answer] of Object.entries(mapped)) answers[id] = { answers: [answer] };
            send({ jsonrpc: "2.0", id: msg.id, result: { answers } });
          } else {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: permissionResult(behavior === "allow"),
            });
          }
          emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior, source: refused ? "system" : source });
          return behavior === "allow" ? "allowed-once" : behavior === "answer" ? "answered" : "rejected";
        };
        const timer = setTimeout(
          // A timed-out question resolves as denied, not answered: the card
          // closes with no reply (answers stay empty either way), and the
          // resolve event must not claim an answer that never happened.
          () => finish("deny", isQuestion ? undefined : DENY_TIMEOUT_NOTE, "timeout"),
          15 * 60_000,
        );
        timer.unref?.();
        asks.set(requestId, finish);
        emit({
          ...base(threadId, turnId),
          type: "request.opened",
          requestId,
          requestType: isQuestion ? "question" : "permission",
          tool,
          summary,
          command: method === "execCommandApproval" || method === "item/commandExecution/requestApproval"
            ? permissionCommand(params.command, params.cwd ?? (
              // Helpers may have a different workspace from their parent.
              !params.threadId || params.threadId === codexThreadId ? commandCwd : undefined
            )) : undefined,
          choices,
          ...(protocolQuestions ? { questions: protocolQuestions.map((pair) => pair.question) } : {}),
          approvalScope: controlsHost ? "local-computer" : undefined,
          allowOnce: grantRoot ? false : undefined,
          lastingHeldBy: grantRoot ? "hattera" : undefined,
          allowSession: lastingAllows ? true : undefined,
          lastingAllows,
          requiresExplicitApproval: isAdditionalPermission || (
            (method === "execCommandApproval" || method === "item/commandExecution/requestApproval") &&
            (params.additionalPermissions != null || params.networkApprovalContext != null)
          ) || undefined,
        });
      };

      const seenReviews = new Set<string>();
      let reviewWarning = false;
      let timedOutReview = false;
      const retryMode = approvalMode[0].toUpperCase() + approvalMode.slice(1);
      const reviewNotice = (status: "warning" | "timedOut" | "denied", action?: any) => {
        if (status === "warning") {
          emit({ ...base(threadId, turnId), type: "runtime.error",
            message: `Codex automatic review reported a timeout. Check what ran before retrying. Retry stays ${retryMode}. Select Ask for human approval in approval settings.`,
          });
          return;
        }
        const command = action?.type === "command" ? commandSummary({ command: action.command }) : undefined;
        const target = command ? `: "${command.slice(0, 30)}"` : " for the requested action";
        const outcome = status === "timedOut" ? "timed out" : "denied";
        emit({ ...base(threadId, turnId), type: "runtime.error",
          message: `Codex automatic review ${outcome}${target}. Action did not run. Retry stays ${retryMode}. Select Ask for human approval in approval settings.`,
        });
      };
      // The turn's failure, said once. An error notification and the
      // turn/completed after it usually carry the same words; the second
      // only speaks again to deliver a sign-in flag the first lacked.
      // Codex's own refused sign-in reads as one plain sentence and marks
      // the login, so Settings asks for a new sign-in too.
      const turnError = (error: { message?: unknown; codexErrorInfo?: unknown }) => {
        const raw = String(error.message);
        const refused = chatgptTurn && loginMark() !== null && (codexSignInRefused(error) ||
          (state.authRecovery && !/\b403\b|forbidden/i.test(raw) && /\b401\b|unauthorized/i.test(raw)));
        if (refused) loginRefused();
        const message = refused ? codexSignInExpired(raw) : codexUserError(raw, plan);
        const setup = refused || classifyError({ text: message }).reason === "auth";
        if (message === state.lastError && (state.lastErrorSetup || !setup)) return;
        state.lastError = message;
        state.lastErrorSetup ||= setup;
        emit({ ...base(threadId, turnId), type: "runtime.error", message, ...(setup ? { setup: true } : {}) });
      };
      const handleNotification = (msg: any) => {
        const p = msg.params ?? {};
        if (msg.method === "account/rateLimits/updated") {
          observeMetrics(instanceId, "Codex native account event", codexMetrics(p));
          return;
        }
        // An app-server also emits notifications for native helper threads.
        // Only this request's parent may write its transcript/usage or settle
        // its run. Requests still use the approval broker above, including
        // helper requests; ignoring child *notifications* must not grant tools.
        const connectionError = msg.method === "error" &&
          !("threadId" in p) && !("turnId" in p);
        if (!connectionError) {
          if (!codexThreadId || p.threadId !== codexThreadId) return;
          if (!codexTurnId && msg.method === "thread/tokenUsage/updated" && p.tokenUsage?.total) {
            // A total reported before this turn exists is what the process
            // carried in — a resumed thread restoring earlier usage. It is the
            // baseline this turn's figure is measured from, never a reading to
            // buffer and replay as if this turn produced it. (Codex names the
            // turn before any model call, so a genuine first reading cannot
            // land here.)
            const t = p.tokenUsage.total;
            state.usageBaseline = { ...tokenUsage(t.inputTokens, t.outputTokens) ?? { input: 0, output: 0, tokensReported: false }, cachedInput: tokenCount(t.cachedInputTokens) ?? 0 };
            return;
          }
          if (!codexTurnId) {
            // Some servers stream before acknowledging turn/start. Retain a
            // bounded prefix, then filter against the authoritative response.
            if (startingNativeTurn) {
              if (earlyNotifications.length >= 1024) {
                void settle(false, "too_many_events_before_turn_start");
              } else {
                earlyNotifications.push(msg);
              }
            }
            return;
          }
          const eventTurnId = msg.method === "turn/started" || msg.method === "turn/completed"
            ? p.turn?.id : p.turnId;
          // guardianWarning is thread-scoped in Codex 0.147; this child
          // process belongs to one app turn. Never admit a mismatched turnId.
          if (eventTurnId !== codexTurnId && !(msg.method === "guardianWarning" && eventTurnId === undefined)) return;
        }
        switch (msg.method) {
          case "guardianWarning":
            if (typeof p.message === "string" && /automatic approval review.*timed out/i.test(p.message)) reviewWarning = true;
            break;
          case "item/autoApprovalReview/completed": {
            const status = p.review?.status;
            if (status !== "timedOut" && status !== "denied") break;
            // Completed reviews carry a reviewId. Without it distinct
            // failures cannot be separated from duplicate notifications.
            if (typeof p.reviewId !== "string" || !p.reviewId) break;
            if (!seenReviews.has(p.reviewId)) {
              seenReviews.add(p.reviewId);
              if (status === "timedOut") timedOutReview = true;
              reviewNotice(status, p.action);
            }
            break;
          }
          // token-level chat text; the item/completed frame follows with the
          // whole message, so its delta is only a fallback when none streamed
          case "item/agentMessage/delta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) {
              state.sawStreamDelta = true;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
            }
            break;
          }
          case "item/reasoning/textDelta":
          case "item/reasoning/summaryTextDelta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta });
            break;
          }
          case "item/started": {
            const item = p.item ?? {};
            if (typeof item.id === "string" && !NOT_AT_WORK.has(item.type)) running.set(item.id, String(item.type));
            // call_tool on a searched server reads as the tool it runs.
            const runs = item.type === "mcpToolCall" && item.tool === CALL_TOOL && typeof item.server === "string" && directoryMounts.has(item.server)
              ? directoryCallTarget(CALL_TOOL, item.arguments) : undefined;
            const title =
              item.type === "commandExecution"
                ? String(item.command ?? "shell")
                : item.type === "fileChange"
                  ? "edit"
                  : item.type === "mcpToolCall"
                    ? (runs ?? item.tool ?? item.name ?? "mcp")
                    : item.type === "webSearch"
                      ? "web_search"
                      : null;
            if (title) {
              emit({
                ...base(threadId, turnId),
                type: "item.started",
                itemType: "tool",
                itemId: item.id,
                title,
                summary: item.type === "commandExecution" ? commandSummary({ command: item.command }) : undefined,
                input: toolDetailPreview(item.type === "commandExecution" ? { command: item.command, cwd: item.cwd } : item.type === "mcpToolCall" ? (runs ? item.arguments?.arguments ?? {} : item.arguments) : item.type === "fileChange" ? item.changes : item.query),
                tool: codexToolFacts(item),
              });
            }
            break;
          }
          case "item/completed": {
            const item = p.item ?? {};
            running.delete(item.id);
            if (item.type === "agentMessage") {
              if (item.text?.trim()) {
                state.lastText = item.text;
                if (!state.sawStreamDelta) {
                  emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: item.text });
                }
                state.sawStreamDelta = false;
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text: item.text });
              }
            } else if (item.type === "imageGeneration" && item.status !== "failed") {
              // Current Codex app-server (the same schema consumed by T3
              // Code) returns the generated raster as base64 `result` and
              // may also expose a local `savedPath`. Use bytes, never the
              // provider-owned path: the harness will validate and copy
              // them into its private attachment store.
              if (typeof item.result === "string" && item.result.trim()) {
                emit({
                  ...base(threadId, turnId),
                  type: "item.completed",
                  itemType: "assistant_image",
                  itemId: item.id,
                  data: item.result,
                  alt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : undefined,
                });
              }
            } else if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item.type)) {
              emit({
                ...base(threadId, turnId),
                type: "item.completed",
                itemType: "tool",
                itemId: item.id,
                ok: item.status !== "failed" && item.status !== "declined",
                output: toolDetailPreview(item.type === "commandExecution" ? { output: item.aggregatedOutput, exitCode: item.exitCode } : item.type === "mcpToolCall" ? item.error ?? item.result : item.type === "fileChange" ? item.changes : item.action),
                result: codexToolResult(item),
              });
              if (item.type === "mcpToolCall") {
                for (const img of extractMcpImages(item.result)) {
                  emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_image", data: img.data });
                }
              }
            } else if (item.type === "contextCompaction") {
              state.compacted = true;
              if (codexThreadId) forgetCodexVolatile(threadId, codexThreadId);
            } else if (item.type === "reasoning") {
              emit({ ...base(threadId, turnId), type: "item.updated", itemType: "reasoning", tokens: null });
            }
            break;
          }
          case "thread/tokenUsage/updated": {
            // `total` is everything this app-server process has used; `last`
            // is the most recent model call. This turn's figure is the total
            // minus what the process carried before turn/start went out (a
            // resumed thread can restore earlier usage), so it never grows by
            // the whole thread per message and never counts only the final
            // call of a multi-step turn. codex's inputTokens already includes
            // cachedInputTokens; the cached share rides alongside so the UI
            // can say how much was context re-read rather than new text.
            const t = p.tokenUsage?.total;
            const last = p.tokenUsage?.last;
            const shape = (u: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }) => ({
              ...tokenUsage(u.inputTokens, u.outputTokens) ?? { input: 0, output: 0, tokensReported: false }, cachedInput: tokenCount(u.cachedInputTokens) ?? 0,
            });
            // (A total that arrived before this turn was named became the
            // baseline upstream and never reaches this switch.)
            if (t) {
              const b = state.usageBaseline ?? { input: 0, output: 0, cachedInput: 0 };
              const now = shape(t);
              state.usage = {
                input: Math.max(0, now.input - b.input),
                output: Math.max(0, now.output - b.output),
                ...(now.tokensReported === false || "tokensReported" in b && b.tokensReported === false ? { tokensReported: false } : {}),
                ...(typeof t.cachedInputTokens === "number" ? { cachedInput: Math.max(0, now.cachedInput - b.cachedInput) } : {}),
              };
            } else if (last) {
              const usage = tokenUsage(last.inputTokens, last.outputTokens);
              state.usage = usage && { ...usage, ...(tokenCount(last.cachedInputTokens) !== undefined ? { cachedInput: last.cachedInputTokens } : {}) };
            }
            if (t) {
              const window = p.tokenUsage?.modelContextWindow;
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                ...tokenUsage(t.inputTokens, t.outputTokens) ?? { input: 0, output: 0, tokensReported: false },
                ...(typeof t.cachedInputTokens === "number" ? { cachedInput: t.cachedInputTokens } : {}),
                // the last call's prompt is what fills the window
                ...(last && typeof last.inputTokens === "number" ? { contextTokens: last.inputTokens } : {}),
                ...(typeof window === "number" && window > 0 ? { contextWindow: window } : {}),
              });
            }
            break;
          }
          case "turn/completed": {
            if (reviewWarning && !timedOutReview) reviewNotice("warning");
            const t = p.turn ?? {};
            if (finishing && t.status === "interrupted" && !stopRequested) {
              // Without the note the turn still ended well; the next one in
              // this conversation then reads the tool call as broken off.
              void request("thread/inject_items", { threadId: codexThreadId, items: [FINISHED_NOTE] }, 2_000)
                .catch((error: Error) => console.error(`codex (${instanceId}): could not note in its conversation how the turn ended: ${error.message}`))
                .then(() => settle(true, null));
              break;
            }
            if (t.status === "completed") {
              if (chatgptTurn) loginAccepted();
            } else if (typeof t.error?.message === "string") {
              turnError(t.error);
            } else if (t.status === "failed" && !state.lastError && state.retryError) {
              // Codex gave up retrying without a final word: its last one
              turnError({ message: state.retryError });
            }
            void settle(t.status === "completed", t.status === "completed" ? null :
              (classifyError({ text: state.lastError }).reason === "provider_safety" ? "provider_safety" : (state.lastError || t.status || "failed")));
            break;
          }
          case "error": {
            // shape drift: 0.144 sends {message}, 0.139 and 0.160 nest it
            // under {error:{message, codexErrorInfo}} — surface either
            // (agentcal armor)
            const error = p.error && typeof p.error === "object" ? p.error : { message: p.message };
            if (!error.message) break;
            // 0.160 reports each of its own reconnects ("Reconnecting...
            // 1/5") with willRetry: true. Those are not the turn's failure;
            // the final error, or turn/completed, says how it ended.
            if (p.willRetry === true) {
              state.retryError = String(error.message);
              break;
            }
            turnError(error);
            break;
          }
          case "modelProvider/authRecoveryStarted":
            state.authRecovery = true;
            break;
          case "modelProvider/authRecoveryCompleted":
            state.authRecovery = false;
            break;
        }
      };

      let buf = "";
      // decode as UTF-8 across chunk boundaries — a raw `buf += chunk` splits
      // multibyte characters that straddle two reads and corrupts the text
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (abandoned || state.settled) return;
        buf += chunk;
        let nl;
        while (!state.settled && (nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          stderrSinceOutput = "";
          const loggedMessage = codexNativeIncomingLogMessage(msg, sensitiveResponseIds);
          appendNative(threadId, { dir: "in", source: "codex.app-server", msg: loggedMessage });
          if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
            const pend = rpcPending.get(msg.id);
            if (pend) {
              rpcPending.delete(msg.id);
              if (msg.error) pend.reject(new CodexRpcError(msg.error));
              else pend.resolve(msg.result);
            }
          } else if (msg.id !== undefined && msg.method) {
            handleServerRequest(msg);
          } else if (msg.method) {
            handleNotification(msg);
          }
        }
      });

      let stderr = "";
      // Stderr that arrived after the last parsed protocol message. The
      // full buffer accumulates for the whole process lifetime, so its
      // tail can name a long-past event (a websocket 426 logged at turn
      // start, echoed half an hour later when something else kills the
      // process). Only this slice can explain an exit; older bytes are
      // context, not cause.
      let stderrSinceOutput = "";
      child.stderr.on("data", (c) => {
        stderr += c;
        stderrSinceOutput += c;
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
        if (stderrSinceOutput.length > 2048) stderrSinceOutput = stderrSinceOutput.slice(-2048);
      });
      child.on("error", (e) => {
        if (abandoned) return;
        emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, config.cli, turn.cwd ?? homedir()) });
        void settle(false, "spawn_error");
      });
      child.on("close", (code, signal) => {
        if (abandoned) return;
        if (state.settled) {
          // Root exit alone cannot release a turn after an uncertain stop.
          // Recheck its group; an explicit later Stop can also retry this.
          void stop();
          return;
        }
        // An intentional stop killed (or outlived) the child before the
        // turn acknowledged its own end. That is the stop doing its job, not
        // a crash: settle quietly so Stop never reports the raw signal.
        if (stopRequested) {
          void settle(false, "interrupted");
          return;
        }
        // The child died before the turn completed. Attribute the exit
        // honestly: name the signal when it was killed, and only quote
        // stderr that arrived after the last protocol message. A stale
        // tail here once misattributed a whole day of killed turns to a
        // websocket 426 logged at turn start.
        const recentStderr = stderrSinceOutput.trim();
        const hadStreamedOutput = codexTurnId !== null || state.sawStreamDelta;
        // A signal exit is terminal no matter what the stderr says:
        // something killed the process (OOM, kill -9), and classifyError
        // cannot see the signal — with code null, transient-looking recent
        // stderr could still mark a killed attempt retryable.
        // Classification also reads only stderr received after the last
        // protocol output; the lifetime buffer's tail can name a
        // long-past event (the websocket-426 misattribution).
        const verdict =
          signal !== null
            ? { transient: false, reason: "interrupted" }
            : classifyError({ exitCode: code, stderr: recentStderr });
        // Safe re-dispatch: relaunch only when the app-server never
        // acknowledged turn/start — no native turn began, nothing was
        // streamed, so replaying the input cannot duplicate work. After
        // any acknowledgement (or any buffered pre-ack event) the turn
        // settles instead: a replay could re-run tools the user saw.
        if (
          !stopRequested && codexTurnId === null && earlyNotifications.length === 0 &&
          verdict.transient && attempt < RETRY_MAX_ATTEMPTS - 1
        ) {
          const delayMs = computeBackoff(attempt);
          attempt++;
          emit({
            ...base(threadId, turnId),
            type: "turn.retrying",
            attempt,
            delayMs,
            reason: verdict.reason,
          });
          // Retire this attempt before anything async runs, so a late
          // rpc timer rejection in the handshake catch cannot relaunch
          // a second time on top of this one.
          abandoned = true;
          void (async () => {
            const alreadyDead = child.exitCode !== null || child.signalCode !== null;
            if (!alreadyDead && !(await terminate())) {
              void settle(false, "shutdown_timeout");
              return;
            }
            await interruptibleDelay(Math.max(1, Math.round(delayMs * retryScale)), stopSignal.signal).promise;
            if (!stopRequested) {
              void launchAttempt(attempt).catch(launchFailed);
            } else {
              await settle(false, "interrupted");
            }
          })().catch(() => {});
          return;
        }
        emit({
          ...base(threadId, turnId),
          type: "runtime.error",
          message: `codex exited ${code}${signal ? ` (signal ${signal})` : ""} before turn/completed${
            recentStderr ? `: ${recentStderr.slice(-300)}` : hadStreamedOutput && stderr.trim() ? "; no stderr after the last app-server output" : ""
          }`,
        });
        void settle(false, "exit_before_result");
      });

      active.set(key, { stop, turnId, asks, steer: steerActiveTurn, finish: finishActiveTurn });
      launched = true;
      // Relaunching the app-server is still the same logical turn. Keep the
      // active process current on every attempt, but announce the turn once.
      if (attempt === 0) emit({ ...base(threadId, turnId), type: "turn.started" });

      // handshake + kickoff; a transient failure (5xx/overloaded/reset) gets
      // one relaunch of the whole app-server after backoff — but only when
      // nothing streamed yet, and never for auth/shape errors or interrupts
      try {
        await request("initialize", {
          clientInfo: { name: "openmausbot", title: "Hattera", version: serverVersion() },
          // Named permission profiles are an experimental app-server field in
          // Codex 0.151. Negotiate them explicitly; older servers ignore this
          // capability and remain on the legacy Custom fallback below.
          capabilities: { experimentalApi: true },
        });
        send({ jsonrpc: "2.0", method: "initialized", params: {} });
        // developerInstructions replaces, rather than appends to, native
        // config. Read it for every approval mode so existing rules survive.
        // request() already redacts config/read responses from native logs.
        let effectiveConfig: unknown;
        let found = mcpServerLayers(undefined);
        const why = turn.confinedWhy ? ` ${turn.confinedWhy}` : "";
        try {
          const configured = await request("config/read", {
            cwd: turn.cwd ?? homedir(),
            includeLayers: gated,
          });
          effectiveConfig = configured?.config;
          found = mcpServerLayers(configured?.layers);
        } catch (error) {
          // Do not expose a possibly secret-bearing native config error or
          // overwrite unknown instructions with an empty fallback. A config
          // codex itself rejected is the one case worth naming: the person
          // can act on it, and the message carries no credential.
          const invalid = error instanceof CodexRpcError && /^invalid configuration\b/i.test(error.message);
          throw new Error(
            invalid
              ? "Codex rejected its configuration as invalid. Check ~/.codex/config.toml (or CODEX_HOME) for a broken entry, then retry."
              : "Could not read Codex configuration; cannot safely update bot instructions. Retry after checking Codex.",
          );
        }
        // Proven before the turn starts: a Codex that did not take the
        // overrides runs nothing for a guest.
        const stillOn = turn.guestConfined ? codexStillOn(effectiveConfig) : null;
        if (stillOn !== null) {
          throw new Error(`This Codex could not turn its ${stillOn} off, so it can't run this turn. Update Codex, check its own settings, or give this bot another model.${why}`);
        }
        if (privateEnv.length) {
          const snapshot = (effectiveConfig as { features?: { shell_snapshot?: unknown } } | null)?.features?.shell_snapshot;
          if (provenPrivateEnv ? snapshot !== false : snapshot === true) {
            throw new Error(`Codex could not disable inherited shell snapshots. No prompt was sent.${why}`);
          }
        }
        if (privateEnv.length || routeSecrets.length) {
          // Extend the effective policy, never replace it, for both new and
          // resumed threads, so local, Company and ChatGPT turns keep the
          // person's own exclusions, and a plan turn adds its token's to
          // them on every turn, mounts or none.
          const rawPolicy = (effectiveConfig as { shell_environment_policy?: unknown } | null)?.shell_environment_policy;
          if (rawPolicy !== undefined && (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy))) {
            throw new Error(`Codex could not confirm its shell environment policy. No prompt was sent.${why}`);
          }
          selectionConfig.config = { ...selectionConfig.config,
            ...extendShellExclusions((rawPolicy ?? {}) as Record<string, unknown>, [...routeSecrets, ...privateEnv]) };
        }
        if (gated) {
          const listed = plainRecord(effectiveConfig)?.mcp_servers;
          const catalog = plainRecord(listed);
          if (!catalog && (listed != null || turn.toolScope !== undefined || selectedMcp.size > 0)) throw new Error(`Codex could not confirm its selected MCP configuration. No prompt was sent.${why}`);
          const refuse = (name: string) => new Error(found.folder.has(name)
            ? `The folder this bot works in has Codex settings for a connection named ${name} too. Rename one of the two, or give the bot another folder. No prompt was sent.${why}`
            : turn.guestConfined
            ? `Codex has settings of its own for ${name}, so it can't run this turn. Remove that connection from Codex's own settings, or give this bot another model.${why}`
            : "Codex has an MCP server outside the selected configuration. Disable native MCP entries for this account before using tool selection. No prompt was sent.");
          for (const [name, entry] of Object.entries(catalog ?? {})) {
            const actual = plainRecord(entry);
            const expected = selectedMcp.get(name);
            // One that is on is switched off in the thread's own table below.
            if (!expected && (actual?.enabled === false || found.below.has(name))) continue;
            const empty = (value: unknown) => value == null || Object.keys(plainRecord(value) ?? { malformed: true }).length === 0;
            if (!expected || actual?.command !== expected.command
              || JSON.stringify(actual.args ?? []) !== JSON.stringify(expected.args ?? [])
              || !Array.isArray(actual.env_vars) || JSON.stringify([...actual.env_vars].sort()) !== JSON.stringify(Object.keys(expected.env).sort())
              || actual.default_tools_approval_mode !== (selectedApprovals.get(name) ?? "prompt")
              || actual.enabled === false || !empty(actual.env) || !empty(actual.tools)) throw refuse(name);
          }
          for (const name of selectedMcp.keys()) {
            // A confined thread writes nowhere, so that folder stays untrusted.
            if (!turn.guestConfined && found.waiting.has(name)) throw refuse(name);
            // A mount Codex does not report was not confirmed.
            if (turn.guestConfined && !Object.hasOwn(catalog ?? {}, name)) throw new Error(`Codex did not take up ${name}, so it can't run this turn. Update Codex, or give this bot another model.${why}`);
          }
          // Codex puts this table in the place of every `-c mcp_servers.*`
          // above, so it says of each server it knows whether it is there.
          // One that is still waiting keeps its transport, without which
          // Codex refuses the entry.
          const off = new Map<string, Record<string, unknown>>([...declaredInCodexConfig, ...Object.keys(catalog ?? {})].map((name) => [name, { enabled: false }]));
          for (const [name, server] of found.waiting) {
            if (!off.has(name)) off.set(name, { ...(typeof server?.command === "string" ? { command: server.command } : typeof server?.url === "string" ? { url: server.url } : {}), enabled: false });
          }
          for (const name of selectedMcp.keys()) off.delete(name);
          selectionConfig.config = { ...selectionConfig.config, mcp_servers: {
            ...Object.fromEntries(off),
            ...Object.fromEntries([...selectedMcp].map(([name, server]) => [name, {
              command: server.command, args: server.args, env_vars: Object.keys(server.env), env: {}, enabled: true, default_tools_approval_mode: selectedApprovals.get(name) ?? "prompt",
            }])),
          } };
        }
        // Only the stable half of the prompt belongs in the developer slot:
        // it is the part that must survive compaction unchanged, and any
        // change to it invalidates the provider's cached prefix. The volatile
        // half (the sections in VOLATILE_SECTIONS, system-prompt.ts) is
        // delivered inside the turn that changed it, after the cached
        // prefix, the same contract SendTurnInput.systemStable documents.
        // Without the split the driver keeps the previous single-block
        // behaviour.
        const stableInstructions = typeof turn.systemStable === "string" && typeof turn.systemVolatile === "string"
          ? turn.systemStable
          : null;
        const promptSplit = stableInstructions !== null;
        const developerInstructions = codexDeveloperInstructions(
          effectiveConfig,
          stableInstructions ?? turn.system ?? "",
        );
        const autoCompactLimit = codexAutoCompactLimit({ ...process.env, ...input.environment }, effectiveConfig);
        if (autoCompactLimit !== null) selectionConfig.config = { ...selectionConfig.config, model_auto_compact_token_limit: autoCompactLimit };
        let approvalParams: CodexApprovalParams;
        if (approvalMode === "custom") {
          // config/read returns the effective global + project config for this
          // cwd. Reasserting those values is essential: simply omitting them
          // on a resumed thread would keep the previous named mode sticky.
          approvalParams = customApprovalParams(effectiveConfig);
        } else {
          approvalParams = turn.guestConfined ? CONFINED_APPROVAL : namedApprovalParams(approvalMode);
        }
        // Codex's `never` means "do not ask to escalate", not "grant every
        // requested permission". Only the user's explicit Hattera Full
        // mode may synthesize approvals; Custom must preserve the sandbox
        // boundary from config.toml (for example never + read-only).
        autoAcceptPermissions = approvalMode === "full";
        // Each turn launches a new app-server. Reassert current bot instructions
        // on start AND resume so Codex owns their lifetime through compaction.
        // Removed bot rules are cleared without dropping native configured rules.
        const selection = routeSelection(turn.model);
        const cursor = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
        let startedModel: string | null = null;
        let resumedNativeThread = false;
        let rebuiltFromReplay = false;
        let promptText = turn.text;
        if (cursor) {
          const resumeThread = () => request("thread/resume", {
            ...selectionConfig,
            threadId: cursor,
            // The folder whose settings were read above.
            ...(turn.guestConfined ? { cwd: turn.cwd ?? homedir() } : {}),
            developerInstructions,
            model: selection.model,
            ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
            ...approvalParams.thread,
          });
          try {
            let resumed;
            try {
              resumed = await resumeThread();
            } catch (error) {
              if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
              // Older servers may require the legacy permission selector, but
              // still resume the same native thread before any user submission.
              approvalParams = approvalParams.fallback;
              resumed = await resumeThread();
            }
            approvalParams = withResolvedSandbox(approvalParams, resumed);
            codexThreadId = resumed?.thread?.id ?? cursor;
            startedModel = typeof resumed?.model === "string" && resumed.model ? resumed.model : null;
            resumedNativeThread = true;
          } catch (error) {
            const failure = classifyResumeFailure({
              attempted: true,
              rejected: error instanceof CodexRpcError,
              promptSubmitted,
              producedOutput: state.sawStreamDelta,
            });
            if (recoveredMissingSession || stopRequested || state.settled ||
                !turn.recoveryText?.trim() || !missingNativeCodexThread(error, cursor) || !mayReplay(failure)) throw error;
            // The prompt has never been submitted and Codex no longer has the
            // thread: without a rebuild every later turn resumes the same
            // missing rollout and fails the same way. Rebuild it from the
            // chat, Company or personal, as Claude does for a refused resume;
            // once, through the same approved model/provider below. The
            // person is told (runtime.notice beside session.started).
            recoveredMissingSession = true;
            const rebuild = recoveryPromptFor({ recoveryText: turn.recoveryText, currentText: turn.text, failure });
            // Announced as rebuilt only when the replacement really carries the
            // replay; otherwise it holds no more than the turn text.
            rebuiltFromReplay = rebuild.replayed;
            promptText = rebuild.text;
          }
        }
        if (!codexThreadId) {
          const startThread = () => request("thread/start", {
              ...selectionConfig,
              developerInstructions,
              cwd: turn.cwd ?? homedir(),
              model: selection.model,
              ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
              ...approvalParams.thread,
              ...(turn.guestConfined ? { environments: [] } : {}),
              ephemeral: false,
            });
          let started;
          try {
            started = await startThread();
          } catch (error) {
            if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
            approvalParams = approvalParams.fallback;
            started = await startThread();
          }
          approvalParams = withResolvedSandbox(approvalParams, started);
          codexThreadId = started?.thread?.id ?? null;
          startedModel = typeof started?.model === "string" && started.model ? started.model : null;
        }
        if (!codexThreadId) throw new Error("Codex did not return a native thread id");
        const { deliverVolatile, hadVolatile, told, commitVolatile } = await syncCodexInstructions(
          threadId,
          codexThreadId,
          developerInstructions,
          promptSplit ? turn.systemVolatile ?? "" : "",
          resumedNativeThread,
          request,
          Boolean(turn.mentionTurn),
          promptSplit && turn.systemVolatileParts ? toldParts(turn.systemVolatileParts) : undefined,
        );
        // A changed volatile half rides the next user input as a labelled
        // context block. It never touches the developer slot, so an
        // ordinary memory write or roster change neither appends a second
        // copy of the prompt to history nor re-uploads the conversation.
        if (deliverVolatile) {
          promptText = withContextNote(
            (promptSplit ? changedPartsText(turn.systemVolatileParts, told, Boolean(turn.mentionTurn)) : null)
              ?? volatileContextNote(promptSplit ? turn.systemVolatile ?? "" : "", hadVolatile),
            promptText,
          );
        }
        emit({ ...base(threadId, turnId), type: "session.started", sessionId: codexThreadId, model: startedModel ?? turn.model ?? null, modelSource: startedModel ? "engine" : "requested", ...(rebuiltFromReplay ? { rebuilt: true } : {}) });
        if (rebuiltFromReplay) emit({ ...base(threadId, turnId), type: "runtime.notice", message: rebuiltSessionNotice("Codex") });
        const turnInput = [
          ...(promptText ? [{ type: "text" as const, text: promptText }] : []),
          ...(turn.images ?? []).map((image) => ({ type: "localImage" as const, path: image.path })),
        ];
        const startTurn = () => {
          promptSubmitted = true;
          startingNativeTurn = true;
          return request("turn/start", {
            threadId: codexThreadId,
            input: turnInput,
            ...approvalParams.turn,
            // No environment: no exec_command, apply_patch or view_image, and
            // any call to them is refused (probed against codex-cli 0.159.0).
            // Without the experimental API the field is rejected, not ignored.
            ...(turn.guestConfined ? { environments: [] } : {}),
            // Spread, not `effort: turn.effort ?? null`. Probed against
            // codex-cli 0.146.0: null is indistinguishable from an absent key
            // — both leave the thread's current effort alone, emitting no
            // thread/settings/updated, and thread/resume reads the old value
            // back. The app-server offers no way to clear a level either:
            // "" is rejected outright and thread/start takes no effort at
            // all. So a thread keeps the last level it was sent until it is
            // sent another; back on Default, the harness gives a thread that
            // holds a level a new thread instead of resuming it (server/index.ts).
            ...(turn.effort ? { effort: turn.effort } : {}),
          });
        };
        try {
          await startTurn();
        } catch (error) {
          if (!approvalParams.fallback || !permissionProfileUnsupported(error)) throw error;
          approvalParams = approvalParams.fallback;
          await startTurn();
        }
        // turn/start accepted the input: only now may the receipt claim the
        // volatile half was delivered, so a rejected turn redelivers on retry.
        // Nor may it once Codex has shortened the conversation this turn.
        if (commitVolatile && !state.compacted) commitVolatile();
      } catch (e) {
        const failure = e instanceof Error ? e : { text: String(e) };
        const raw = e instanceof Error ? e.message : String(e);
        const refused = chatgptTurn && loginMark() !== null && codexSignInRefused({ message: raw });
        const message = refused ? codexSignInExpired(raw) : codexUserError(raw, plan);
        const needsAuth = refused || /(?:\b401\b|unauthorized|missing bearer|authentication required)/i.test(message);
        const verdict = classifyError(failure);
        // Three guards hold here: main's abandoned attempt never retries,
        // neither does a Company session already recovered once from canonical
        // history, and a Stop already asked for must not be undone by a relaunch.
        if (!state.settled && !abandoned && !recoveredMissingSession && !stopRequested && !needsAuth && verdict.transient && attempt < RETRY_MAX_ATTEMPTS - 1 && state.sawStreamDelta === false) {
          const delayMs = computeBackoff(attempt);
          attempt++;
          emit({
            ...base(threadId, turnId),
            type: "turn.retrying",
            attempt,
            delayMs,
            reason: verdict.reason,
          });
          // This app-server never exits by itself. Retire the failed attempt
          // and silence its late handlers before the replacement launches.
          abandoned = true;
          if (!await terminate()) {
            void settle(false, "shutdown_timeout");
            return;
          }
          await interruptibleDelay(Math.max(1, Math.round(delayMs * retryScale)), stopSignal.signal).promise;
          if (!stopRequested) {
            void launchAttempt(attempt).catch(launchFailed);
          } else {
            await settle(false, "interrupted");
          }
          return;
        }
        // abandoned marks an attempt retired by a retry; its late rpc
        // timeouts must neither report a spurious error nor relaunch again
        if (!state.settled && !abandoned) {
          if (refused) loginRefused();
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message,
            ...(needsAuth ? { setup: true } : {}),
          });
          await settle(false, needsAuth ? "auth_required" : verdict.reason === "provider_safety" ? "provider_safety" : "rpc_error");
        }
      }
    };

    void launchAttempt(0).catch(launchFailed);
    return { turnId };
  };

  /** Reviews in flight; sign-out and dispose wait for their processes. */
  const reviews = new Set<{ stop: AbortController; done: Promise<unknown> }>();
  const stopReviews = () => Promise.all([...reviews].map((review) => { review.stop.abort(); return review.done; }));
  const reviewPermission = (prompt: string, signal?: AbortSignal): Promise<string> => isolatedText(prompt, signal);
  const plainText = (prompt: string, options: TextGenerationOptions = {}): Promise<string> => isolatedText(prompt, options.signal, options);
  const isolatedText = async (prompt: string, signal?: AbortSignal, question?: TextGenerationOptions): Promise<string> => {
    if (signal?.aborted) throw reviewAborted(CODEX_REVIEW_ENGINE);
    if (startupModelRefresh) await startupModelRefresh;
    const generation = planGeneration;
    const assertCurrent = () => {
      if (disposed) throw new Error("This provider was removed. Select a connected account and try again.");
      if (planAuth && (planSigningOut || generation !== planGeneration)) throw new Error("The ChatGPT account changed while this review was preparing. Select a connected account and try again.");
    };
    assertCurrent();
    if (planUnavailable) throw new Error(planUnavailable);
    const planToken = planAuth ? await planAuth.accessToken() : undefined;
    assertCurrent();
    if (planAuth && !models.options.length) {
      await refreshModels();
      assertCurrent();
    }
    const model = question?.model ?? reviewModel(models);
    if (planAuth) {
      if (!model || !models.options.some((option) => option.id === model)) throw new Error(PLAN_MODEL_UNAVAILABLE);
      mkdirSync(join(planDirectory, "codex"), { recursive: true, mode: 0o700 });
    }
    assertRouteReady(model);
    const env = childEnv();
    if (planToken) env.OPENMAUSBOT_CHATGPT_TOKEN = planToken;
    const providerArgs = routeArgs(env, model);
    const selection = routeSelection(model);
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = runCodexReview({
      cli: config.cli,
      args: ["app-server", ...providerArgs, ...codexToolSurfaceArgs(), ...GUEST_CONFINED_CODEX_ARGS, ...CODEX_REVIEW_ARGS,
        ...[...codexConfigMcpServerNames(env)].flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`])],
      env,
      model: selection.model || null,
      modelProvider: selection.modelProvider,
      shellExclusions: routeSecrets,
    }, prompt, stop.signal, question ? {
      maxChars: PLAIN_TEXT_MAX_CHARS,
      ...(question.timeoutMs ? { timeoutMs: question.timeoutMs } : {}),
      ...(question.onUsage ? { onUsage: (usage) => question.onUsage!({ model, ...usage }) } : {}),
    } : {});
    const review = { stop, done: done.catch(() => undefined) };
    reviews.add(review);
    try {
      return await done;
    } catch (error) {
      // The caller's abort reads as its own, not as a sign-out's.
      if (signal?.aborted) throw reviewAborted(CODEX_REVIEW_ENGINE);
      throw error;
    } finally {
      reviews.delete(review);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const snapshot = async (): Promise<ProviderSnapshot> => {
    if (planUnavailable) return { state: "unavailable", authenticated: false, chatgptPlan: true, reason: planUnavailable, authenticationUnavailableReason: planUnavailable };
    const env = childEnv();
    let timedOut = false;
    const version = await new Promise<string | null>((resolve) => {
      execCli(config.cli, ["--version"], { timeout: 8000, env }, (err, stdout) => {
        timedOut = probeTimedOut(err);
        resolve(err ? null : stdout.trim());
      });
    });
    if (!version) return { state: "unavailable", ...(timedOut ? { unconfirmed: "no-answer" as const, reason: `\`${config.cli}\` did not answer in time` }
      : { reason: `\`${config.cli}\` CLI not found` }), ...(plan ? { chatgptPlan: true } : {}) };
    if (planAuth) return { state: "available", version, chatgptPlan: true, billing: "subscription", ...await planAuth.snapshot(), update: await codexReleaseUpdate(version, config.cli),
      ...(planWarning ? { warning: { title: "Check ChatGPT connection", message: planWarning } } : {}) };
    // Never falls back to a login: without the key it is not set up.
    if (keyed) return input.environment[CODEX_API_KEY_ENV]
      ? { state: "available", version, authenticated: true, account: { method: "api-key" }, billing: "metered", update: await codexReleaseUpdate(version, config.cli) }
      : { state: "unavailable", version, reason: NO_OPENAI_KEY };
    if (config.managed) return { state: "available", version, authenticated: Boolean(input.environment.OPENMAUSBOT_COMPANY_API_KEY && input.environment.CODEX_HOME), billing: "metered" };
    // null: the CLI said neither, or did not answer in time.
    // How the CLI says it is signed in decides how it is paid for: a ChatGPT
    // login by the plan, an API key per use, and any other words not known.
    let billing: ProviderSnapshot["billing"];
    const signedIn = await new Promise<boolean | null>((resolve) => {
      execCli(config.cli, ["login", "status"], { timeout: 8000, env }, (err, stdout, stderr) => {
        const said = `${stdout}\n${stderr ?? ""}`;
        billing = codexLoginBilling(said);
        resolve(!err && /^logged in\b/im.test(said) ? true : /^not logged in\b/im.test(said) ? false : null);
      });
    });
    const authenticated = signedIn === true;
    // Signed in as far as the CLI knows, but OpenAI refused it on a real turn.
    if (authenticated && loginRejected()) {
      return { state: "available", version, authenticated: false, unconfirmed: "last-use-refused", reason: CODEX_SIGN_IN_EXPIRED,
        update: await codexReleaseUpdate(version, config.cli), ...(billing ? { billing } : {}) };
    }
    // Display identity only, so Settings can say whose ChatGPT account the
    // bots run on; the status command above stays the authority on sign-in.
    const email = authenticated ? await codexAccountEmail(config.cli, env) : null;
    // childEnv drops OPENAI_API_KEY on purpose — turns run on the ChatGPT login
    return {
      state: "available",
      version,
      authenticated,
      ...(signedIn === null ? { unconfirmed: "no-answer" as const } : {}),
      ...(email ? { account: { email } } : {}),
      update: await codexReleaseUpdate(version, config.cli),
      ...(billing ? { billing } : {}),
    };
  };

  return {
    instanceId,
    driverKind: DRIVER_KIND,
    displayName: input.displayName,
    enabled: input.enabled,
    get models() {
      return models;
    },
    refreshModels,
    accountUsage: async () => {
      if (planUnavailable || planSigningOut || disposed || config.managed || planAuth || keyed) return { metrics: [], source: "This connection does not report its allowance" };
      const env = childEnv();
      const result = await codexAccountRequests(config.cli, env, ["account/rateLimits/read", "account/usage/read"]);
      const limits = result?.["account/rateLimits/read"];
      if (!limits) throw new Error("Codex could not report account allowances. Check its account connection.");
      const activity = result?.["account/usage/read"];
      return { metrics: [...codexMetrics(limits), ...codexActivityMetrics(activity)], source: "Codex app-server" };
    },
    ...(startupModelRefresh ? { startupModelRefresh } : {}),
    authenticationMethod: "browser-pkce" as const,
    ...(!plan ? { authenticationMethods: ["device-code", "browser-pkce"] as const } : {}),
    startAuthentication: async (method) => {
      if (planUnavailable) throw new Error(planUnavailable);
      if (keyed) throw new Error(NO_OPENAI_KEY);
      if (planSigningOut || disposed) throw new Error("This account is being disconnected. Wait before signing in again.");
      if (planAuth) return planAuth.start();
      const selected = method === "browser-pkce" ? browserAuthentication : method === "device-code" ? deviceAuthentication : defaultAuthentication;
      const started = await selected.start();
      activeAuthentication = selected;
      return started;
    },
    getAuthentication: async (flowId) => {
      const result = await (planAuth ?? activeAuthentication).get(flowId);
      if (planAuth && result.phase === "succeeded") planWarning = undefined;
      if (planAuth && result.phase === "succeeded" && !models.options.length) await refreshModels();
      return result;
    },
    completeAuthentication: (flowId: string, callbackUrl: string) => planAuth
      ? planAuth.completeCallback(flowId, callbackUrl) : browserAuthentication.complete(flowId, callbackUrl),
    cancelAuthentication: () => (planAuth ?? activeAuthentication).cancel(),
    signOut: async () => {
      if (!planAuth) {
        const mark = loginMark();
        await activeAuthentication.signOut();
        loginAccepted(mark);
        return;
      }
      planSigningOut = true;
      planGeneration++;
      try {
        const stopped = await Promise.all([...active.values()].map(({ stop }) => stop()));
        await stopReviews();
        if (stopped.some(value => !value)) throw new Error("A ChatGPT task could not stop safely. Stop the task before signing out.");
        models = { default: "", options: [] };
        await planAuth.signOut();
        planWarning = undefined;
      } catch (error) {
        if ((error as { code?: string }).code !== "chatgpt_revocation_unconfirmed") throw error;
        planWarning = (error as Error).message;
      } finally { planSigningOut = false; }
    },
    snapshot,
    usesOwnSignIn: (model) => !ownLogin || onOfficialProvider(model),
    reviewPermission,
    plainText,
    adapter: {
      provider: DRIVER_KIND,
      capabilities: {
        // The app-server protocol takes `model` (and `effort`) on turn/start,
        // sticky for later turns; no provider change and no clearing back to
        // the default (TurnStartParams, rust-v0.160.1). This driver itself
        // switches by thread/resume with `model` each turn. Nothing branches
        // on this flag; it feeds the capability registry only.
        sessionModelSwitch: "in-session",
        provenance: {
          sessionModelSwitch: {
            source: "protocol-schema",
            liveCheck: "pending",
            ref: "codex app-server TurnStartParams model/effort at rust-v0.160.1; Hattera v2 spike SP-2 (owner live check not run)",
          },
        },
        // Turns need a Codex sign-in (device code or ChatGPT plan login).
        login: "account",
        // A guest's turn runs with no environment and the shell off (guestConfined).
        guestTurns: "confined",
        // Its shell and apply_patch are the CLI's own tools.
        builtInTools: true,
        queueing: true,
        computerMcp: true,
        localComputerMcp: true,
        composioMcp: true,
        agentsMcp: true,
      customMcp: true,
        // Its hosted tool_search, which only its own provider's models on its
        // own sign-in are known to have.
        searchesTools: (model) => ownLogin && onOfficialProvider(model),
        phoneMcp: true,
        browserMcp: true,
        dataMcp: true,
        images: true,
        nativeImageInput: true,
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
        strictResume: true,
      },
      sendTurn,
      interruptTurn: async (key) => {
        await active.get(key)?.stop();
      },
      steer: async (key, text) => {
        const turn = active.get(key);
        return turn?.steer ? await turn.steer(text) : "refused";
      },
      finishTurn: async (key) => await active.get(key)?.finish?.() ?? false,
      respondToRequest: async (key, requestId, decision) => {
        const turn = active.get(key);
        const finish = turn?.asks.get(requestId);
        if (!finish) return "unavailable"; // settled, timed out, or turn gone
        return finish(decision.behavior, decision.message, "user", decision.lastingId);
      },
      hasSession: (key) => active.has(key),
      stopAll: async () => {
        await Promise.all([...active.values()].map(({ stop }) => stop()));
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    dispose: async () => {
      disposed = true;
      planGeneration++;
      await deviceAuthentication.dispose();
      await browserAuthentication.dispose();
      await planAuth?.dispose();
      await Promise.all([...active.values()].map(({ stop }) => stop()));
      await stopReviews();
      listeners.clear();
    },
  };
},
};
