// Generic ACP (Agent Client Protocol) driver core — one JSON-RPC-2.0-over-
// stdio session runtime that every ACP CLI harness (Grok Build, Gemini CLI,
// …) rides. Modeled on t3code's AcpSessionRuntime + per-agent AcpSupport
// split: the protocol mechanics live here, the per-harness quirks (spawn
// argv, auth method, model catalog, sign-in check) live in a small support
// object. Adding a harness = write server/drivers/acp/<name>.ts.
//
// One live agent process per session key (the thread unless the turn names
// another), as long as the spawn contract stays the same: the ACP handshake
// (initialize, authenticate) and the native session are established once,
// and later turns prompt the live session directly instead of paying the
// full handshake per message. The pool mirrors the Claude driver: a session
// closes after OMB_ACP_SESSION_IDLE_MS of quiet (default 10 minutes, floored
// by OMB_ACP_SESSION_IDLE_MIN_MS default 10s), when the spawn contract
// changes, when the child crashes, when an interrupt's cancel goes
// unanswered, and on stopAll/dispose. A resume cursor left by an earlier
// session resumes through session/load|resume when the process had to
// respawn. A turn whose process could not reach its own service before it was
// given the message is started again on a fresh one, a few times.
//
// ACP has no `turn/completed` notification: the `session/prompt` RPC *result*
// is the completion signal (it carries stopReason + usage). Permission
// requests arrive as server→client `session/request_permission` and surface
// as canonical request.opened events, answered fail-closed (nothing approved
// unless the agent explicitly offered an `allow`-kind option — option ORDER
// is never a security contract). session/load REPLAYS history as ordinary
// session/update notifications, so updates are double-gated: nothing emits
// before the prompt is sent, and `_meta.isReplay` updates are dropped. Session
// configuration is the exception: its live updates apply before prompting too.
import { mkdtempSync, rmSync } from "node:fs";
import { hasHatteraHelpers } from "../own-helpers.ts";
import { tokenUsage, tokenCount } from "../../../shared/token-usage.ts";
import { homedir, tmpdir } from "node:os";
import { lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";

import { PROVIDER_CREDENTIAL_ENV, stripControlPlaneEnv, WORKSPACE_CREDENTIAL_ENV } from "../../config.ts";
import { openStartupModelCatalog, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { decodeInjectId } from "../local-inject.ts";
import { DeviceAuthController, type DeviceSignIn } from "../device-auth.ts";
import { binaryIdentity } from "../../env-path.ts";
import { deletePromptSplitReceipt, promptHalves, readPromptSplitReceipt, splitSessionPrompt, writePromptSplitReceipt } from "../prompt-split.ts";
import type { PromptSplitReceipt } from "../prompt-split.ts";
import { describeSpawnFailure, execCli, killCliTree, probeTimedOut, spawnCli } from "../../procs.ts";
import { runAcpOneShot } from "./background-text.ts";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import {
  classifyQuiet, describeQuiet, lastSeenPhrase, LogTail, quietKey, sampleProcessTree,
  type LogSignal, type ProcessSample, type QuietState,
} from "./quiet-status.ts";

/** Signed in, signed out, or null: nobody knows, because the CLI did not
 * answer or the driver found a login it cannot check. */
export type SignInReading = boolean | null;

/** The agent waited on a sign-in instead of running the turn. */
class SignInWaitError extends Error {}

/** The agent did not answer a request within its limit. */
class AcpTimeoutError extends Error {
  readonly acpSessionFailure = true;
}

/**
 * A `host::model` pick talks to a loopback server with its own key.
 * Subscription ACP login (grok.com cached_token) must not fail that turn.
 */
export function skipSubscriptionAuthForLocalInject(model: string | undefined): boolean {
  return Boolean(decodeInjectId(model));
}

/** A catalog can contain credential-bearing native configuration, including late replies. */
export function acpNativeIncomingLogMessage(message: any, privateResponses: ReadonlySet<number>): unknown {
  if (!privateResponses.has(message?.id)) return message;
  return { jsonrpc: message.jsonrpc, id: message.id, ...(message.error !== undefined ? { error: "[MCP catalog error omitted]" } : { result: "[MCP catalog omitted]" }) };
}

import type {
  DriverCreateInput,
  EffortLevel,
  EngineInstall,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  ModelCatalog,
  ModelVariantOption,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  SessionModelSource,
  ProviderErrorCode,
  RequestOutcome,
  TextGenerationOptions,
  TurnImageInput,
} from "../../contracts.ts";
import { newEventId, newId, sessionKeyOf, TurnNotStartedError } from "../../contracts.ts";
import { augmentedPath, locateCli } from "../../env-path.ts";
import { supportsApprovalMode } from "../../../shared/approval-mode.ts";
import type { CatalogState, LoginNeed } from "../../../shared/routing.ts";
import { lastingLabel, THIS_ACTION } from "../../../shared/lasting-allow.ts";
import { MAX_QUESTION_TEXT, parseAskQuestions, parseChoices, questionAnswersByQuestion } from "../../../shared/ask-question.ts";

import { appendNative } from "../native.ts";
import { stableJson } from "../action-key.ts";
import { acpOwnShell, acpToolNames } from "./tool-name.ts";
import { searchedCall } from "./searched-call.ts";
import { KeptAnswers, type AskedAction } from "../../kept-answers.ts";
import { acpPermissionCommand, permissionLaunchCwd } from "../permission-command.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import { acpToolFacts, acpToolResult, createCommandCalls } from "../tool-facts.ts";
import { extractMcpImages } from "../../mcp-tool-images.ts";
import { redactSecretsInText } from "../../redact.ts";
import { recoveryPromptFor } from "../../resume-recovery.ts";
import { sessionIdlePolicy } from "../session-idle.ts";
import { type AwakeLimit, awakeLimit } from "../../awake-limit.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "../retry.ts";
import { inReviewFolder, REVIEW_MAX_CHARS, REVIEW_TIMEOUT_MS, reviewAnswer, reviewModel } from "../review-call.ts";
import { canUseMcpServer, narrowsNativeTools, parseToolScope } from "../../../shared/tool-scope.ts";
import { gateServer, mcpStdioServer } from "../../mcp-gate-config.ts";

/** Failures the person fixes on their provider account, not by retrying:
 * the process that reported one is healthy and stays pooled. */
export type AccountErrorCode = Extract<ProviderErrorCode,
  "invalid_credentials" | "inactive_subscription" | "insufficient_funds" | "quota_or_region_restriction">;
const ACCOUNT_ERROR_CODES: ReadonlySet<ProviderErrorCode> = new Set<AccountErrorCode>([
  "invalid_credentials", "inactive_subscription", "insufficient_funds", "quota_or_region_restriction",
]);
const isAccountError = (code: ProviderErrorCode | undefined): code is AccountErrorCode =>
  code !== undefined && ACCOUNT_ERROR_CODES.has(code);

/** ACP vendors put the actionable cause in error.data while keeping the
 * JSON-RPC message generic. Only surface known text fields, never a response
 * body/config dump, and redact before bounding the displayed diagnostic. */
function acpRpcError(value: any, method: string): Error {
  const message = typeof value?.message === "string" ? value.message : "ACP request failed";
  const data = value?.data;
  const detail = typeof data === "string" ? data
    : typeof data?.details === "string" ? data.details
    : typeof data?.message === "string" ? data.message
    : typeof data?.error?.message === "string" ? data.error.message
    : "";
  const context = [
    method,
    typeof data?.service === "string" ? `service: ${data.service}` : "",
    typeof data?.errorName === "string" ? data.errorName : "",
  ].filter(Boolean).join(", ");
  const diagnostic = `${detail && detail !== message ? `${message}: ${detail}` : message} (${context})`;
  const error = new Error(redactSecretsInText(diagnostic).slice(0, 1500));
  return Object.assign(error, { code: value?.code, data,
    // -32603 is JSON-RPC's internal error. Invalid params, unsupported
    // methods and auth refusals are user/configuration issues, not evidence
    // of a broken process. Preserve their session instead of retrying them.
    acpSessionFailure: value?.code === -32603,
  });
}

export interface AcpConfig {
  cli: string;
  fullAuto: boolean;
  /** Optional home for this instance's sessions. */
  workspace?: string;
}

/** A pending request.opened answer: the callback stored in the running
 *  turn's asks map (shared shape with the runtime Turn record). */
type AcpAskFinish = (
  behavior: string,
  source?: "user" | "timeout" | "system",
  message?: string,
  always?: boolean,
  lastingId?: string,
) => RequestOutcome;

/** The running turn a pooled session is servicing — the per-turn half of
 *  the bookkeeping (Claude's Session.turn, split the same way). Server
 *  requests and updates that arrive between turns see `current: null`. */
interface AcpTurn {
  turnId: string;
  /** the model-resolved turn (see resolveTurnModel) */
  turn: SendTurnInput;
  turnConfig: AcpConfig;
  controlsHost: boolean;
  /** The bot's servers whose tools Hattera may search for this agent. */
  searched: ReadonlySet<string>;
  state: {
    settled: boolean; promptSent: boolean; text: string; producedItem: boolean; startupActivity: boolean; stopped: boolean;
    /** Compaction detection: peak and last reported context size, and
     * whether a report collapsed below the peak. */
    usagePeak: number | null;
    usageLast: number | null;
    usageCompacted: boolean;
  };
  acknowledge: () => void;
  asks: Map<string, AcpAskFinish>;
  /** Answer a waiting permission if a lasting yes given since covers it. */
  rechecks: Map<string, () => void>;
  /** Tool calls the agent started and has not yet reported finished. A tool
   * such as `sleep` or a quiet build sends nothing while it runs, so the
   * prompt's silence watchdog waits for these as it does for asks. */
  runningTools: Set<string>;
  /** The turn's running shell calls, for their typed results (SV-02). */
  commandCalls: ReturnType<typeof createCommandCalls>;
  /** Synthetic item ids handed to `tool_call` notifications the agent sent
   * without a `toolCallId`: lifecycle consumers pair a tool's start with
   * its completion by `itemId` (the tool chip's result among them), so an
   * unkeyed call must still carry one stable id across both events. */
  unkeyedToolIds: string[];
  interruptTimer: ReturnType<typeof setTimeout> | null;
  /** ends the quiet-status watch started with the prompt */
  stopQuietWatch: (() => void) | null;
  flushAssistantText: () => void;
  /** fold a session config snapshot into sessionConfigResult + the picker */
  receiveModelVariants: (result: any) => void;
}

/** A live JSON-RPC-2.0 connection over one agent child's stdio: pending
 *  request bookkeeping, UTF-8-safe line framing, and native logging. */
interface AcpConnection {
  send(obj: unknown): void;
  /** `timeoutMs` is a hard deadline from the request; `idleMs` is the prompt
   *  only (the one request that legitimately streams for minutes) and restarts
   *  on every inbound line, so it trips solely on total silence. `idleMessage`
   *  becomes the rejection error. */
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    receive?: (result: any) => void,
    idleMs?: number,
    idleMessage?: string | (() => string),
  ): Promise<any>;
  /** when the child last wrote a line */
  readonly lastInboundAt: number;
  /** restart every idle deadline: proof of life from outside the wire */
  touch(): void;
  failAll(error: Error): void;
  /** stop dispatching child output — pending RPCs reject, nothing parses */
  close(): void;
}

/** One live ACP agent process per session key, kept across turns. The spawn
 *  handshake (initialize/authenticate) and the native session are paid once;
 *  later turns prompt the live session. The pool shape is the Claude
 *  driver's: spawn contract in, quiet-timeout out, crash drops the record. */
interface AcpSession {
  /** the thread this process serves, for its native log */
  threadId: string;
  /** what the driver pools this process under: the turn's session key
   * (SendTurnInput.sessionKey), which is the thread id unless the caller
   * named another. Not `sessionKey` below, the establishment inputs. */
  poolKey: string;
  child: ReturnType<typeof spawnCli>;
  acp: AcpConnection;
  launch: { command: string; args?: string[] };
  /** the environment the child was spawned with */
  env: Record<string, string | undefined>;
  cwd: string;
  /** the spawn contract — a different one means a fresh process */
  contractKey: string;
  /** the engine changed while this process ran a turn: it closes when
   * that turn ends instead of staying pooled (retireSessions) */
  retireAfterTurn?: boolean;
  /** the establishment inputs (mcpServers, the tool selection) the live
   *  native session was built with. They ride session/new and session/load,
   *  not the process argv, and stay the same until a turn's integrations or
   *  grants change. A change re-establishes the session on the same child,
   *  or on a fresh one where the support asks for it (restartOnMcpChange). */
  sessionKey: string | null;
  /** the live native session id, or null until one is established */
  sessionId: string | null;
  /** the agent's last config-option snapshot; persists across turns so an
   *  unchanged model skips the session/set_config_option RPC */
  sessionConfigResult: any;
  /** initialize's result — requested once per process */
  initResult: any;
  /** authenticate answered on this process; a turn that skips subscription
   *  auth neither checks nor marks it */
  authenticated: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closing: boolean;
  /** the child exited — the record is dropped and the next turn respawns */
  dead: boolean;
  stderr: string;
  /** the running turn, or null between turns */
  current: AcpTurn | null;
  /** the last model fallback reported on this process ("wanted\nused"), so
   * a pooled conversation says it once rather than on every turn */
  fallbackNotice?: string;
  /** the model the process was told to start sessions on (sessionModelEnv) */
  launchModel?: string;
}

/** Per-harness specifics — everything that differs between Grok, Gemini, … */
export interface AcpSupport {
  /** Verified native catalog parameters, applied before both new and restored sessions. */
  toolScopeSessionParams?(turn: SendTurnInput, initializeResult: unknown, hasMcp: boolean,
    context: { config: AcpConfig; env: Record<string, string | undefined>; cwd: string }): Record<string, unknown>;
  /** Existing native restrictions also participate in scoped session reuse. */
  toolScopeCacheKey?(context: { config: AcpConfig; env: Record<string, string | undefined>; cwd: string }): string;
  driverKind: string;
  displayName: string;
  /** Omit for subscription CLIs (the default). Custom-only CLIs sit below
   *  the picker-rail divider and have no first-party cloud catalog. */
  access?: "subscription" | "custom";
  models: { default: string; options: Array<{ id: string; label: string; ownChoice?: true }> };
  /** Effort levels this harness's CLI accepts, ascending. Omit when it has
   * no reasoning-effort control. Static for the same reason `models` is:
   * describe() runs before any session exists, so there is no _meta to read
   * — eventually both should come from initialize's _meta.modelState. */
  effortLevels?: readonly EffortLevel[];
  /** Discover and select opaque model variants through ACP config options. */
  modelVariants?: boolean;
  /** Default CLI binary name if the instance config doesn't override it. */
  defaultCli: string;
  /** The live catalog reads Hattera's models.dev catalog (ProviderDriver
   * metadata.readsModelCatalog). */
  readsModelCatalog?: boolean;
  /** The agent holds back the tools of its MCP servers itself and searches
   * them: always, or from this version on. Leave it out unless that is known
   * from its documentation, its code or a measurement. Hattera then searches
   * for it; an agent that also does would have to search twice. */
  searchesTools?: true | VersionTriple;
  /** A slow CLI may need longer than the default 8 seconds to report its version. */
  versionProbeTimeoutMs?: number;
  /** Optional live model catalog. A failed lookup keeps the last usable catalog.
   *  `config` is the instance decode so a support can ask the same binary it
   *  will spawn (custom `cli` paths), not whatever happens to be named on PATH. */
  resolveModels?(
    environment: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
  ): ModelCatalog | Promise<ModelCatalog>;
  /** Some managed agents are intentionally not probed during app startup.
   * Their explicit Refresh action remains the only network/process boundary. */
  resolveModelsOnCreate?: boolean;
  /** Native-protocol log label, e.g. "grok.acp". */
  nativeSource: string;
  /** Whether models behind this ACP harness can consume a referenced image.
   * Most coding agents can open local files; opt out for text-only agents. */
  images?: boolean;
  /** Narrow compatibility exception for a CLI with verified native image
   * transport but a defective initialize capability (never a path fallback). */
  acceptsUnadvertisedImages?(initializeResult: unknown): boolean;
  /** Message shown when the CLI is present but not signed in. */
  loginNote: string;
  /** How a user installs this harness's CLI; surfaced by the setup UI. */
  install?: EngineInstall;
  /** The CLI's own device-code login (`grok login --device-auth`), offered
   * in the app wherever this engine reads signed out. It runs with the same
   * binary and environment as the turns, and is confirmed by isAuthenticated's
   * own evidence (device-auth.ts). */
  deviceSignIn?: DeviceSignIn;
  /** CLI argv AFTER the binary name to enter ACP stdio mode. */
  spawnArgs(config: AcpConfig, turn: SendTurnInput): string[];
  /** Provider credential variables this ACP child is allowed to inherit. */
  credentialEnv?: readonly string[];
  /** Select the model through a session config option instead of argv, for
   *  harnesses whose ACP subcommand takes no -m (opencode). The agent must
   *  CONFIRM the requested model before we prompt: silently running a model
   *  other than the one the picker shows is the failure this guards. */
  selectModel?: { configId: string };
  /** With `selectModel`: the model a turn runs when it asked for none, or for
   * one this live session does not offer (a retired id saved on an old bot).
   * Receives the session's config snapshot and the instance catalog default;
   * returns an offered model, or null to keep today's strict behaviour. A
   * replaced, non-empty request is reported to the person as a notice.
   * `environment` is the one the session's process runs with, so a support
   * can read what the runtime itself reads (OpenCode's models catalog), and
   * `cwd` the folder its session works in (for project config). */
  fallbackModel?(sessionConfig: unknown, catalogDefault: string, environment: Record<string, string | undefined>, cwd: string): string | null;
  /** The environment variable this runtime reads its new-session default
   * model from. Set at spawn to the turn's model so session/new already runs
   * it and the separate model switch is skipped. It is not part of the spawn
   * contract: a later model change still goes over the wire. The runtime
   * takes any id from it unchecked (Antigravity even adds it to the session's
   * list), and the switch it replaces was the only check, so it is set only
   * for a model this account has itself offered: in the discovered catalog,
   * or in a session list from a process started without it. */
  sessionModelEnv?: string;
  /** Part of the spawn contract beside the environment: state outside it
   * that a running process never reads again (OpenCode's auth.json), so a
   * conversation whose process predates a change gets a fresh one. */
  spawnFingerprint?(env: Record<string, string | undefined>, config: AcpConfig): string;
  /** The approval mode is applied to the session on every turn (in
   * configureSession) and nothing about the process depends on it, so an
   * approval change must not respawn the process. The pooled session may
   * still hold an earlier turn's looser mode, so configureSession must set
   * this turn's mode and throw unless the runtime confirms it; the core then
   * sends no prompt and discards the process (see approvalUnconfirmed). */
  sessionScopedApproval?: boolean;
  /** False when this engine cannot run memory upkeep's one-shot text call
   * cleanly (generateMemoryText, ./background-text.ts). On by default. */
  backgroundText?: false;
  /** Mutate the child env in place: strip a key, inject a policy. Receives the
   *  instance config so a support can vary with fullAuto, and the instance
   *  environment so it can tell a key the server put there on purpose from
   *  one riding along in the server's own env. */
  transformEnv?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
    instanceEnvironment: Readonly<Record<string, string>>,
  ): void;
  /** Resolve a managed or account-scoped executable just before use. */
  resolveCommand?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
  ): Promise<{ command: string; args?: string[]; env?: Record<string, string | undefined> }>;
  /** A folder every turn runs in, over the conversation's own (an owner's
   * own agent set to one folder). Undefined: the conversation's folder. */
  fixedCwd?(config: AcpConfig): string | undefined;
  /** Snapshot override for agents whose binary has no conventional --version. */
  snapshot?(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
  ): Promise<ProviderSnapshot>;
  /** Google Antigravity resumes through session/resume, not session/load. */
  resumeMethod?: "load" | "resume";
  /** Some agents acknowledge a live load without applying new MCP credentials. */
  restartOnMcpChange?: boolean;
  /** Route workspace file access through ACP so edits retain approval cards. */
  clientFileSystem?: boolean;
  /** Do not retain stderr from providers that may place OAuth material there. */
  redactStderr?: boolean;
  /** The agent's own debug log for a native session, read while a prompt is
   * quiet: any new line proves the process alive, and `parse` picks out what
   * is worth telling the person (a retry, a compression). Return null when
   * this process keeps no log. */
  statusLog?: {
    path(env: Record<string, string | undefined>, sessionId: string): string | null;
    parse(line: string): LogSignal | null;
  };
  /** Bound provider-native tool payloads before writing diagnostic logs. */
  sanitizeToolPayload?: boolean;
  /** Mutate the child env after the turn model is known. Catalog refresh and
   *  snapshot share `transformEnv` and must not see a per-turn overlay.
   *  `sessionKey` names the process the env is for (SendTurnInput.sessionKey,
   *  the thread id unless the turn named another): per-process files key on it. */
  applyTurnEnv?(
    env: Record<string, string | undefined>,
    ctx: { model?: string; requestedModel?: string; fullAuto: boolean; botId?: string; cwd: string; toolScope?: SendTurnInput["toolScope"]; sessionKey: string; hatteraHelpers?: boolean; mcpServers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> },
  ): void;
  /** Pick the ACP authenticate methodId from initialize's advertised
   * authMethods; return null to skip the authenticate step. `env` is the
   * environment the agent process was spawned with. */
  pickAuthMethod(authMethods: Array<{ id?: string }>, env: Record<string, string | undefined>): string | null;
  /** "fail": abort if auth is missing/errors (subscription CLIs).
   * "fail-request": cached API credentials need no method, but a requested
   * OAuth login must succeed. "continue": proceed on an ambient login. */
  authFailure: "fail" | "fail-request" | "continue";
  /** What a person must do before a turn can run, declared beside
   * isAuthenticated so the two agree (ProviderAdapter capabilities.login).
   * Omit when undecided: the capability registry then reports unknown. */
  login?: LoginNeed;
  /** snapshot(): can this harness actually run a turn? (env already carries the
   *  merged config). May be async for harnesses that have to ask the CLI. */
  isAuthenticated(
    env: Record<string, string | undefined>,
    config: AcpConfig,
    instanceId: string,
  ): SignInReading | Promise<SignInReading>;
  /** Whether a turn on this model runs on the sign-in isAuthenticated reads
   * (ProviderInstance.usesOwnSignIn). Default: every model but one served on
   * this computer. */
  usesOwnSignIn?(model: string, env: Record<string, string | undefined>): boolean;
  /** How this account is paid for, where its own setup says so. */
  billing?(env: Record<string, string | undefined>): ProviderSnapshot["billing"];
  /** This authenticate method opens a browser sign-in when the agent has no
   * working login. It is sent only once a login was read, never to get one. */
  startsSignIn?(methodId: string): boolean;
  /** Refuse a first-party cloud turn before spawning when snapshot auth is
   * false. Local injected models deliberately bypass this subscription gate. */
  requireAuthenticationBeforeSpawn?: boolean;
  /** Classify provider-native failures without coupling the core to messages. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** Plain words for an account failure (bad key, no credit, a used-up
   * quota, no subscription) in place of the provider's raw RPC text. */
  describeAccountError?(code: AccountErrorCode, model?: string): string;
  /** Compose the session/prompt text. Default prepends the persona. */
  buildPromptText?(turn: SendTurnInput): string;
  /** Rewrite a picker id (`omlx::model`) into the CLI-native id before spawn
   * and session/select. Local inject writers live here so the child sees a
   * model it already knows. */
  resolveTurnModel?(
    model: string | undefined,
    env: Record<string, string | undefined>,
  ): string | undefined;
  /** Apply per-session settings between session/new (or session/load) and the
   * first session/prompt. Some CLIs ignore argv and take the model/mode over
   * the wire instead (droid), so this is the only place the pick can land; a
   * throw here fails the turn rather than silently running another model. */
  configureSession?(ctx: {
    request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>;
    sessionId: string;
    env: Record<string, string | undefined>;
    config: AcpConfig;
    turn: SendTurnInput;
    /** `session/new` (or `session/load`) advertised model list, verbatim. Some
     * CLIs namespace their ACP model ids differently from their argv `--model`
     * slugs (Cursor answers `default[]` where the CLI calls it `auto`), so a
     * driver that only knows the argv slug cannot form a valid set_model
     * without this. Empty when the agent advertised none. */
    sessionModels: Array<{ modelId?: string; name?: string }>;
    /** Last model acknowledged by session/new/load/set_model, preserved for pooled turns. */
    currentModelId?: string;
    /** Tell the person the session runs another model than the one picked.
     * Said once per process for the same message, like the core fallback. */
    notice: (message: string) => void;
  }): Promise<void>;
}

const envOr = (key: string, fallback: number): number => Number(process.env[key] ?? fallback);
const INIT_TIMEOUT = 300_000;
/** An agent with a working login answers authenticate at once. Where the method
 * may open a browser sign-in, a longer wait is that, and no chat turn waits
 * for it. */
const authenticateTimeoutMs = () => envOr("OPENMAUS_ACP_AUTHENTICATE_TIMEOUT_MS", 30_000);
const SESSION_CONFIG_TIMEOUT = 300_000; // configureSession's per-request default
const NEW_SESSION_TIMEOUT = 300_000;
const LOAD_SESSION_TIMEOUT = 120_000; // history replay on a long thread is slow
/** How long a quiet agent shows no sign of life before it is called stuck. */
const ACP_STUCK_AFTER_MS = 180_000;
/** ACP agents may compact their own history without telling the client;
 * re-send the full prompt after this many bare turns as a backstop to
 * compaction detection. */
const ACP_PROMPT_RE_ANCHOR_TURNS = 8;
/** A reported context below this share of the peak marks a compaction.
 * OpenCode compactions measured 30-52% of the peak; ordinary dips stay
 * above 83%. A false alarm costs one extra full prompt. */
const ACP_COMPACTION_COLLAPSE_RATIO = 0.6;
// Read lazily (not at import) so a test can shorten the window. Unlike the
// setup calls above, session/prompt legitimately streams for minutes, so a
// wall-clock deadline would false-positive: this guard only trips when the
// child sends nothing at all for the whole window (a wedged OpenCode turn
// streams thought chunks, then goes silent forever and never resolves). 0
// disables the guard, restoring the pre-fix "hang until the user cancels"
// behavior.
//
// Healthy agents go silent for minutes too. Qwen Code 0.24 sends nothing
// over ACP while it compresses history, while it backs off a rate limit
// (60 s up to 5 min per wait), or while one model request runs (its SDK
// waits up to 600 s). The old 180 s default killed those turns mid-work,
// and the retry redid it all. A false trip costs the whole turn; a real
// wedge only costs waiting, and the user can press Stop - so the default
// sits above the longest normal silence.
export const DEFAULT_ACP_PROMPT_IDLE_MS = 15 * 60_000;
const promptIdleTimeoutMs = (): number => {
  const raw = process.env.OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_ACP_PROMPT_IDLE_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};
const formatQuietLimit = (ms: number): string =>
  ms >= 120_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
/** Keep a turn's set of running tool calls in step with the agent's
 * `tool_call` / `tool_call_update` notifications: a call is running from
 * the first update that is not terminal until one that is. A `tool_call`
 * without a status is pending (ACP's default); a `tool_call_update` without
 * one leaves the call as it was. */
function trackRunningTool(current: AcpTurn, update: { toolCallId?: unknown; status?: unknown }, defaultStatus?: "pending"): void {
  if (typeof update.toolCallId !== "string" || !update.toolCallId) return;
  const status = update.status ?? defaultStatus;
  if (status === "completed" || status === "failed") current.runningTools.delete(update.toolCallId);
  else if (status === "pending" || status === "in_progress") current.runningTools.add(update.toolCallId);
}

let unkeyedToolSeq = 0;
/** Stamp an unkeyed `tool_call` with a synthetic id and queue it for the
 * call's first terminal update, which carries no id of its own to match.
 * FIFO is the best available pairing when the agent omits `toolCallId`:
 * the ids exist to pair start with completion, not to order concurrent
 * unkeyed calls, and the synthetic id deliberately stays out of
 * `runningTools` so turn-settle semantics are unchanged. */
function nextUnkeyedToolId(current: AcpTurn): string {
  const id = `acp-tool-unkeyed-${++unkeyedToolSeq}`;
  current.unkeyedToolIds.push(id);
  return id;
}
const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

function acpVariantOption(result: any): { configId: string; options: ModelVariantOption[]; currentValue?: string } | undefined {
  const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(
    (entry: any) => entry?.type === "select" && typeof entry.id === "string"
      && (entry.id === "effort" || entry.category === "thought_level"),
  );
  if (!option) return;
  const options: ModelVariantOption[] = [];
  const seen = new Set<string>();
  const collect = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry?.value === "string" && !seen.has(entry.value)) {
        seen.add(entry.value);
        options.push({ id: entry.value, label: typeof entry.name === "string" ? entry.name : entry.value });
      } else if (Array.isArray(entry?.options)) collect(entry.options);
    }
  };
  collect(option.options);
  return {
    configId: option.id,
    options,
    ...(typeof option.currentValue === "string" ? { currentValue: option.currentValue } : {}),
  };
}
const TOOL_LOG_TEXT_LIMIT = 64_000;

/** Every model id a session config snapshot offers under `configId`,
 * flattening grouped options. Empty when the agent listed none. */
export function offeredModels(result: any, configId: string): string[] {
  const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(
    (entry: any) => entry?.id === configId,
  );
  const ids: string[] = [];
  const visit = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry?.value === "string") ids.push(entry.value);
      else if (Array.isArray(entry?.options)) visit(entry.options);
    }
  };
  visit(option?.options);
  return ids;
}

async function readAcpImageBlocks(images: readonly TurnImageInput[]) {
  return Promise.all(images.map(async (image) => ({
    type: "image" as const,
    data: (await readFile(image.path)).toString("base64"),
    mimeType: image.mime,
  })));
}

function sanitizeToolLogValue(value: unknown, budget: { nodes: number; text: number }, depth = 0): unknown {
  if (depth > 12 || budget.nodes-- <= 0) return undefined;
  if (typeof value === "string") {
    if (/^data:image\//iu.test(value) || budget.text <= 0) return undefined;
    const limit = Math.min(TOOL_LOG_TEXT_LIMIT, budget.text);
    const text = value.length <= limit ? value : `[Earlier output truncated]\n\n${value.slice(-limit)}`;
    budget.text -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      const sanitized = sanitizeToolLogValue(entry, budget, depth + 1);
      return sanitized === undefined ? [] : [sanitized];
    });
  }
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).flatMap(([key, entry]) => {
    if ((record.type === "image" && (key === "data" || key === "blob")) ||
      (key === "blob" && typeof record.mimeType === "string" && record.mimeType.startsWith("image/"))) return [];
    const sanitized = sanitizeToolLogValue(entry, budget, depth + 1);
    return sanitized === undefined ? [] : [[key, sanitized]];
  }));
}

function sanitizeAcpToolMessage(message: any): unknown {
  const isToolUpdate = message?.method === "session/update"
    && ["tool_call", "tool_call_update"].includes(message?.params?.update?.sessionUpdate);
  const isPermission = message?.method === "session/request_permission";
  if (!isToolUpdate && !isPermission) return message;
  return sanitizeToolLogValue(message, { nodes: 512, text: TOOL_LOG_TEXT_LIMIT });
}

/** The environment an ACP agent process starts with: this server's, the
 * instance's own, and the augmented PATH, without any credential the driver
 * does not name. */
export function acpChildEnv(environment: Record<string, string>, credentialEnv: readonly string[] = []): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...environment,
    PATH: augmentedPath(),
  };
  const allowedCredentials = new Set(credentialEnv);
  // two lists, one rule: foreign PROVIDER keys must not flip a CLI's
  // billing off its own login, and WORKSPACE credentials (boat token,
  // voice key, …) are the harness's secrets: riding along in
  // `...process.env` is not a grant. A driver keeps only what its
  // credentialEnv allowlist names.
  for (const key of [...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV]) {
    if (!allowedCredentials.has(key)) delete env[key];
  }
  // The operator's own secrets are outside any driver's allowlist.
  stripControlPlaneEnv(env);
  return env;
}

function decodeAcpConfig(defaultCli: string) {
  return (raw: unknown): AcpConfig => {
    const o = (raw ?? {}) as Record<string, unknown>;
    return {
      cli: typeof o.cli === "string" ? o.cli : defaultCli,
      fullAuto: o.fullAuto === true,
      workspace: typeof o.workspace === "string" ? o.workspace : undefined,
    };
  };
}

/**
 * ACP JSON-RPC-over-stdio driver. Harness differences (argv, auth, catalog)
 * live in `support`; this is the shared handshake and turn runtime.
 */
/** What "the same operation" means for a remembered session allow: the
 * tool call's shape with keys sorted, so two identical requests key alike
 * however the agent ordered its JSON. null when nothing identifies it. */
function sessionOperationKey(toolCall: any): string | null {
  const rawInput = toolCall?.rawInput;
  const command = typeof rawInput?.command === "string" ? rawInput.command : undefined;
  const hasInput = rawInput && typeof rawInput === "object" && Object.keys(rawInput).length > 0;
  if (!command && !hasInput) return null;
  return stableJson({
    kind: toolCall?.kind,
    title: toolCall?.title,
    command,
    input: rawInput,
    locations: toolCall?.locations,
  });
}

/** The files a tool call says it is about, beside its input. */
function acpLocations(toolCall: any): string[] {
  return (Array.isArray(toolCall?.locations) ? toolCall.locations : []).map((location: any) => location?.path)
    .filter((path: unknown): path is string => typeof path === "string" && path !== "");
}

/** The banner an ACP CLI prints for `--version`. Hermes writes its whole banner
 *  to stderr with an empty stdout, so an stdout-only read reports a perfectly
 *  good install as "CLI not found". Prefer stdout; fall back to the first
 *  stderr line; null when both are empty. */
export function versionFromProbe(stdout: string | undefined, stderr: string | undefined): string | null {
  const out = (stdout ?? "").trim();
  if (out) return out;
  const err = (stderr ?? "").trim().split(/\r\n|\n|\r/, 1)[0]?.trim() ?? "";
  return err || null;
}

/** A parsed dotted version triple — the shape every harness's version gate
 * compares, whatever its banner looks like. */
export type VersionTriple = readonly [number, number, number];

/** The first dotted numeric triple in a version banner, or null when there is
 * none. A wrapper that prints its own banner first still parses: the triple
 * is the version wherever it appears. */
export function parseVersionTriple(value: string): VersionTriple | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `installed` compares at or above `floor`, componentwise. Every
 * version floor in the tree is a dotted triple. */
export function versionAtLeast(installed: VersionTriple, floor: VersionTriple): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (installed[i] !== floor[i]) return installed[i] > floor[i];
  }
  return true;
}

export function createAcpDriver(support: AcpSupport): ProviderDriver<AcpConfig> {
  // Without a per-turn configureSession nothing would ever apply the mode
  // that sessionScopedApproval keeps out of the spawn contract.
  if (support.sessionScopedApproval && !support.configureSession) {
    throw new Error(`${support.displayName}: sessionScopedApproval needs configureSession to apply each turn's mode`);
  }
  const DRIVER_KIND = support.driverKind;
  const SOURCE = support.nativeSource;
  const decodeConfig = decodeAcpConfig(support.defaultCli);
  const DENY_TIMEOUT_NOTE =
    "Hattera: nobody answered this permission request in time. Skip this action and finish what you can without it.";
  // shown to the person: no engine slug, and what to do next
  const QUESTION_NO_MATCH_NOTE =
    "That answer isn't one of the choices this engine can take, so the question was closed and the turn stopped. Ask again and pick one of the options.";

  const NO_ONE_TIME_YES_NOTE =
    "This agent cannot be allowed just this once: it only offers a permission it keeps. The action was not run and the turn stopped.";
  const NO_ONE_TIME_NO_NOTE =
    "This agent has no way to be told no just this once, so its turn was stopped instead. The action was not run.";
  const NO_SUCH_LASTING_YES_NOTE =
    "The agent did not offer that lasting permission for this request. The action was not run and the turn stopped.";
  const ALLOWED_ONCE_ONLY_NOTE =
    "This action was allowed once. It cannot be remembered for this session, so the agent will ask again next time.";

  return {
    driverKind: DRIVER_KIND,
    metadata: {
      displayName: support.displayName,
      supportsMultipleInstances: true,
      access: support.access ?? "subscription",
      ...(support.readsModelCatalog ? { readsModelCatalog: true } : {}),
    },
    install: support.install,
    models: support.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {
      const { instanceId, config } = input;
      const childEnv = (activeConfig = config) => {
        const env = acpChildEnv(input.environment, support.credentialEnv);
        support.transformEnv?.(env, activeConfig, instanceId, input.environment);
        return env;
      };
      /** The last sign-in reading; undefined before the first. */
      let signIn: SignInReading | undefined;
      /** The version the last look at the CLI gave. */
      let installed: VersionTriple | null = null;
      const searchesTools = (): boolean => support.searchesTools === true
        || (support.searchesTools !== undefined && installed !== null && versionAtLeast(installed, support.searchesTools));
      const readSignIn = async (env: Record<string, string | undefined>, activeConfig: AcpConfig): Promise<SignInReading> =>
        (signIn = await support.isAuthenticated(env, activeConfig, instanceId));
      const usesOwnSignIn = (model: string): boolean => support.access !== "custom" && !skipSubscriptionAuthForLocalInject(model)
        && (support.usesOwnSignIn?.(model, childEnv()) ?? true);
      /** A method that may open a login depends on the reading, and the last one
       * gave none or no answer. */
      const needsSignInReading = () => support.startsSignIn !== undefined && (signIn === undefined || signIn === null);
      /** The authenticate method to send, unless it would start a sign-in. */
      const silentAuthMethod = (methods: Array<{ id?: string }>, env: Record<string, string | undefined>): string | null => {
        const methodId = support.pickAuthMethod(methods, env);
        return methodId && signIn !== true && support.startsSignIn?.(methodId) ? null : methodId;
      };
      let models = support.models;
      // Models this account itself offered (see sessionModelEnv): the
      // discovered catalog, never the static one, or a live session's list.
      let accountModels: ReadonlySet<string> | null = null;
      // What the last probe gave (P1-19): a failed or empty probe keeps the
      // last usable catalog, and says so instead of going quiet.
      let catalogProbe: Omit<CatalogState, "models"> = { state: models.options.length ? "ok" : "empty",
        reason: models.options.length ? null : `${support.displayName} has not listed its models yet.`, observedAt: null };
      const refreshModels = async () => {
        if (!support.resolveModels) return;
        try {
          const resolved = await support.resolveModels(childEnv(), config, instanceId);
          if (resolved.options.length) {
            models = resolved;
            accountModels = new Set(resolved.options.map((option) => option.id));
            catalogProbe = { state: "ok", reason: null, observedAt: Date.now() };
          } else {
            catalogProbe = { state: "empty", reason: `${support.displayName} answered with no models.`, observedAt: Date.now() };
          }
        } catch (error) {
          // Keep the last usable catalog when an optional discovery source is down.
          catalogProbe = { state: "probe_failed", reason: error instanceof Error ? error.message : String(error), observedAt: Date.now() };
        }
        try { writeStartupModelCache(instanceId, models); } catch { /* derived cache */ }
      };
      // A later start serves the saved list and refreshes behind listen.
      // The first run still waits so the seeded default model does not change.
      // Engines with no resolver (Gemini, custom ACP) and Antigravity
      // (resolveModelsOnCreate: false) stay on the instant path.
      let startupModelRefresh: Promise<void> | null = null;
      if (support.resolveModels && support.resolveModelsOnCreate !== false) {
        startupModelRefresh = (await openStartupModelCatalog({
          instanceId,
          ownChoice: support.models.options.find((option) => option.ownChoice)?.id,
          use: (catalog) => { models = catalog; },
          current: () => models,
          refresh: refreshModels,
        }))?.pending ?? null;
      } else if (support.resolveModelsOnCreate !== false) {
        await refreshModels();
      }
      const deviceSignIn = support.deviceSignIn
        ? new DeviceAuthController(support.deviceSignIn, { cli: config.cli, environment: () => childEnv(), onAuthenticated: refreshModels })
        : null;
      const listeners = new Set<RuntimeEventListener>();
      interface Turn {
        stop: () => void;
        interrupt: () => void;
        turnId: string;
        asks: Map<string, AcpAskFinish>;
      }
      const active = new Map<string, Turn>();
      // One live agent process per session key (the thread unless the turn
      // names another, SendTurnInput.sessionKey), kept across turns, like the
      // Claude driver's pool. The ACP handshake (initialize, authenticate) and the
      // native session are established once; a later turn on the same spawn
      // contract prompts the live session instead of paying the handshake
      // again. An idle session closes after SESSION_IDLE_MS of quiet.
      const sessions = new Map<string, AcpSession>();
      // Closing removes a session from the pool, not its native writer lease.
      // Retain every closing Qwen child until its process tree is gone, even
      // when Stop or a failed turn lets another turn start during cleanup.
      const retiring = new Map<string, Set<ReturnType<typeof spawnCli>>>();
      const retireChild = async (key: string, child: ReturnType<typeof spawnCli>): Promise<boolean> => {
        let children = retiring.get(key);
        if (!children) retiring.set(key, children = new Set());
        children.add(child);
        const stopped = await killCliTree(child);
        if (stopped) {
          children.delete(child);
          if (!children.size && retiring.get(key) === children) retiring.delete(key);
        }
        return stopped;
      };
      const { idleMs: SESSION_IDLE_MS } = sessionIdlePolicy("ACP");

      const closeSession = (key: string, why: string) => {
        const session = sessions.get(key);
        if (!session || session.closing) return;
        session.closing = true;
        if (session.idleTimer) clearTimeout(session.idleTimer);
        appendNative(session.threadId, { dir: "out", source: SOURCE, msg: { close: why } });
        // a new turn must never adopt a closing session
        sessions.delete(key);
        session.acp.close();
        // EOF is not a guaranteed exit signal. Qwen must be tracked before
        // another turn can resume its history; other agents keep their grace.
        try {
          session.child.stdin.end();
        } catch {}
        if (support.restartOnMcpChange) void retireChild(key, session.child);
        else {
          const kill = setTimeout(() => {
            void killCliTree(session.child);
          }, 5_000);
          kill.unref?.();
        }
      };
      const armIdle = (key: string) => {
        const session = sessions.get(key);
        if (!session) return;
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.idleTimer = setTimeout(() => closeSession(key, "idle"), SESSION_IDLE_MS);
        session.idleTimer.unref?.();
      };
      const kept = (input.keptAnswers ?? new KeptAnswers()).forEngine(instanceId);

      const emit = (event: RuntimeEvent) => {
        for (const listener of listeners) listener(event);
      };

      // ACP content blocks may carry a complete raster image inline. Keep the
      // bytes on the wire, but never duplicate megabytes of base64 into the
      // provider-native diagnostic log in either direction.
      const nativeLogMessage = (msg: any): unknown => {
        let redacted = msg;
        const prompt = msg?.method === "session/prompt" ? msg?.params?.prompt : null;
        if (Array.isArray(prompt)) {
          redacted = {
            ...msg,
            params: {
              ...msg.params,
              prompt: prompt.map((content: any) =>
                content?.type === "image" && typeof content.data === "string"
                  ? { ...content, data: `[image data: ${content.data.length} base64 chars]` }
                  : content
              ),
            },
          };
        }
        const content = redacted?.params?.update?.content;
        if (
          redacted?.method !== "session/update" ||
          redacted?.params?.update?.sessionUpdate !== "agent_message_chunk" ||
          content?.type !== "image" ||
          typeof content.data !== "string"
        ) return support.sanitizeToolPayload ? sanitizeAcpToolMessage(redacted) : redacted;
        redacted = {
          ...redacted,
          params: {
            ...redacted.params,
            update: {
              ...redacted.params.update,
              content: { ...content, data: `[image data: ${content.data.length} base64 chars]` },
            },
          },
        };
        return support.sanitizeToolPayload ? sanitizeAcpToolMessage(redacted) : redacted;
      };
      const base = (threadId: string, turnId: string) => ({
        eventId: newEventId(),
        provider: DRIVER_KIND,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      });

      // ACP session mcpServers: stdio is the baseline every ACP agent
      // supports (mcpCapabilities.http/.sse only add EXTRA transports), so
      // an injected stdio proxy — e.g. the peer-agent comms tool — attaches
      // fine here. env is the ACP {name,value}[] shape.
      //
      // A URL server is always mounted as Hattera's remote proxy, even
      // for an agent that advertises http/sse: the proxy opens the
      // connection with the same minimal handshake as Settings → Test
      // (mcp-http.ts), where an agent's own MCP client adds capability
      // fields a strict server refuses (grok 1.0.25 sends
      // capabilities.extensions; rmcp 3.2, which it links, can add
      // elicitation.form.schemaValidation, the field a Voluum
      // server named before every tool came back "Tool not found"). The
      // catalog passes through whole only for an agent that searches tools
      // itself (AcpSupport.searchesTools).
      type AcpMcpServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
      const searchedServers = (turn: SendTurnInput): ReadonlySet<string> =>
        new Set(searchesTools() ? [] : Object.entries(turn.integrations?.custom ?? {}).filter(([, server]) => "url" in server).map(([name]) => name));
      const acpMcpServers = (turn: SendTurnInput, searched: ReadonlySet<string>) => {
        const servers: AcpMcpServer[] = [];
        const acpEnv = (env: Record<string, string>) =>
          Object.entries(env).map(([name, value]) => ({ name, value: String(value) }));
        const agents = turn.integrations?.agents;
        if (agents) {
          servers.push({ name: "agents", command: agents.command, args: agents.args, env: acpEnv(agents.env) });
        }
        const composio = turn.integrations?.composio;
        if (composio) {
          servers.push({
            name: "composio",
            command: composio.command,
            args: composio.args,
            env: acpEnv(composio.env),
          });
        }
        const browser = turn.integrations?.browser;
        if (browser) {
          servers.push({ name: "browser", command: browser.command, args: browser.args, env: acpEnv(browser.env) });
        }
        const data = turn.integrations?.data;
        if (data) {
          servers.push({ name: "data", command: data.command, args: data.args, env: acpEnv(data.env) });
        }
        // The bot's computer, mounted exactly like the Claude driver does:
        // host and sandbox Cua connections expose Cua Driver's own MCP server.
        // (A cloud boat is not mounted here at all: a cloud turn runs ON the boat.)
        if (turn.integrations?.localComputer) {
          const local = turn.integrations.localComputer;
          servers.push({
            name: "computer",
            command: local.command,
            args: local.args,
            env: acpEnv(local.env ?? {}),
          });
        }
        // user-configured servers, after the built-ins: a residual name
        // collision keeps the built-in (reserved names are filtered at the
        // config boundary; this is defense in depth).
        for (const [name, server] of Object.entries(turn.integrations?.custom ?? {})) {
          if (servers.some((existing) => existing.name === name)) continue;
          const stdio = "url" in server
            ? mcpStdioServer(server, { nodeEnv: { ELECTRON_RUN_AS_NODE: "1" },
              ...(searched.has(name) ? { directory: { name, ...(turn.toolScope === undefined ? {} : { toolScope: turn.toolScope }) } } : {}) })
            : server;
          if (!stdio) continue;
          servers.push({ name, command: stdio.command, args: stdio.args ?? [], env: acpEnv(stdio.env ?? {}) });
        }
        if (turn.toolScope === undefined) return servers;
        return servers.filter((server) => canUseMcpServer(turn.toolScope, server.name)).map((server) => {
          const original = { command: server.command, args: server.args, env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
          // The gate then checks call_tool by the tool it runs.
          const custom = searched.has(server.name) ? turn.integrations?.custom?.[server.name] : undefined;
          const gated = gateServer({ name: server.name, server: custom ?? original, threadId: turn.threadId, budget: 0,
            toolScope: turn.toolScope, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, ...(custom ? { directory: true } : {}) });
          if (!gated) throw new Error("Tool selection requires an MCP gate.");
          return { name: server.name, command: gated.command, args: gated.args, env: acpEnv(gated.env) };
        });
      };

      /** While a prompt runs, notice when the agent goes quiet and tell the
       *  person what it is doing: retrying, compressing, waiting on its
       *  model, busy, or showing no sign of life (see quiet-status.ts). A
       *  notice is sent only when that answer changes. New lines in the
       *  agent's own log also restart the prompt's idle deadline, so a
       *  turn that is visibly retrying is never stopped as stuck. */
      const startQuietWatch = (threadId: string, session: AcpSession, current: AcpTurn) => {
        const noticeAfterMs = envOr("OMB_ACP_QUIET_NOTICE_MS", 60_000);
        const tickMs = envOr("OMB_ACP_QUIET_TICK_MS", 15_000);
        const logPath = support.statusLog && session.sessionId
          ? support.statusLog.path(session.env, session.sessionId)
          : null;
        const tail = logPath ? new LogTail(logPath) : null;
        tail?.read(); // skip what this log held before the prompt
        let logged: { signal: LogSignal; at: number } | null = null;
        let context: { tokens: number; threshold: number } | null = null;
        let previous: ProcessSample | null = null;
        let previousAt = 0;
        let shownKey: string | null = null;
        let noSignsSince: number | null = null;
        let notices = 0;
        let probing = false;
        let state: QuietState | null = null;
        const tick = async () => {
          if (probing || current.state.settled || session.current !== current) return;
          const now = Date.now();
          for (const line of tail?.read() ?? []) {
            session.acp.touch();
            const signal = support.statusLog!.parse(line);
            if (signal?.kind === "context") context = { tokens: signal.tokens, threshold: signal.threshold };
            else if (signal) logged = { signal, at: now };
          }
          const quietMs = now - session.acp.lastInboundAt;
          // A running tool or an open question is already on screen.
          if (quietMs < noticeAfterMs || current.asks.size || current.runningTools.size) {
            if (quietMs < noticeAfterMs) logged = null;
            previous = null;
            shownKey = null;
            noSignsSince = null;
            state = null;
            return;
          }
          // A retry stays the answer until well past its wait (Qwen's SDK
          // retries on its own for about a minute before the next logged
          // attempt); after that the probe takes over.
          if (logged?.signal.kind === "retry"
              && now - logged.at > (logged.signal.delayMs ?? 60_000) + 120_000) logged = null;
          probing = true;
          const sample = session.child.pid ? await sampleProcessTree(session.child.pid) : { cpuMs: null, connections: null };
          probing = false;
          if (current.state.settled || session.current !== current) return;
          let next = classifyQuiet({
            logged: logged?.signal ?? null, context, sample, previous, sinceMs: previous ? now - previousAt : 0,
          });
          const first = previous === null;
          previous = sample;
          previousAt = now;
          // CPU use needs two samples; the first only sets the baseline
          // (unless the log already said what is going on).
          if (first && next.kind === "unknown") return;
          // An SDK sleeping between its own retries holds no socket and
          // burns no CPU (seen with Qwen against a 429ing endpoint), so
          // "no sign of life" is called only once that has lasted minutes.
          if (next.kind === "no-signs") {
            noSignsSince ??= now;
            if (now - noSignsSince < ACP_STUCK_AFTER_MS) next = { kind: "between-requests" };
          } else {
            noSignsSince = null;
          }
          state = next;
          const key = quietKey(next);
          if (key === shownKey || notices >= 12) return;
          shownKey = key;
          notices += 1;
          emit({
            ...base(threadId, current.turnId),
            type: "runtime.notice",
            message: describeQuiet(support.displayName, next, quietMs, promptIdleTimeoutMs()),
          });
        };
        const timer = setInterval(() => { void tick(); }, tickMs);
        timer.unref?.();
        current.stopQuietWatch = () => clearInterval(timer);
        return { lastState: () => state };
      };

      /** The one completion path for a turn: the prompt result, a crashed
       *  child, an unanswered cancel, or an rpc error the turn body throws.
       *  The child is NOT killed here — a clean settle leaves it pooled for
       *  the next turn on this contract. */
      const settle = (threadId: string, session: AcpSession, ok: boolean, stopReason: string | null) => {
        const current = session.current;
        if (!current || current.state.settled) return;
        current.state.settled = true;
        current.acknowledge();
        current.stopQuietWatch?.();
        if (current.interruptTimer) clearTimeout(current.interruptTimer);
        for (const finish of current.asks.values()) finish("cancel", "system");
        session.acp.failAll(new Error("turn settled"));
        // detach before the final events: a listener that starts the next
        // turn synchronously must find this session free
        session.current = null;
        active.delete(session.poolKey);
        current.flushAssistantText();
        // `end_turn` with nothing to show for it — no reply, no image, no
        // tool result — is a lost turn, not a success. An engine can report
        // exactly that (a provider may cut a reasoning-only stream and
        // still answer end_turn), and ok:true would end the thread quietly
        // while the person's message went unanswered. Keep the completion,
        // but report it as a failure so terminal chips, incidents and
        // follow-ups see what happened.
        let finalOk = ok;
        let finalStopReason = stopReason;
        if (finalOk && finalStopReason === null && !current.state.producedItem) {
          finalOk = false;
          finalStopReason = "empty_turn";
          emit({
            ...base(threadId, current.turnId),
            type: "runtime.error",
            message: `${DRIVER_KIND} ended the turn with no reply, image, or tool result`,
          });
        }
        emit({ ...base(threadId, current.turnId), type: "turn.completed", ok: finalOk, stopReason: finalStopReason, cost: null });
        if (session.retireAfterTurn && !session.closing && sessions.get(session.poolKey) === session) {
          closeSession(session.poolKey, "engine changed");
        } else if (session.child.exitCode === null && !session.closing && !session.dead) {
          armIdle(session.poolKey);
        } else if (session.dead && sessions.get(session.poolKey) === session) {
          // a dead session is never pooled; the next turn respawns
          sessions.delete(session.poolKey);
        }
      };

      /** Spawn the agent process and everything that lives for its whole
       *  lifetime: the wire connection, native logging, stderr tailing, and
       *  the server-request/update dispatch. Per-turn state arrives through
       *  session.current, so a request that lands between turns is answered
       *  (never brokered) instead of left hanging. */
      const openSession = (
        threadId: string,
        key: string,
        launch: { command: string; args?: string[] },
        argv: string[],
        env: Record<string, string | undefined>,
        cwd: string,
        contractKey: string,
      ): AcpSession => {
        const commandCwd = permissionLaunchCwd(cwd);
        const child = spawnCli(launch.command, argv, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        }, { threadId });
        let nextId = 1;
        const privateResponses = new Set<number>();
        const rpcPending = new Map<
          number,
          {
            method: string;
            resolve: (v: any) => void;
            reject: (e: Error) => void;
            timer: AwakeLimit | null;
            idleTimer: AwakeLimit | null;
            armIdle: () => void;
          }
        >();

        const send = (obj: unknown) => {
          // A permission/file response resumes an agent that was waiting on us.
          const message = obj as { id?: unknown; result?: unknown; error?: unknown };
          if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
            for (const pending of rpcPending.values()) pending.armIdle();
          }
          try {
            child.stdin.write(JSON.stringify(obj) + "\n");
          } catch {}
          appendNative(threadId, { dir: "out", source: SOURCE, msg: nativeLogMessage(obj) });
        };
        const request = (
          method: string,
          params: unknown,
          timeoutMs?: number,
          receive?: (result: any) => void,
          idleMs?: number,
          idleMessage?: string | (() => string),
        ) =>
          new Promise<any>((resolve, reject) => {
            const id = nextId++;
            if (method === "_x.ai/mcp/list") privateResponses.add(id);
            let timer: AwakeLimit | null = null;
            if (timeoutMs) {
              timer = awakeLimit(timeoutMs, () => {
                rpcPending.delete(id);
                reject(new AcpTimeoutError(`${method} timed out`));
              });
            }
            // Idle watchdog: unlike a wall-clock timeout, the deadline restarts
            // on every inbound line (see the stdout handler), so a long-lived
            // streaming agent is never cut off — only one that has gone fully
            // silent trips it.
            let idleTimer: AwakeLimit | null = null;
            const armIdle = () => {
              if (!(idleMs && idleMs > 0)) return;
              idleTimer?.cancel();
              idleTimer = awakeLimit(idleMs, () => {
                // Waiting for a person, or for a tool the agent is running,
                // is not an unresponsive agent.
                if (session.current?.asks.size || session.current?.runningTools.size) { armIdle(); return; }
                rpcPending.delete(id);
                const error = new Error((typeof idleMessage === "function" ? idleMessage() : idleMessage) ?? `${method} stopped responding`);
                Object.assign(error, { acpPromptStall: true });
                reject(error);
              });
            };
            armIdle();
            rpcPending.set(id, {
              method,
              // Consume configuration in wire order: an update following this
              // response may arrive before the awaiting continuation resumes.
              resolve: (result) => { receive?.(result); resolve(result); },
              reject,
              timer,
              get idleTimer() { return idleTimer; },
              armIdle,
            });
            send({ jsonrpc: "2.0", id, method, params });
          });
        let lastInboundAt = Date.now();
        const acp: AcpConnection = {
          send,
          request,
          get lastInboundAt() { return lastInboundAt; },
          touch: () => { for (const p of rpcPending.values()) p.armIdle(); },
          failAll: (error: Error) => {
            for (const p of rpcPending.values()) {
              p.timer?.cancel();
              p.idleTimer?.cancel();
              p.reject(error);
            }
            rpcPending.clear();
          },
          close: () => {
            acp.failAll(new Error("session closed"));
            child.stdout.removeAllListeners("data");
          },
        };

        const resolveClientPath = async (requestPath: unknown): Promise<string> => {
          if (typeof requestPath !== "string" || !isAbsolute(requestPath)) {
            throw new Error("ACP file paths must be absolute.");
          }
          const workspace = await realpath(cwd).catch(() => resolve(cwd));
          const requested = resolve(requestPath);
          const lexical = relative(resolve(cwd), requested);
          if (lexical === ".." || lexical.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(lexical)) {
            throw new Error("ACP file path is outside the session workspace.");
          }
          const suffix = [basename(requested)];
          let ancestor = dirname(requested);
          while (!(await lstat(ancestor).catch(() => null))) {
            const parent = dirname(ancestor);
            if (parent === ancestor) throw new Error("ACP file path has no accessible parent.");
            suffix.unshift(basename(ancestor));
            ancestor = parent;
          }
          const candidate = resolve(await realpath(ancestor), ...suffix);
          const rel = relative(workspace, candidate);
          if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
            throw new Error("ACP file path is outside the session workspace.");
          }
          const existing = await lstat(candidate).catch(() => null);
          if (existing?.isSymbolicLink()) throw new Error("ACP file path cannot be a symbolic link.");
          return candidate;
        };

        const handleClientFileRequest = async (msg: any): Promise<void> => {
          const fail = (error: unknown) => send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: error instanceof Error ? error.message : String(error) },
          });
          try {
            if (!support.clientFileSystem) throw new Error("Client file access is disabled.");
            const params = msg.params ?? {};
            const path = await resolveClientPath(params.path);
            if (msg.method === "fs/read_text_file") {
              const info = await stat(path);
              if (!info.isFile() || info.size > CLIENT_FILE_MAX_BYTES) {
                throw new Error(`ACP can only read text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
              }
              const content = await readFile(path, "utf8");
              if (params.line == null && params.limit == null) {
                send({ jsonrpc: "2.0", id: msg.id, result: { content } });
                return;
              }
              const line = typeof params.line === "number" && Number.isInteger(params.line) && params.line > 0 ? params.line : 1;
              const limit = typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit >= 0 ? params.limit : undefined;
              const lines = content.split("\n");
              const start = line - 1;
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: lines.slice(start, limit === undefined ? undefined : start + limit).join("\n") },
              });
              return;
            }
            if (typeof params.content !== "string" || Buffer.byteLength(params.content) > CLIENT_FILE_MAX_BYTES) {
              throw new Error(`ACP can only write text files under ${CLIENT_FILE_MAX_BYTES} bytes.`);
            }
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, params.content, "utf8");
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          } catch (error) {
            fail(error);
          }
        };

        // server→client permission request → canonical request.opened,
        // answered fail-closed for the running turn
        const handleServerRequest = (msg: any, current: AcpTurn) => {
          current.state.startupActivity = true;
          if (msg.method === "fs/read_text_file" || msg.method === "fs/write_text_file") {
            void handleClientFileRequest(msg);
            return;
          }
          if (msg.method !== "session/request_permission") {
            // never leave an unknown server request hanging — the agent blocks
            return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
          }
          const params = msg.params ?? {};
          current.flushAssistantText();
          const options: Array<{ optionId?: string; kind?: string; name?: string }> = Array.isArray(params.options) ? params.options : [];
          // An answer selects an option of exactly its own length. A yes or
          // no for this time never falls back to one the agent would keep:
          // with no such option the request is refused.
          const onceId = (kind: "allow_once" | "reject_once") =>
            options.find((o) => o.kind === kind && typeof o.optionId === "string")?.optionId ?? null;
          const allowOnceId = onceId("allow_once");
          const rejectOnceId = onceId("reject_once");
          const cancelled = { outcome: { outcome: "cancelled" } };
          const refusedNote = (message: string) =>
            emit({ ...base(threadId, current.turnId), type: "runtime.error", message });
          // ACP only means a "cancelled" outcome as part of cancelling the
          // prompt turn, so an agent may wait for session/cancel after it
          // (Antigravity does, and the turn sat on Thinking). Follow the
          // contract: end the turn instead of leaving it hanging.
          const endTurn = () => { if (session.current === current) active.get(key)?.interrupt(); };

          const toolCall = params.toolCall ?? {};
          const isQuestion = String(toolCall.toolCallId ?? "").startsWith("interaction_");
          if (current.turnConfig.fullAuto && current.turn.approvalMode === undefined && !isQuestion) {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: allowOnceId ? { outcome: { outcome: "selected", optionId: allowOnceId } } : cancelled,
            });
            if (!allowOnceId) {
              refusedNote(NO_ONE_TIME_YES_NOTE);
              endTurn();
            }
            return;
          }
          // A plugin whose tools Hattera searches for this agent: a look at its
          // list runs nothing and needs no card, as the tools/list it replaces
          // needed none, and call_tool is shown as the tool it runs.
          const search = isQuestion ? null : searchedCall(toolCall, current.searched);
          if (search?.kind === "reads" && allowOnceId) {
            return send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: allowOnceId } } });
          }
          const runs = search?.kind === "runs" ? search : undefined;
          const kind = String(toolCall.kind ?? "");
          // an earlier "Always allow this session" on this exact operation
          const operationKey = isQuestion || current.controlsHost ? null : sessionOperationKey(toolCall);
          const tool = runs?.tool ?? (kind === "execute" ? "shell" : kind === "edit" ? "edit" : kind || "tool");
          const rawSummary = runs?.tool
            ? `${runs.tool} ${JSON.stringify(runs.input)}`
            : String(toolCall.rawInput?.command ?? toolCall.title ?? tool);
          const summary = rawSummary.slice(0, isQuestion ? MAX_QUESTION_TEXT : 200);
          // The agent's own lasting yes for call_tool would be one for every tool
          // of the plugin, so none is offered; one for this exact call can be.
          const isLasting = (o: (typeof options)[number]) =>
            !runs && typeof o.optionId === "string" && o.kind !== "allow_once" && String(o.kind ?? "").startsWith("allow");
          // An option the agent keeps, picked for this very operation. An agent
          // that asks about it again gets the same answer, not a second card.
          const pickKey = (o: (typeof options)[number]) => stableJson([operationKey, o.optionId, o.kind, o.name]);
          const isShellCommand = !isQuestion && !runs && kind === "execute" && !/^mcp(?:__|[.:])/i.test(String(toolCall.title ?? ""));
          const command = isShellCommand ? acpPermissionCommand(toolCall.rawInput, commandCwd) : undefined;
          const asked: AskedAction = {
            tool, summary, names: runs ? runs.names : acpToolNames(toolCall), ...(acpOwnShell(toolCall) ? { server: null } : {}),
            input: toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {},
            paths: acpLocations(toolCall),
            folder: commandCwd,
            keys: operationKey ? [...(allowOnceId ? [operationKey] : []), ...options.filter(isLasting).map(pickKey)] : [],
          };
          /** The option an earlier lasting yes selects here, if one covers this. */
          const useKept = (waiting?: string): string | null => {
            const answer = operationKey ? kept.covering(current.turn, asked) : null;
            if (!answer) return null;
            kept.used(answer, asked, waiting);
            return answer.match === operationKey ? allowOnceId : options.find((o) => isLasting(o) && pickKey(o) === answer.match)?.optionId ?? null;
          };
          const covered = useKept();
          if (covered) return send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: covered } } });
          // A lasting yes is possible for a tool call, never for a question
          // or the person's own computer. The agent's own lasting options are
          // each offered by name, since only the agent knows what they cover;
          // this exact operation is the driver's to keep, beside them.
          const mayLast = !isQuestion && !current.controlsHost;
          const mayRemember = mayLast && Boolean(allowOnceId && operationKey);
          const lastingAllows = kept.offers(current.turn, asked, [
            ...(mayRemember ? [THIS_ACTION] : []),
            ...(mayLast ? options : []).filter(isLasting).map((o) => {
              const label = lastingLabel(o.name);
              return { id: o.optionId!, scope: { kind: "agent" as const, ...(label ? { label } : {}) }, lasts: "agent" as const };
            }),
          ]);
          const remember = lastingAllows.find((choice) => choice.id === THIS_ACTION.id && choice.scope.kind === "action");
          // One structured question beside the flat choices: the richer card
          // renders from it while older clients keep answering through
          // `choices`. Built once here so the emit and the answer path can
          // never disagree. parseAskQuestions enforces the shared caps.
          const questionChoices = isQuestion
            ? options.flatMap((option) => typeof option.name === "string" && option.name.trim() ? [option.name.trim()] : [])
            : [];
          const askQuestions = isQuestion && questionChoices.length
            // an ACP question answers with one of its option ids, never text,
            // so the card must not offer a free-text "Other" it cannot send
            ? parseAskQuestions({ questions: [{ question: summary, options: questionChoices, custom: false }] }) ?? undefined
            : undefined;
          const requestId = newId();
          const finish = (
            behavior: string,
            source: "user" | "timeout" | "system" = "user",
            message?: string,
            always?: boolean,
            pickedId?: string,
          ): RequestOutcome => {
            const thisAction = pickedId === THIS_ACTION.id && remember !== undefined;
            const lastingId = thisAction ? undefined : pickedId;
            if (!current.asks.delete(requestId)) return "unavailable";
            current.rechecks.delete(requestId);
            clearTimeout(timer);
            // A structured card replies in the Q:/A: block format; recover the
            // picked label from it so exact-match keeps working. Flat clients
            // send the bare label, which the single-question fallback inside
            // questionAnswersByQuestion already returns unchanged.
            const picked = askQuestions
              ? questionAnswersByQuestion(message ?? "", askQuestions)[askQuestions[0]!.question] ?? message
              : message;
            const named = isQuestion && behavior === "answer"
              ? options.filter((option) => option.optionId === picked || parseChoices([option.name], 1)?.[0] === picked)
              : [];
            const optionId = behavior === "cancel"
              ? null
              : isQuestion
                ? named.length === 1 && typeof named[0].optionId === "string" ? named[0].optionId : null
                : behavior !== "allow"
                  ? rejectOnceId
                  : lastingId !== undefined
                    ? lastingAllows.find((choice) => choice.id === lastingId && choice.lasts === "agent")?.id ?? null
                    : allowOnceId;
            if (!isQuestion && behavior === "allow" && lastingId === undefined && (always || thisAction) && optionId) {
              if (remember && operationKey) {
                kept.keep(current.turn, asked, remember, requestId, operationKey);
              } else {
                emit({ ...base(threadId, current.turnId), type: "runtime.notice", message: ALLOWED_ONCE_ONLY_NOTE });
              }
            }
            if (!isQuestion && behavior === "allow" && lastingId !== undefined && optionId && source === "user") {
              const option = options.find((o) => isLasting(o) && o.optionId === optionId)!;
              const choice = lastingAllows.find((offered) => offered.id === lastingId)!;
              // with nothing to recognize the operation by it is only listed
              kept.keep(current.turn, asked, choice, requestId, operationKey ? pickKey(option) : `listed:${requestId}`);
            }
            if (behavior !== "cancel" && !optionId) {
              if (!isQuestion) {
                refusedNote(behavior !== "allow" ? NO_ONE_TIME_NO_NOTE : lastingId !== undefined ? NO_SUCH_LASTING_YES_NOTE : NO_ONE_TIME_YES_NOTE);
              }
              // a typed answer (or one an older client sent as text) that is
              // none of the offered options: say so plainly, without the
              // engine's internal name
              else if (behavior === "answer") {
                emit({ ...base(threadId, current.turnId), type: "runtime.error", message: QUESTION_NO_MATCH_NOTE });
              }
            }
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: optionId ? { outcome: { outcome: "selected", optionId } } : cancelled,
            });
            if (!optionId && behavior !== "cancel") endTurn();
            emit({
              ...base(threadId, current.turnId),
              type: "request.resolved",
              requestId,
              behavior: optionId && isQuestion ? "answer" : optionId && behavior === "allow" ? "allow" : "deny",
              source: optionId ? source : "system",
              approvalScope: current.controlsHost ? "local-computer" : undefined,
            });
            // the same operation already waiting on another card is answered too
            if (operationKey && optionId && behavior === "allow" && source === "user") {
              for (const recheck of Array.from(current.rechecks.values())) recheck();
            }
            return !optionId ? "rejected" : isQuestion ? "answered" : behavior === "allow" ? "allowed-once" : "rejected";
          };
          if (!isQuestion) current.rechecks.set(requestId, () => {
            const nowCovered = useKept(requestId);
            if (nowCovered) finish("allow", "system", undefined, false, nowCovered === allowOnceId ? undefined : nowCovered);
          });
          const timer = setTimeout(() => {
            emit({ ...base(threadId, current.turnId), type: "runtime.error", message: DENY_TIMEOUT_NOTE });
            finish("deny", "timeout");
          }, 15 * 60_000);
          timer.unref?.();
          current.asks.set(requestId, finish);
          emit({
            ...base(threadId, current.turnId),
            type: "request.opened",
            requestId,
            requestType: isQuestion ? "question" : "permission",
            tool,
            summary,
            command,
            requiresExplicitApproval: isShellCommand && (
              toolCall.rawInput?.dangerouslyDisableSandbox === true || toolCall.rawInput?.sandbox_permissions === "require_escalated"
            ) || undefined,
            choices: askQuestions?.[0]?.options.map(option => option.label) ?? (isQuestion ? questionChoices : undefined),
            ...(askQuestions ? { questions: askQuestions } : {}),
            approvalScope: current.controlsHost ? "local-computer" : undefined,
            allowOnce: !isQuestion && !allowOnceId ? false : undefined,
            lastingHeldBy: !isQuestion && !allowOnceId ? "agent" : undefined,
            allowSession: lastingAllows.length ? true : undefined,
            lastingAllows: lastingAllows.length ? lastingAllows : undefined,
          });
        };

        const handleNotification = (msg: any) => {
          // Vendor side-channels (e.g. grok's `_x.ai/*`) are teed to the
          // native log but never normalized: the prompt result is the settle.
          if (msg.method !== "session/update") return;
          const p = msg.params ?? {};
          if (p._meta?.isReplay === true) return;
          const current = session.current;
          if (support.modelVariants && p.update?.sessionUpdate === "config_option_update") {
            if (current && !current.state.settled && session.sessionId && p.sessionId === session.sessionId) current.receiveModelVariants(p.update);
            return;
          }
          if (current && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(p.update?.sessionUpdate)) {
            current.state.startupActivity = true;
          }
          if (!current || !current.state.promptSent) return;
          const u = p.update ?? {};
          switch (u.sessionUpdate) {
            case "agent_message_chunk": {
              const content = u.content;
              const delta = content?.text;
              if (content?.type === "image" && typeof content.data === "string" && content.data) {
                current.flushAssistantText();
                current.state.producedItem = true;
                emit({
                  ...base(threadId, current.turnId),
                  type: "item.completed",
                  itemType: "assistant_image",
                  data: content.data,
                  alt: "Generated image",
                });
              } else if (typeof delta === "string" && delta) {
                current.state.text += delta;
                const trimmed = current.state.text.trimStart();
                if (!trimmed.startsWith("<SYSTEM_MESSAGE") &&
                    !trimmed.startsWith("The following is a <SYSTEM_MESSAGE") &&
                    !trimmed.startsWith("<SYSTEM_NOTIFICATION")) {
                  emit({ ...base(threadId, current.turnId), type: "content.delta", streamKind: "assistant_text", delta });
                }
              }
              break;
            }
            case "agent_thought_chunk": {
              const delta = u.content?.text;
              if (typeof delta === "string" && delta) {
                emit({ ...base(threadId, current.turnId), type: "content.delta", streamKind: "reasoning_text", delta });
              }
              break;
            }
            case "tool_call": {
              current.flushAssistantText();
              trackRunningTool(current, u, "pending");
              const itemId = (typeof u.toolCallId === "string" && u.toolCallId) ? u.toolCallId : nextUnkeyedToolId(current);
              const called = searchedCall(u, current.searched);
              const tool = acpToolFacts(u);
              current.commandCalls.started(itemId, tool);
              emit({
                ...base(threadId, current.turnId),
                type: "item.started",
                itemType: "tool",
                itemId,
                title: String(called?.kind === "runs" && called.tool ? called.tool : u.rawInput?.command ?? u.title ?? "tool").slice(0, 80),
                summary: commandSummary(u.rawInput),
                input: toolDetailPreview(u.rawInput),
                tool,
              });
              break;
            }
            case "tool_call_update": {
              trackRunningTool(current, u);
              if (u.status === "completed" || u.status === "failed") {
                current.state.producedItem = true;
                const itemId = (typeof u.toolCallId === "string" && u.toolCallId) ? u.toolCallId : current.unkeyedToolIds.shift();
                emit({
                  ...base(threadId, current.turnId),
                  type: "item.completed",
                  itemType: "tool",
                  itemId,
                  ok: u.status !== "failed",
                  output: toolDetailPreview(u.rawOutput ?? u.content),
                  result: acpToolResult(current.commandCalls, itemId, u),
                });
                for (const img of extractMcpImages(u.content ?? u.rawOutput)) {
                  emit({ ...base(threadId, current.turnId), type: "item.completed", itemType: "assistant_image", data: img.data });
                }
              }
              break;
            }
            case "usage_update": {
              // opencode 1.18 sends `used` flat; ignore non-positive reports
              const used = u.used ?? u.usage?.used;
              if (typeof used !== "number" || !(used > 0)) break;
              if (current.state.usagePeak !== null && used < current.state.usagePeak * ACP_COMPACTION_COLLAPSE_RATIO) {
                current.state.usageCompacted = true;
              }
              if (current.state.usagePeak === null || used > current.state.usagePeak) current.state.usagePeak = used;
              current.state.usageLast = used;
              break;
            }
          }
        };

        const session: AcpSession = {
          threadId,
          poolKey: key,
          child,
          acp,
          launch,
          env,
          cwd,
          contractKey,
          sessionKey: null,
          sessionId: null,
          sessionConfigResult: null,
          initResult: null,
          authenticated: false,
          idleTimer: null,
          closing: false,
          dead: false,
          stderr: "",
          current: null,
        };
        let buf = "";
        // decode as UTF-8 across chunk boundaries — a raw `buf += chunk` splits
        // multibyte characters that straddle two reads and corrupts the text
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            let msg: any;
            try {
              msg = JSON.parse(line);
            } catch {
              continue;
            }
            appendNative(threadId, { dir: "in", source: SOURCE, msg: nativeLogMessage(acpNativeIncomingLogMessage(msg, privateResponses)) });
            // Inbound traffic proves the child is alive and making progress,
            // so every idle deadline restarts; only total silence trips it.
            lastInboundAt = Date.now();
            for (const p of rpcPending.values()) p.armIdle();
            if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
              const pend = rpcPending.get(msg.id);
              if (pend) {
                rpcPending.delete(msg.id);
                pend.timer?.cancel();
                pend.idleTimer?.cancel();
                if (msg.error) {
                  pend.reject(acpRpcError(msg.error, pend.method));
                } else {
                  pend.resolve(msg.result);
                }
              }
            } else if (msg.id !== undefined && msg.method) {
              const current = session.current;
              if (!current) {
                // between turns nothing is brokered: cancel a permission
                // request and refuse anything else — the agent must never
                // block on an unanswered request
                send(msg.method === "session/request_permission"
                  ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
                  : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
              } else {
                handleServerRequest(msg, current);
              }
            } else if (msg.method) {
              handleNotification(msg);
            }
          }
        });

        child.stderr.on("data", (c) => {
          if (!support.redactStderr) session.stderr += c;
          if (session.stderr.length > 8192) session.stderr = session.stderr.slice(-8192);
        });
        child.on("error", (e) => {
          session.dead = true;
          const current = session.current;
          if (!current) return;
          emit({ ...base(threadId, current.turnId), type: "runtime.error", ...describeSpawnFailure(e, launch.command, cwd) });
          settle(threadId, session, false, "spawn_error");
        });
        child.on("close", (code) => {
          session.dead = true;
          const current = session.current;
          if (current) {
            emit({
              ...base(threadId, current.turnId),
              type: "runtime.error",
              message: `${DRIVER_KIND} exited ${code} before the prompt result${session.stderr ? `: ${session.stderr.trim().slice(-300)}` : ""}`,
            });
            settle(threadId, session, false, "exit_before_result");
          } else if (sessions.get(key) === session) {
            // drop the record between turns; a later turn respawns. The
            // identity check keeps an old child's exit from unlinking a
            // session that already replaced this one.
            sessions.delete(key);
          }
        });
        return session;
      };

      /** `again`: the same turn once more, on a fresh process, after its first
       * one failed before it was given the message. */
      const sendTurn = async (turn: SendTurnInput, again?: { turnId: string; attempt: number; stop: AbortSignal }): Promise<{ turnId: string }> => {
        if (startupModelRefresh) await startupModelRefresh;
        const parsedScope = parseToolScope(turn.toolScope);
        if (!parsedScope.ok) throw new Error(parsedScope.error);
        turn = { ...turn, toolScope: parsedScope.scope };
        if (narrowsNativeTools(turn.toolScope) && !support.toolScopeSessionParams) {
          throw new Error(`${support.displayName}: native tool selection is not supported by this engine. Keep native:* in the selection or choose a supported engine.`);
        }
        const { threadId } = turn;
        // Process, stop handle, remembered allows and retiring children all
        // belong to the session, so two keys on one thread never meet.
        const key = sessionKeyOf(turn);
        if (active.has(key) && active.get(key)!.turnId !== again?.turnId) throw new Error("a turn is already running in this session");
        // Provider-instance `fullAuto` predates per-bot approval levels. Every
        // harness turn now carries the bot's mode, so Ask/Auto must explicitly
        // put the native agent back into its interactive mode. Otherwise a
        // legacy Grok bypassPermissions / Cursor --force / Droid auto-high /
        // Antigravity yolo setting would silently outrank the selector. Calls
        // that omit approvalMode retain the old adapter-level behavior for
        // embedders and tests outside the harness.
        const turnConfig = turn.approvalMode === undefined
          ? config
          : { ...config, fullAuto: turn.approvalMode === "full" && supportsApprovalMode(DRIVER_KIND, "full") };
        const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
        if (controlsHost && turnConfig.fullAuto && turn.approvalMode !== "full") {
          throw new Error("local computer control requires interactive provider approvals");
        }
        const turnId = again?.turnId ?? newId();
        const announce = () => { if (!again) emit({ ...base(threadId, turnId), type: "turn.started" }); };
        /** Ends a turn that has no process. */
        const end = (ok: boolean, stopReason: string) => {
          if (again) active.delete(key);
          emit({ ...base(threadId, turnId), type: "turn.completed", ok, stopReason, cost: null });
          return { turnId };
        };
        const cwd = support.fixedCwd?.(turnConfig) ?? turn.cwd ?? turnConfig.workspace ?? homedir();
        const env = childEnv(turnConfig);
        if (
          support.requireAuthenticationBeforeSpawn
          && !skipSubscriptionAuthForLocalInject(turn.model)
          && !(await readSignIn(env, turnConfig))
        ) {
          announce();
          emit({ ...base(threadId, turnId), type: "runtime.error", message: support.loginNote, setup: true });
          return end(false, "auth_required");
        }
        const resolvedModel = support.resolveTurnModel?.(turn.model, env);
        const searched = searchedServers(turn);
        const mcpServers = acpMcpServers(turn, searched);
        support.applyTurnEnv?.(env, {
          model: resolvedModel, requestedModel: turn.model, fullAuto: turnConfig.fullAuto === true, botId: turn.botId, cwd, toolScope: turn.toolScope,
          sessionKey: key, mcpServers, hatteraHelpers: !turn.guestConfined && hasHatteraHelpers(turn.integrations?.agents),
        });
        // Rebound once, before the prompt, when a fallbackModel support swaps
        // a model this session does not offer for one it does.
        let cliTurn =
          resolvedModel !== undefined && resolvedModel !== turn.model
            ? { ...turn, model: resolvedModel }
            : turn;
        let launch: { command: string; args?: string[]; env?: Record<string, string | undefined> };
        try {
          launch = support.resolveCommand
            ? await support.resolveCommand(env, turnConfig, instanceId)
            : { command: turnConfig.cli };
        } catch (error) {
          announce();
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: error instanceof Error ? error.message : String(error),
            setup: true,
          });
          return end(false, "setup_required");
        }

        // The spawn contract: everything that changes what process a turn
        // gets. The model rides argv where a support passes -m, and a
        // selectModel support re-applies it over the wire on the live
        // session, so the model is not a separate axis; fullAuto covers the
        // transformEnv-policy supports (opencode). mcpServers are session
        // establishment inputs — they ride session/new and session/load over
        // the wire — and change when a turn's integrations or their grants do
        // (a thread keeps its integration credentials across turns). Most
        // agents apply changes on live load; those that cache the old MCP
        // clients must resume on a fresh process (see sessionKey).
        // The env the spawned child actually receives is part of the
        // contract too, and arrives hashed as envFingerprint for the same
        // reason.
        const spawnArgs = support.spawnArgs(turnConfig, cliTurn);
        const spawnEnv = launch.env ?? env;
        // Env is part of the spawn contract: a turn that changes auth env
        // (FACTORY_API_KEY placeholder, a fresh login file) must not keep
        // riding a child spawned under the old env. Hash it so secrets
        // never sit in the key itself.
        const envFingerprint = createHash("sha256").update(JSON.stringify(spawnEnv)).digest("hex").slice(0, 16);
        const inheritedScopeFingerprint = narrowsNativeTools(turn.toolScope) && support.toolScopeCacheKey
          ? createHash("sha256").update(support.toolScopeCacheKey({ config: turnConfig, env, cwd })).digest("hex") : null;
        // A support that applies the approval mode to the session on every
        // turn gets the same process whatever the mode: an approval change
        // is one RPC, not a cold start.
        const contractKey = JSON.stringify([
          // the binary's identity too: an update that replaces it at the same
          // path must not leave a pooled process running the old one
          launch.command, binaryIdentity(launch.command), launch.args ?? [], spawnArgs, cwd,
          support.sessionScopedApproval ? null : turnConfig.fullAuto === true, envFingerprint,
          support.spawnFingerprint?.(spawnEnv, turnConfig) ?? null,
          turn.toolScope ?? null,
          inheritedScopeFingerprint,
        ]);
        // The new-session default model rides the spawn env but stays out of
        // the fingerprint above: only session/new reads it, and a pooled
        // process switches later models over the wire as before.
        const launchModel = support.sessionModelEnv && cliTurn.model && /^[\w.:/-]{1,200}$/u.test(cliTurn.model)
          && accountModels?.has(cliTurn.model) ? cliTurn.model : undefined;
        const launchEnv = support.sessionModelEnv && launchModel
          ? { ...spawnEnv, [support.sessionModelEnv]: launchModel }
          : spawnEnv;
        // whether this turn's process was started by this turn: its model
        // list is then current, not a pooled process's older one
        let launchedThisTurn = false;
        const launchSession = () => {
          const opened = openSession(threadId, key, launch, [...(launch.args ?? []), ...spawnArgs], launchEnv, cwd, contractKey);
          opened.launchModel = launchModel;
          launchedThisTurn = true;
          return opened;
        };
        const sessionKey = JSON.stringify([mcpServers, turn.toolScope ?? null, inheritedScopeFingerprint]);

        // From here to the turn's own Stop below nothing waits.
        if (again?.stop.aborted) return end(true, "cancelled");
        if (turn.sessionReset) {
          closeSession(key, "reset");
        }
        const pooled = sessions.get(key);
        let session: AcpSession;
        if (pooled && !pooled.dead && !pooled.closing && pooled.contractKey === contractKey
            && (!support.restartOnMcpChange || pooled.sessionKey === sessionKey)) {
          // adoption cancels the idle countdown — a running turn is not quiet
          if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
          pooled.idleTimer = null;
          session = pooled;
        } else {
          if (pooled) {
            // a dead child already exited — just drop the record; a live one
            // gets the full close (contract changed)
            if (pooled.dead) sessions.delete(key);
            else closeSession(key, "contract");
          }
          session = launchSession();
          sessions.set(key, session);
        }
        // `session` rebinds mid-turn: when the establishment retry below
        // respawns the child, every wire call must reach the live record, so
        // nothing captures the connection off it.
        const request = (
          method: string,
          params: unknown,
          timeoutMs?: number,
          receive?: (result: any) => void,
          idleMs?: number,
          idleMessage?: string | (() => string),
        ): Promise<any> =>
          session.acp.request(method, params, timeoutMs, receive, idleMs, idleMessage);

        const state: AcpTurn["state"] = { settled: false, promptSent: false, text: "", producedItem: false, startupActivity: false, stopped: false, usagePeak: null, usageLast: null, usageCompacted: false };
        let acknowledge = () => {};
        let rejectStartup = (_error: TurnNotStartedError) => {};
        const startupAck = turn.startupRecovery ? new Promise<{ turnId: string }>((resolve, reject) => {
          acknowledge = () => resolve({ turnId });
          rejectStartup = reject;
        }) : null;
        const asks = new Map<string, AcpAskFinish>();
        // What this turn reports and applies. A model fallback (below)
        // replaces both: a saved variant belongs to the model it replaced.
        let reportedModel = turn.model;
        let variant = turn.variant;
        // set below when this process lists fewer models than the catalog
        let staleProcess = false;
        // Set while a sessionScopedApproval support applies this turn's mode.
        // Still set if that throws: the pooled session may be left on an
        // earlier turn's looser mode, so its process must not be reused.
        let approvalUnconfirmed = false;
        const modelOf = (result: any): string | null => {
          const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(
            (entry: any) => entry?.id === (support.selectModel?.configId ?? "model"),
          );
          return typeof option?.currentValue === "string" ? option.currentValue : null;
        };
        const receiveModelVariants = (result: any) => {
          session.sessionConfigResult = result;
          if (!support.modelVariants) return;
          const nativeModel = modelOf(result) ?? cliTurn.model;
          if (!nativeModel) return;
          const option = acpVariantOption(result);
          emit({
            ...base(threadId, turnId),
            type: "session.model-variants",
            model: nativeModel === cliTurn.model ? (reportedModel ?? nativeModel) : nativeModel,
            variants: {
              options: option?.options ?? [],
              ...(option?.currentValue !== undefined ? { currentValue: option.currentValue } : {}),
            },
          });
        };
        const requestedVariantOption = () => {
          if (!support.modelVariants) throw new Error(`${support.displayName} does not support model variants`);
          const option = acpVariantOption(session.sessionConfigResult);
          if (!option || !option.options.some((entry) => entry.id === variant)) {
            throw new Error(`${support.displayName} does not advertise variant ${variant} for this model`);
          }
          return option;
        };

        /** Emit buffered assistant text as its own item, then clear it. */
        const flushAssistantText = () => {
          const raw = state.text;
          state.text = "";
          const text = stripLeakedSystemHarnessMessages(raw);
          if (!text.trim()) return;
          state.producedItem = true;
          emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
        };
        const current: AcpTurn = {
          turnId,
          turn: cliTurn,
          turnConfig,
          controlsHost,
          searched,
          state,
          acknowledge,
          asks,
          rechecks: new Map(),
          runningTools: new Set(),
          commandCalls: createCommandCalls(),
          unkeyedToolIds: [],
          interruptTimer: null,
          stopQuietWatch: null,
          flushAssistantText,
          receiveModelVariants,
        };

        const interrupt = () => {
          state.stopped = true;
          if (session.sessionId) {
            session.acp.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: session.sessionId } });
            if (current.interruptTimer) clearTimeout(current.interruptTimer);
            current.interruptTimer = setTimeout(() => {
              // an agent that ignores session/cancel must not stay pooled
              closeSession(key, "cancel-timeout");
              settle(threadId, session, true, "cancelled");
            }, 5_000);
            current.interruptTimer.unref?.();
          } else {
            // no native session to cancel — the close handler settles
            closeSession(key, "stop");
          }
        };
        active.set(key, { stop: () => { state.stopped = true; closeSession(key, "stop"); }, interrupt, turnId, asks });
        announce();
        session.current = current;

        (async () => {
          let pendingSplitReceipt: { key: string; receipt: PromptSplitReceipt; previous: PromptSplitReceipt | null } | null = null;
          try {
            // The handshake is paid once per process, not once per turn. It
            // is a function so the establishment retry below can pay it
            // again on a replacement child.
            // Returns whether this runtime accepts image prompts, for the
            // prompt phase below.
            const handshake = async (): Promise<boolean> => {
              // Also covers timeout/reset/re-establishment, not just rotated
              // MCP credentials. Stop remains wired while cleanup is pending.
              for (const child of retiring.get(key) ?? []) {
                const stopped = await retireChild(key, child);
                if (state.settled || session.closing) throw new Error("session closed");
                if (!stopped) {
                  closeSession(key, "replace-failed");
                  throw new Error(`${support.displayName} could not close its previous tool session. Try again.`);
                }
              }
              if (state.settled || session.closing) throw new Error("session closed");
              if (!session.initResult) {
                session.initResult = await request(
                  "initialize",
                  {
                    protocolVersion: 1,
                    clientInfo: { name: "openmausbot", version: "0.0.0" },
                    clientCapabilities: {
                      fs: {
                        readTextFile: support.clientFileSystem === true,
                        writeTextFile: support.clientFileSystem === true,
                      },
                      terminal: false,
                    },
                  },
                  INIT_TIMEOUT,
                );
              }
              // authenticate is once per process; a turn that skips
              // subscription auth neither checks nor marks the flag
              if (!skipSubscriptionAuthForLocalInject(turn.model) && !session.authenticated) {
                const methods: Array<{ id?: string }> = Array.isArray(session.initResult?.authMethods)
                  ? session.initResult.authMethods
                  : [];
                if (needsSignInReading()) await readSignIn(env, turnConfig);
                if (state.settled || session.closing) throw new Error("session closed");
                const methodId = silentAuthMethod(methods, spawnEnv);
                if (methodId) {
                  try {
                    await request("authenticate", { methodId }, authenticateTimeoutMs());
                    session.authenticated = true;
                  } catch (error) {
                    if (error instanceof AcpTimeoutError && support.startsSignIn?.(methodId)) {
                      throw new SignInWaitError(`${support.displayName} is waiting for a new sign-in. ` +
                        "Sign in to it in Settings → Model providers, then send the message again.");
                    }
                    if (support.authFailure !== "continue") throw new Error(support.loginNote);
                    // else: proceed on an ambient login
                  }
                } else if (support.authFailure === "fail") {
                  throw new Error(support.loginNote);
                }
              }
              const images = turn.images ?? [];
              const accepts = session.initResult?.agentCapabilities?.promptCapabilities?.image === true ||
                support.acceptsUnadvertisedImages?.(session.initResult) === true;
              if (images.length && support.images === true && !accepts) {
                throw new Error(
                  `${support.displayName} is configured for image attachments, but this installed runtime does not advertise ACP image input. Update the ${support.displayName} CLI or send the message without an image.`,
                );
              }
              return accepts;
            };
            let runtimeAcceptsImages = await handshake();
            let init = session.initResult;

            const cursor = !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
            let promptTurn = turn;
            let rebuiltFromReplay = false;
            for (;;) {
              const liveSessionId = session.sessionId;
              if (liveSessionId !== null && session.sessionKey === sessionKey && (cursor === null || cursor === liveSessionId)) {
                // the pooled session still answers the cursor (or the cursor's
                // absence) and was established with these exact session inputs:
                // prompt it directly — no session/load replay, no session/new,
                // no fresh session bookkeeping
                break;
              }
              const selectionParams = narrowsNativeTools(turn.toolScope)
                ? support.toolScopeSessionParams!(turn, init, mcpServers.length > 0, { config: turnConfig, env, cwd }) : {};
              let loaded = false;
              if (cursor) {
                try {
                  await request(
                    support.resumeMethod === "resume" ? "session/resume" : "session/load",
                    { sessionId: cursor, cwd, mcpServers, ...selectionParams },
                    LOAD_SESSION_TIMEOUT,
                    (result) => {
                      if (result) {
                        loaded = true;
                        session.sessionId = cursor;
                        session.sessionKey = sessionKey;
                        receiveModelVariants(result);
                      }
                    },
                  );
                } catch (error) {
                  const classification = support.classifyError?.(error);
                  // OpenCode encodes ACPSessionNotFoundError as invalidParams
                  // with just the rejected sessionId. Other invalidParams
                  // responses (model/config errors) must not erase history.
                  const data = (error as any)?.data;
                  const missingSession = data && typeof data === "object" && !Array.isArray(data)
                    && data.sessionId === cursor && Object.keys(data).length === 1;
                  if (classification === "invalid_credentials" || classification === "inactive_subscription"
                      || ((error as any)?.code === -32602 && !missingSession)) throw error;
                  /* session gone, load unsupported, or too slow — the
                   * fallbacks below choose between one fresh process and a
                   * genuinely new session */
                }
              }
              if (loaded) break;
              if (cursor && liveSessionId === cursor) {
                // The agent refused (or never answered) re-establishing its
                // own live session on this process. Continuity outranks the
                // saved handshake: close the pooled child and resume the
                // recorded session on a fresh one — the pre-pool path every
                // agent already supports. A load that fails there too means
                // the session is genuinely gone; the loop falls through to
                // session/new on the replacement child.
                session.current = null;
                closeSession(key, "reestablish");
                session = launchSession();
                sessions.set(key, session);
                session.current = current;
                runtimeAcceptsImages = await handshake();
                init = session.initResult;
                continue;
              }
              if (cursor) {
                const recovery = recoveryPromptFor({
                  recoveryText: turn.recoveryText,
                  currentText: turn.text,
                  failure: "before-accept",
                });
                promptTurn = { ...turn, text: recovery.text };
                rebuiltFromReplay = recovery.replayed;
              }
              await request("session/new", { cwd, mcpServers, ...selectionParams }, NEW_SESSION_TIMEOUT, (result) => {
                session.sessionId = typeof result?.sessionId === "string" ? result.sessionId : null;
                session.sessionKey = sessionKey;
                receiveModelVariants(result);
              });
              break;
            }
            // every establishment path leaves a native session id behind
            const sessionId = session.sessionId;
            if (sessionId === null) throw new Error("session/new returned no sessionId");
            // selectedModel and where it came from (rnd/spikes/SP-3): the
            // session's own config (engine), a session/set_model the engine
            // accepted (switch_ack), or a copy of the request (requested).
            let selectedModel: string | null = null;
            let selectedSource: SessionModelSource = "requested";
            let sessionStarted = false;
            const emitSessionStarted = () => {
              if (sessionStarted) return;
              sessionStarted = true;
              // initialize's currentModelId is the process default: the
              // engine's word only when nothing session-level was selected.
              const initModel = init?._meta?.modelState?.currentModelId;
              const processModel = typeof initModel === "string" && initModel ? initModel : null;
              const model = selectedModel ?? processModel ?? cliTurn.model ?? null;
              const modelSource: SessionModelSource = selectedModel ? selectedSource : processModel ? "engine" : "requested";
              emit({
                ...base(threadId, turnId),
                type: "session.started",
                sessionId,
                model,
                modelSource,
                ...(rebuiltFromReplay ? { rebuilt: true } : {}),
              });
            };

            try {
              if (support.selectModel) {
                const { configId } = support.selectModel;
                selectedModel = modelOf(session.sessionConfigResult);
                selectedSource = "engine";
                const wanted = cliTurn.model;
                const offered = offeredModels(session.sessionConfigResult, configId);
                // A process started without a default model lists exactly
                // what this account offers.
                if (support.sessionModelEnv && !session.launchModel && offered.length) accountModels = new Set(offered);
                // The instance catalog lists the model but a pooled process
                // does not: the process is older than the catalog (a provider
                // added since it started). That is no reason to run another
                // model. The switch below fails with the runtime's own words,
                // and the process is closed so the retry starts on a fresh
                // one. A process this turn started is current, so there the
                // catalog is the stale one and the fallback applies.
                staleProcess = Boolean(support.fallbackModel && wanted && !launchedThisTurn && offered.length
                  && !offered.includes(wanted) && models.options.some((option) => option.id === wanted));
                // A local inject writes its provider for this turn, so a
                // process started earlier may not list it yet: never replace it.
                if (support.fallbackModel && offered.length && !skipSubscriptionAuthForLocalInject(turn.model)
                    && !staleProcess && (!wanted || !offered.includes(wanted))) {
                  const fallback = support.fallbackModel(session.sessionConfigResult, models.default, spawnEnv, cwd);
                  if (fallback && fallback !== wanted && offered.includes(fallback)) {
                    const notice = wanted ? `${wanted}\n${fallback}` : null;
                    if (notice && session.fallbackNotice !== notice) {
                      session.fallbackNotice = notice;
                      emit({
                        ...base(threadId, turnId),
                        type: "runtime.notice",
                        message: `${support.displayName} no longer offers ${wanted}, so this conversation uses ${fallback}. ` +
                          "Choose another model for this bot to stop seeing this.",
                      });
                    }
                    cliTurn = { ...cliTurn, model: fallback };
                    current.turn = cliTurn;
                    reportedModel = fallback;
                    variant = undefined;
                  }
                }
                if (cliTurn.model && cliTurn.model !== selectedModel) {
                  await request(
                    "session/set_config_option",
                    { sessionId, configId, value: cliTurn.model },
                    INIT_TIMEOUT,
                    receiveModelVariants,
                  );
                  selectedModel = modelOf(session.sessionConfigResult);
                  // an agent that answers OK but keeps its old model is worse than
                  // one that errors: it burns a paid turn on the wrong thing
                  if (selectedModel !== cliTurn.model) {
                    throw new Error(
                      `${DRIVER_KIND} did not switch to ${cliTurn.model} (still ${selectedModel ?? "unknown"})`,
                    );
                  }
                }
              }

              if (support.configureSession) {
                approvalUnconfirmed = support.sessionScopedApproval === true;
                // the model id of the last session/set_model the engine accepted
                let acknowledgedModel = null as string | null;
                await support.configureSession({
                  request: async (method, params, timeoutMs) => {
                    const result = await request(method, params, timeoutMs ?? SESSION_CONFIG_TIMEOUT);
                    if (method === "session/set_model" && params && typeof params === "object" &&
                        "modelId" in params && typeof params.modelId === "string") {
                      acknowledgedModel = params.modelId;
                      session.sessionConfigResult = {
                        ...session.sessionConfigResult,
                        models: { ...session.sessionConfigResult?.models, currentModelId: params.modelId },
                      };
                    }
                    return result;
                  },
                  sessionId,
                  env: spawnEnv,
                  config: turnConfig,
                  turn: cliTurn,
                  sessionModels: Array.isArray(session.sessionConfigResult?.models?.availableModels)
                    ? session.sessionConfigResult.models.availableModels
                    : [],
                  currentModelId: session.sessionConfigResult?.models?.currentModelId,
                  notice: (message) => {
                    if (session.fallbackNotice === message) return;
                    session.fallbackNotice = message;
                    emit({ ...base(threadId, turnId), type: "runtime.notice", message });
                  },
                });
                approvalUnconfirmed = false;
                // initialize's currentModelId is the CLI default,
                // not the model this turn asked for. After a successful pin,
                // report the slug we set so the UI does not claim otherwise.
                // Without one, the requested slug is shown but marked a copy.
                if (!selectedModel && acknowledgedModel) {
                  selectedModel = acknowledgedModel;
                  selectedSource = "switch_ack";
                } else if (!selectedModel && cliTurn.model) {
                  selectedModel = cliTurn.model;
                  selectedSource = "requested";
                }
              }
              if (variant !== undefined) {
                const option = requestedVariantOption();
                await request(
                  "session/set_config_option",
                  { sessionId, configId: option.configId, value: variant },
                  SESSION_CONFIG_TIMEOUT,
                  receiveModelVariants,
                );
                if (requestedVariantOption().currentValue !== variant) {
                  throw new Error(`${support.displayName} did not apply variant ${variant}`);
                }
              }
            } catch (error) {
              // session.started is the only place the resume cursor is recorded,
              // so a rejected setting must not orphan a session we just created.
              emitSessionStarted();
              throw error;
            }
            emitSessionStarted();
            // The stable/volatile split: the full prompt rides only the turn
            // that establishes - or re-instructs, after a soul edit - this
            // native session. Later turns go through bare unless the volatile
            // half changed, so a memory edit neither appends a second copy of
            // the prompt to the agent's session history nor re-prices the
            // prefix its provider cached. Receipts are durable because the
            // native session outlives this process; an un-split turn (a direct
            // adapter call) keeps the legacy full-prompt shape.
            const halves = promptHalves(turn);
            let promptInput = promptTurn;
            if (halves.stable !== null) {
              const receiptKey = JSON.stringify([threadId, sessionId]);
              const previousReceipt = readPromptSplitReceipt(DRIVER_KIND, receiptKey);
              // Carry the high-water mark, not just the final report: several
              // ordinary dips across turns can add up to a compaction.
              state.usagePeak = previousReceipt?.peakUsed ?? previousReceipt?.lastUsed ?? null;
              const composed = splitSessionPrompt(
                halves.stable,
                halves.volatile,
                previousReceipt,
                promptTurn.system,
                promptTurn.text,
                Boolean(turn.mentionTurn),
                ACP_PROMPT_RE_ANCHOR_TURNS,
                turn.systemVolatileParts,
              );
              promptInput = { ...promptTurn, system: "", text: composed.text };
              pendingSplitReceipt = { key: receiptKey, receipt: composed.receipt, previous: previousReceipt };
            }
            const text = support.buildPromptText
              ? support.buildPromptText(promptInput)
              : promptInput.system
                ? `${promptInput.system}\n\n${promptInput.text}`
                : promptInput.text;
            const imageBlocks = support.images === true && runtimeAcceptsImages
              ? await readAcpImageBlocks(turn.images ?? [])
              : [];
            if (support.modelVariants && cliTurn.model && modelOf(session.sessionConfigResult) !== cliTurn.model) {
              throw new Error(`${support.displayName} changed model before the prompt`);
            }
            if (variant !== undefined && requestedVariantOption().currentValue !== variant) {
              throw new Error(`${support.displayName} changed variant before the prompt`);
            }
            if (state.settled || state.stopped || session.closing) throw new Error("turn stopped");
            state.promptSent = true;
            acknowledge();
            const promptIdleMs = promptIdleTimeoutMs();
            const quiet = startQuietWatch(threadId, session, current);
            const result = await request(
              "session/prompt",
              { sessionId, prompt: [{ type: "text", text }, ...imageBlocks] },
              undefined,
              undefined,
              promptIdleMs,
              () => {
                const last = quiet.lastState();
                return `${DRIVER_KIND} sent nothing for ${formatQuietLimit(promptIdleMs)} with no tool running, so the turn was stopped as stuck` +
                  `${last ? ` (last seen: ${lastSeenPhrase(last)})` : ""}. ` +
                  "Send the message again to retry. On a self-hosted server, OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS sets this limit (0 turns it off).";
              },
              );
            if (pendingSplitReceipt) {
              // session/prompt resolving is the acceptance boundary: a
              // rejected prompt leaves the receipt unwritten, so the next
              // turn redelivers what this one never received. After a
              // compaction, drop it so the next turn re-sends the full prompt.
              if (state.usageCompacted) {
                deletePromptSplitReceipt(DRIVER_KIND, pendingSplitReceipt.key);
              } else {
                const previousLastUsed = typeof pendingSplitReceipt.previous?.lastUsed === "number"
                  ? pendingSplitReceipt.previous.lastUsed
                  : undefined;
                const lastUsed = state.usageLast ?? previousLastUsed;
                writePromptSplitReceipt(
                  DRIVER_KIND,
                  pendingSplitReceipt.key,
                  {
                    ...pendingSplitReceipt.receipt,
                    ...(lastUsed === undefined ? {} : { lastUsed }),
                    ...(state.usagePeak === null ? {} : { peakUsed: state.usagePeak }),
                  },
                );
              }
            }
            // opencode 1.18.18 reports usage at the result root; grok and
            // gemini put it under _meta. Read both rather than lose the count.
            const usage = result?.usage ?? result?._meta ?? {};
            const normalizedUsage = tokenUsage(usage.inputTokens, usage.outputTokens);
            if (normalizedUsage) {
              // opencode 1.18.25 keeps only the uncached share in inputTokens
              // and reports cache reads beside it (omitted when 0); some
              // agents count them inside inputTokens. `input` is the whole
              // prompt with `cachedInput` naming its cached part — the same
              // convention as the Claude driver and the store — and
              // totalTokens tells the two wire shapes apart. Cache writes
              // stay out of `input`, exactly as in the Claude driver, and an
              // absent cache count emits the bare shape with no cachedInput
              // key: absent is not zero.
              const { input, output } = normalizedUsage;
              const cachedRead = tokenCount(usage.cachedReadTokens) !== undefined && usage.cachedReadTokens > 0
                ? usage.cachedReadTokens
                : null;
              const exclusive = cachedRead !== null
                && (typeof usage.totalTokens !== "number"
                  || usage.totalTokens >= input + output + cachedRead);
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                ...(normalizedUsage.tokensReported === false ? { tokensReported: false } : {}),
                input: cachedRead !== null && exclusive ? input + cachedRead : input,
                output,
                ...(cachedRead !== null
                  ? { cachedInput: exclusive ? cachedRead : Math.min(cachedRead, input) }
                  : {}),
              });
            }
            const reason = result?.stopReason;
            if (reason === "end_turn") settle(threadId, session, true, null);
            else if (reason === "cancelled") settle(threadId, session, true, "cancelled");
            else {
              const errorMessage = typeof result?.error === "string" && result.error
                ? result.error
                : typeof result?.message === "string" && result.message
                  ? result.message
                  : `Model turn failed: ${reason ?? "unknown error"}`;
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: errorMessage,
              });
              settle(threadId, session, false, reason ?? "failed");
            }
          } catch (e) {
            // A rejected prompt can still have compacted native history. Its
            // old receipt must not suppress the next turn's standing rules.
            if (pendingSplitReceipt && state.promptSent && state.usageCompacted) {
              deletePromptSplitReceipt(DRIVER_KIND, pendingSplitReceipt.key);
            }
            if (!state.settled) {
              const message = e instanceof Error ? e.message : String(e);
              const code = support.classifyError?.(e);
              // Authentication setup is a user action, not a retry. The
              // classifier is preferred; loginNote remains a compatibility
              // fallback for existing ACP supports.
              const needsAuth = code === "invalid_credentials" || code === "inactive_subscription"
                || code === "insufficient_funds" || message === support.loginNote || e instanceof SignInWaitError;
              // A key, credit, quota or subscription problem is the account's,
              // not the process's: the child that reported it is healthy, so it
              // stays pooled and the retry after a fix starts warm.
              const accountError = isAccountError(code);
              const failure = classifyError({ text: message });
              const transientStartup = failure.transient || (failure.reason === "unknown" && code === "upstream_outage");
              const denied = /\b(?:(?:permission|access) denied|(?:approval|permission) (?:required|denied|rejected)|requires? (?:approval|permission)|policy (?:restriction|violation)|(?:blocked|denied|restricted) by (?:the )?policy)\b/i.test(message);
              // An unconfirmed approval switch sent no prompt and its process
              // is discarded either way, so a fresh one can take the turn.
              const retryableStartup = approvalUnconfirmed || (transientStartup && (!code || code === "upstream_outage")
                && ![-32700, -32600, -32601, -32602].includes((e as any)?.code));
              const nothingBegun = !needsAuth && !accountError && !denied
                && !state.promptSent && !state.startupActivity && !state.producedItem && !state.text
                && !state.stopped && !session.closing && !asks.size && !current.runningTools.size;
              const attempt = again?.attempt ?? 0;
              // The agent could not reach its own service and was not given the
              // message yet, so a fresh process may take it. With a backup set
              // the harness decides instead (startupRecovery). An agent that
              // said nothing for a whole time limit is not asked again.
              if (!turn.startupRecovery && nothingBegun && retryableStartup && failure.transient
                  && !(e instanceof AcpTimeoutError) && attempt < RETRY_MAX_ATTEMPTS - 1) {
                state.settled = true;
                session.current = null;
                const stop = new AbortController();
                const cancel = () => stop.abort();
                active.set(key, { stop: cancel, interrupt: cancel, turnId, asks });
                closeSession(key, "startup-retry");
                const retry = { turnId, attempt: attempt + 1, stop: stop.signal };
                const over = (ok: boolean, stopReason: string, problem?: string) => {
                  active.delete(key);
                  if (problem) emit({ ...base(threadId, turnId), type: "runtime.error", message: problem });
                  emit({ ...base(threadId, turnId), type: "turn.completed", ok, stopReason, cost: null });
                };
                if (!await killCliTree(session.child).catch(() => false)) return over(stop.signal.aborted, stop.signal.aborted ? "cancelled" : "rpc_error", stop.signal.aborted ? undefined : message);
                if (stop.signal.aborted) return over(true, "cancelled");
                const delayMs = computeBackoff(attempt);
                emit({ ...base(threadId, turnId), type: "turn.retrying", attempt: retry.attempt, delayMs, reason: failure.reason });
                await interruptibleDelay(delayMs * envOr("FAKE_ACP_RETRY_SCALE", 1), stop.signal).promise;
                if (stop.signal.aborted) return over(true, "cancelled");
                await sendTurn(turn, retry).catch((problem: unknown) => over(false, "rpc_error", problem instanceof Error ? problem.message : String(problem)));
                return;
              }
              if (turn.startupRecovery && retryableStartup && nothingBegun) {
                // Quiesce before killing: the child's close event must not
                // publish a terminal completion before the harness can recover.
                state.settled = true;
                session.current = null;
                if (current.interruptTimer) clearTimeout(current.interruptTimer);
                closeSession(key, "startup-recovery");
                const stopped = await killCliTree(session.child).catch(() => false);
                if (current.interruptTimer) clearTimeout(current.interruptTimer);
                active.delete(key);
                if (stopped && !state.stopped) {
                  rejectStartup(new TurnNotStartedError(turnId, message));
                  return;
                }
                acknowledge();
                if (!state.stopped) emit({ ...base(threadId, turnId), type: "runtime.error", message });
                emit({ ...base(threadId, turnId), type: "turn.completed", ok: state.stopped,
                  stopReason: state.stopped ? "cancelled" : "rpc_error", cost: null });
                return;
              }
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: accountError ? support.describeAccountError?.(code, cliTurn.model) ?? message : message,
                ...(needsAuth ? { setup: true } : {}),
              });
              // Internal RPC failures can leave a live child poisoned just
              // like a silent prompt. Evict before completion listeners can
              // start the next turn. Never replay this accepted prompt: it
              // may already have executed tools. The next explicit turn can
              // resume the recorded session on a fresh process.
              if (e instanceof SignInWaitError && session.child.exitCode === null && !session.closing) {
                // It may still be waiting in the browser.
                closeSession(key, "sign-in-wait");
              } else if (!needsAuth && !accountError && ((e as any)?.acpPromptStall === true || (e as any)?.acpSessionFailure === true
                  || code === "upstream_outage") && session.child.exitCode === null && !session.closing) {
                closeSession(key, (e as any)?.acpPromptStall === true ? "prompt-stall" : "rpc-failure");
              } else if (approvalUnconfirmed && session.child.exitCode === null && !session.closing) {
                // Fail closed: the session may still hold a looser mode from
                // an earlier turn. Nothing was prompted; the next turn starts
                // a fresh process, whose session begins in the runtime's own
                // default mode, and applies its mode there.
                closeSession(key, "approval-unconfirmed");
              } else if (staleProcess && !state.promptSent && session.child.exitCode === null && !session.closing) {
                closeSession(key, "stale-models");
              }
              settle(threadId, session, false, needsAuth ? "auth_required" : "rpc_error");
            }
          }
        })();

        return startupAck ?? { turnId };
      };

      const snapshot = async (): Promise<ProviderSnapshot> => {
        const env = childEnv();
        if (support.snapshot) {
          const value = await support.snapshot(env, config, instanceId);
          installed = parseVersionTriple(value.version ?? "");
          if (value.authenticated !== undefined) signIn = value.authenticated || (value.unconfirmed ? null : false);
          return value;
        }
        const versionProbeTimeoutMs = support.versionProbeTimeoutMs ?? 8_000;
        // Name the binary that ran, not only the setting: a bare name can
        // resolve to any of several installs (P1-18).
        const located = locateCli(config.cli);
        const ran = located && located !== config.cli.trim() ? `${config.cli}\` (${located})` : `${config.cli}\``;
        const probe = await new Promise<{ version?: string; reason?: string; timedOut?: boolean }>((resolve) => {
          execCli(config.cli, ["--version"], { timeout: versionProbeTimeoutMs, env }, (err, stdout, stderr) => {
            if (err) {
              const failure = err as NodeJS.ErrnoException;
              const reason = failure.code === "ENOENT"
                ? `\`${config.cli}\` isn't installed, or isn't on this app's PATH. Install it for the user running Hattera or use Set CLI, then check again.`
                : failure.code === "EACCES" || failure.code === "EPERM"
                  ? `\`${ran} isn't executable. Check its file permissions, then check again.`
                  : probeTimedOut(err)
                    ? `\`${ran} version check timed out after ${versionProbeTimeoutMs / 1000} seconds. Check it in a terminal on the server, then try again.`
                    : `\`${ran} version check failed. Run it with --version on the server to diagnose the installation, then check again.`;
              // Do not echo arbitrary CLI output or its environment into Settings.
              resolve({ reason, timedOut: probeTimedOut(err) });
              return;
            }
            const version = versionFromProbe(stdout, stderr);
            resolve(version ? { version } : { reason: `\`${ran} returned no version. Check the configured executable with --version, then try again.` });
          });
        });
        installed = parseVersionTriple(probe.version ?? "");
        if (!probe.version) return { state: "unavailable", reason: probe.reason, ...(probe.timedOut ? { unconfirmed: "no-answer" as const } : {}) };
        const reading = await readSignIn(env, config);
        const billing = support.billing?.(env);
        return { state: "available", version: probe.version, authenticated: reading === true, ...(billing ? { billing } : {}), ...(reading === null ? { unconfirmed: "no-answer" as const } : {}) };
      };

      /** Memory upkeep's one-shot call on this engine's own provider: a
       * fresh process and session, never a chat's, with no MCP servers, in
       * an empty folder, in the interactive approval mode, refusing any
       * tool, file or permission request. Off the turn path: upkeep calls
       * it after a chat goes quiet and at the nightly tidy-up. */
      const oneShot = async (prompt: string, options: TextGenerationOptions, review: boolean): Promise<string> => {
        if (startupModelRefresh) await startupModelRefresh;
        const turnConfig: AcpConfig = { ...config, fullAuto: false };
        const env = childEnv(turnConfig);
        if (support.requireAuthenticationBeforeSpawn && !(await readSignIn(env, turnConfig))) {
          throw new Error(support.loginNote);
        }
        if (needsSignInReading()) await readSignIn(env, turnConfig);
        const run = async (cwd: string): Promise<string> => {
          // A memory one-shot runs the model the caller names (K-04), set on
          // the session as a turn's is; none named, the engine's own default.
          const model = review ? reviewModel(models) : options.model ?? "";
          const turn = { threadId: `${review ? "review" : "memory-text"}-${newId()}`, text: prompt, approvalMode: "ask", cwd, ...(model ? { model } : {}) } as SendTurnInput;
          support.applyTurnEnv?.(env, { fullAuto: false, cwd, sessionKey: turn.threadId, mcpServers: [] });
          const launch = support.resolveCommand ? await support.resolveCommand(env, turnConfig, instanceId) : { command: turnConfig.cli };
          const spawnEnv = launch.env ?? env;
          return await runAcpOneShot({
            displayName: support.displayName,
            spawn: spawnCli,
            kill: killCliTree,
            command: launch.command,
            argv: [...(launch.args ?? []), ...support.spawnArgs(turnConfig, turn)],
            env: spawnEnv,
            cwd,
            prompt,
            defaultModel: model || models.default,
            pickAuthMethod: (methods) => silentAuthMethod(methods, spawnEnv),
            authRequired: support.authFailure === "fail-request" ? "if-requested" : support.authFailure === "fail",
            loginNote: support.loginNote,
            ...(support.configureSession ? {
              configure: ({ request, sessionId, session }) => support.configureSession!({
                request,
                sessionId,
                env: spawnEnv,
                config: turnConfig,
                turn,
                sessionModels: Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [],
                currentModelId: session?.models?.currentModelId,
                notice: () => undefined,
              }),
            } : {}),
            options,
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
            ...(review ? { purpose: "review", timeoutMs: REVIEW_TIMEOUT_MS, maxChars: REVIEW_MAX_CHARS } : {}),
          });
        };
        if (review) return reviewAnswer(await inReviewFolder(support.displayName, run), support.displayName);
        const cwd = mkdtempSync(join(tmpdir(), "omb-acp-memory-"));
        try {
          return await run(cwd);
        } finally {
          // On Windows the engine process can still hold the folder for a
          // moment after it exits; a cleanup failure must never replace the
          // one-shot's own result or error. The OS temp folder is reclaimed later.
          try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left for the OS */ }
        }
      };
      const generateMemoryText = (prompt: string, options: TextGenerationOptions = {}) => oneShot(prompt, options, false);
      /** A lead's permission review (../review-call.ts) on the same one-shot:
       * a fresh process and session in an empty temp folder removed after,
       * no MCP servers, the prompt over stdin, every permission request
       * answered cancelled (denied) and the call ended, any tool call ending
       * it too, on the catalog's review model. */
      const reviewPermission = (prompt: string, signal?: AbortSignal) => oneShot(prompt, signal ? { signal } : {}, true);

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        displayName: input.displayName,
        ...(support.backgroundText === false ? {} : { generateMemoryText, reviewPermission }),
        enabled: input.enabled,
        get models() {
          return models;
        },
        refreshModels: support.resolveModels ? refreshModels : undefined,
        ...(support.resolveModels ? { catalogState: (): CatalogState => ({ ...catalogProbe, models: models.options.length }) } : {}),
        ...(startupModelRefresh ? { startupModelRefresh } : {}),
        ...(deviceSignIn ? {
          startAuthentication: () => deviceSignIn.start(),
          getAuthentication: (flowId: string) => deviceSignIn.get(flowId),
          cancelAuthentication: () => deviceSignIn.cancel(),
        } : {}),
        snapshot,
        usesOwnSignIn,
        adapter: {
          provider: DRIVER_KIND,
          capabilities: {
            sessionModelSwitch: "unsupported",
            ...(support.login ? { login: support.login } : {}),
            // An ACP agent runs its own file and shell tools.
            // Its allow_always is the agent's to keep, where Hattera cannot see it.
            keepsOwnPermissions: true,
            builtInTools: true,
            agentsMcp: true,
        customMcp: true,
            get searchesTools() { return searchesTools(); },
            computerMcp: true,
            composioMcp: true,
            browserMcp: true,
            dataMcp: true,
            images: support.images !== false,
            nativeImageInput: support.images === true,
            effortLevels: support.effortLevels,
            modelVariants: support.modelVariants === true,
            // Hattera supplies a per-bot approvalMode on every harness
            // turn, which safely overrides a legacy instance fullAuto value.
            // Direct adapter calls that omit it still fail closed in sendTurn.
            localComputerMcp: true,
            // generateMemoryText runs the model the caller names (K-04).
            ...(support.backgroundText === false ? {} : { oneShot: "any-model" as const }),
          },
          sendTurn: (turn) => sendTurn(turn),
          interruptTurn: async (key) => active.get(key)?.interrupt(),
          // A running turn is stopped (its session closed under it); a pooled
          // idle process gets stdin EOF, killed after the usual grace.
          closeSession: async (key) => {
            active.get(key)?.stop();
            closeSession(key, "closed by the harness");
          },
          respondToRequest: async (key, requestId, decision) => {
            const turn = active.get(key);
            const finish = turn?.asks.get(requestId);
            if (!finish) return "unavailable"; // settled, timed out, or turn gone
            return finish(decision.behavior, "user", decision.message, decision.always === true, decision.lastingId);
          },
          hasSession: (key) => active.has(key),
          stopAll: async () => {
            for (const { stop } of active.values()) stop();
            // idle pooled sessions have no running turn — close them too
            for (const key of Array.from(sessions.keys())) closeSession(key, "stopAll");
            for (const [key, children] of retiring) {
              for (const child of children) void retireChild(key, child);
            }
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        retireSessions: () => {
          for (const [key, session] of sessions) {
            if (session.closing || session.dead) continue;
            if (session.current) session.retireAfterTurn = true;
            else closeSession(key, "engine changed");
          }
        },
        dispose: async () => {
          await deviceSignIn?.dispose();
          for (const { stop } of active.values()) stop();
          for (const key of Array.from(sessions.keys())) closeSession(key, "dispose");
          for (const [key, children] of retiring) {
            for (const child of children) void retireChild(key, child);
          }
          listeners.clear();
        },
      };
    },
  };
}
