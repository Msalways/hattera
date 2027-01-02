// Canonical harness contracts — ported from upstream
// (apps/server/src/provider/ProviderDriver.ts, Services/ProviderAdapter.ts,
// packages/contracts/src/{provider,providerInstance,providerRuntime}.ts),
// de-Effect-ed: Promises instead of Effect, listener callbacks instead of
// Stream. The shapes and names are kept so the two codebases stay mutually
// readable.

import type { AllowanceCapability } from "./awareness/allowance-kit.ts";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { CapabilityFact, CatalogState, FactProvenance, LoginNeed, OneShotSupport } from "../shared/routing.ts";
import type { ToolScope } from "../shared/tool-scope.ts";
import type { EffortLevel } from "../shared/wire.ts";
import type {
  DriverKind, InstanceId, ModelVariantOption, RuntimeEventListener, ThreadId, TurnId,
} from "../shared/runtime-events.ts";
import type { ProviderIcon } from "../shared/provider-icon.ts";

// These contract types live in shared/wire.ts now (part of the wire model);
// re-exported here so existing server-side importers keep working.
export type { CloudBackend, EffortLevel, ModelSelection } from "../shared/wire.ts";
// Runtime-event wire shapes live in shared/runtime-events.ts now (part of
// the wire model); re-exported here so existing importers keep working.
export type {
  DriverKind, InstanceId, ModelVariantOption, ModelVariantState, RuntimeEvent,
  RuntimeEventBase, RuntimeEventListener, SessionModelSource, ThreadId, TurnId,
} from "../shared/runtime-events.ts";


export type ProviderErrorCode =
  | "missing_cli"
  | "invalid_credentials"
  | "inactive_subscription"
  /** The account has no credit left for a pay-as-you-go model. */
  | "insufficient_funds"
  | "quota_or_region_restriction"
  | "upstream_outage"
  | "model_catalog_outage";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;

  constructor(code: ProviderErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderError";
    this.code = code;
  }
}

/** The driver proved this attempt never reached a prompt or client-side action,
 * and its owned process has stopped. The harness may safely recover it. */
export class TurnNotStartedError extends Error {
  readonly turnId: TurnId;

  constructor(turnId: TurnId, message: string) {
    super(message);
    this.name = "TurnNotStartedError";
    this.turnId = turnId;
  }
}


/** Variants are opaque provider IDs, not the cross-engine effort enum. */
export function isModelVariant(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/\p{Cc}/u.test(value);
}

// ── model selection ────────────────────────────────────────────────────
// "Which model" is a data value carried on the request, never a service
// binding (upstream ModelSelectionWire). instanceId is the routing key.

/** An image already admitted to Hattera's private attachment store.
 * Drivers receive this structured value instead of learning a host path from
 * prompt text. The harness validates the path and size before constructing it. */
export interface TurnImageInput {
  path: string;
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  bytes: number;
}

// ── instance configuration envelope ────────────────────────────────────
// `driver` is any slug — NOT validated against known drivers; unknown
// drivers round-trip and surface as unavailable shadow snapshots so a
// config from a newer build downgrades safely.
export interface InstanceConfig {
  driver: DriverKind;
  displayName?: string;
  accentColor?: string;
  /** Presentation override for this instance only. Driver branding stays
   * unchanged and custom images are admitted as bounded local data URLs. */
  icon?: ProviderIcon;
  environment?: Record<string, string>;
  /** App-created independent credentials; never receives workspace defaults. */
  accountProfile?: "isolated";
  enabled?: boolean;
  /** Picker group for this instance, over its driver's default: an
   * `openai-compat` instance on a provider's own key is "api", not "custom". */
  access?: EngineAccess;
  /** A provider the owner added (Settings, Engines, Add provider), and its
   * kind. Such an instance is an engine of its own for the permission check,
   * and is edited and removed through its own routes. */
  customProvider?: import("../shared/custom-provider.ts").CustomProviderKind;
  config?: unknown;
}

export type InstanceConfigMap = Record<InstanceId, InstanceConfig>;

// ── canonical runtime events ───────────────────────────────────────────
/** What became of an answer to an ask. `allowed-once` grants only the
 * asked-about action — broadening ("always allow") stays a separate,
 * explicit step. `unavailable` is the fail-closed default: no answerer,
 * no action. */
export type RequestOutcome = "allowed-once" | "rejected" | "answered" | "unavailable";

/** One section of the part of the instructions that changes mid-conversation. */
export interface VolatilePart { id: string; label: string; text: string }

// ── adapter contract (upstream ProviderAdapterShape, promise-flavored) ──
// The conversation runtime every provider is flattened into. streamEvents
// becomes onEvent(listener) → unsubscribe; sessions start implicitly on
// the first turn (the agentcal per-turn-process model) with resumeCursor
// carrying the provider-native continuation (e.g. a claude session id).
export interface SendTurnInput {
  threadId: ThreadId;
  /** Which engine session this turn runs in: the key a driver files its
   * process, resume state, approvals and stop handle under. Absent = the
   * thread id, so a 1:1 chat keeps one session per thread. A caller that runs
   * two turns in one thread at once (two bots on one engine instance in a
   * group thread) gives each its own key, and then names that key to
   * interruptTurn, respondToRequest, steer, setApprovalMode, closeSession and
   * hasSession. Events still carry threadId. */
  sessionKey?: string;
  /** The bot this turn belongs to. threadIds are meant to be unique per bot
   * task, but a driver's process-level resource maps (permission-broker
   * socket, CLI session) key off threadId alone — botId lets a driver namespace
   * those resources so a threadId that unexpectedly coincides across two
   * bots (e.g. a delegation still holding its own broker open) can never
   * collide with another bot's live session or broker (see #1017). */
  botId?: string;
  text: string;
  /** The automatic recall block the harness put in front of the person's
   * message inside `text`. It informs this turn only, so a driver that
   * replays the turn as sent later can leave it out. */
  recalled?: string;
  /** Per-bot approval policy, reasserted by providers on every turn so a
   * resumed native session cannot retain a stale, more permissive mode. */
  approvalMode?: ApprovalMode;
  /** Fresh owner selection, independent of execution approval and resume state. */
  toolScope?: ToolScope;
  /** A guest drives this turn on an OMB Cloud home: it runs with no shell
   * or command execution and reads nothing outside its own folder. Sent
   * only to a driver whose capabilities.guestTurns is "confined"; the harness
   * refuses the turn for any other (docs/cloud-pro.md). */
  guestConfined?: boolean;
  /** Why this turn is confined, in the owner's words, for a refusal to end
   * with (on a personal Cloud home, what came before it: a routine or a
   * conversation from before this update). */
  confinedWhy?: string;
  /** The conversation holds text from outside (server/outside-text.ts), on
   * any setup. Sent with `guestConfined`, and tighter: no web search either,
   * and none of the apps, servers or memory of the person's own set-up of the
   * engine. (Codex still reads the AGENTS.md of its own home folder.) */
  outsideText?: boolean;
  /** Hattera's memory serves this bot, so the engine's own memory stays off
   * (owner decision: Hattera's memory replaces engine-native memory). A
   * driver applies it through the engine's documented switch where it has
   * one (Claude Code: the `autoMemoryEnabled` setting) and ignores it
   * otherwise. */
  engineMemoryOff?: boolean;
  /** Images attached to this user turn only. They are deliberately kept out
   * of replay transcripts: the provider's native session owns earlier image
   * context, while a fresh replay retains the visible attachment marker. */
  images?: TurnImageInput[];
  model?: string;
  effort?: EffortLevel;
  variant?: string;
  resumeCursor?: unknown;
  /** Start without the previous native context, including any retained idle
   * process. Takes precedence over resumeCursor. The runtime supplies the
   * active conversation in text/transcript when rebuilding a session. */
  sessionReset?: boolean;
  /** Hold the startup ACK until prompt dispatch; a safely retired transient
   * setup failure may reject with TurnNotStartedError instead of completing. */
  startupRecovery?: boolean;
  /** The turn with the conversation so far replayed inline, attached only
   * alongside resumeCursor. A cursor-resuming driver sends it once, on a
   * fresh session, when the provider refuses the cursor before reading the
   * prompt (server/resume-recovery.ts) — so a session the provider lost
   * does not brick the thread, and the new session is not blank. */
  recoveryText?: string;
  /** Prior turns for transcript-replay providers (API-backed drivers). */
  transcript?: Array<{ role: "user" | "assistant"; text: string }>;
  /** Bot persona (name/title/description) as a system prompt. */
  system?: string;
  /** `system` split at the sections that legitimately change mid-conversation
   * (the sections in VOLATILE_SECTIONS, system-prompt.ts): `systemStable` is
   * everything else, `systemVolatile` is those sections' text. A driver that keeps one CLI process per thread keys
   * that process on the stable half, so a memory edit no longer respawns the
   * session and makes the provider re-cache the entire prompt; the changed half
   * is delivered inside the next turn instead. Drivers that rebuild their
   * request every turn keep only the stable half in their system message and
   * carry the volatile half inside the newest user message, so the resent
   * prefix stays byte-identical. */
  systemStable?: string;
  systemVolatile?: string;
  /** The sections `systemVolatile` is made of, in order. With them a driver
   * tells a conversation only what changed since it was last told
   * (drivers/prompt-split.ts changedParts). Without them it gets the half whole. */
  systemVolatileParts?: readonly VolatilePart[];
  /** True when this turn's user message tags teammates: the mentions part of
   * systemVolatile describes this turn even when its text is unchanged from
   * the previous turn, so digest-based delivery must not suppress the note. */
  mentionTurn?: boolean;
  /** The built-in browser is this conversation's place, so the bot will very
   * likely browse: a driver may load its tools up front instead of behind a
   * tool search, which costs the first browser action a model step. */
  preloadBrowserTools?: boolean;
  /** Per-bot integrations the driver may hand to the agent as tools. */
  integrations?: {
    /** A local stdio bridge owns the remote Composio transport. Keeping the
     * bridge harness-controlled lets it turn connection requests into trusted
     * chat cards consistently across provider CLIs. */
    composio?: { command: string; args: string[]; env: Record<string, string> };
    /** Direct stdio connection to a computer MCP server: Cua Driver (host,
     * sandbox, or VPS) or the harness's own cloud computer server (a Boat).
     * Every engine reaches every computer this way, on its own model.
     * `scope` is set only for the user's host desktop; isolated and
     * remote computers intentionally omit it so host-only approval rules
     * cannot change their semantics. */
    localComputer?: {
      command: string;
      args: string[];
      env: Record<string, string>;
      platform?: "darwin" | "linux" | "win32";
      generation?: string;
      scope?: "local-computer";
    };
    /** Engine lifecycle hooks (Claude Code hooks today): the harness's
     * loopback URL and a turn-scoped bearer the engine's hook helper presents
     * on POST /api/internal/hook. A driver that declares `capabilities.hooks`
     * registers the helper with its engine; the harness only ever observes
     * and injects context through this channel, never decides state. */
    hooks?: { url: string; token: string };
    /** Peer-agent comms: an MCP proxy (list_bots / ask_bot) that routes back
     * through the harness so this bot can message other bots. The harness
     * owns turns, permissions, and recursion limits; the proxy only forwards. */
    agents?: { command: string; args: string[]; env: Record<string, string> };
    /** Physical Android phone tools over authorized USB debugging. */
    phone?: { command: string; args: string[]; env: Record<string, string> };
    /** The app's built-in browser: an MCP proxy (server/harness-mcp-proxy browser)
     * that forwards to the Electron-owned WebContentsView the Browser tab
     * shows. One tab per bot, in its own persistent session partition. */
    browser?: { command: string; args: string[]; env: Record<string, string> };
    /** The Data tools (server/data): an MCP proxy (server/harness-mcp-proxy
     * data) that forwards to the harness, where DuckDB runs on this bot's
     * own database and the Computer panel's Data tab shows the sheet. */
    data?: { command: string; args: string[]; env: Record<string, string> };
    /** dweb network daemon: an MCP proxy exposing dweb status, repo, and
     * opencode model access as tools. url is the dweb HTTP base. */
    dweb?: { url: string };
    /** User-configured MCP servers (config.json `mcpServers`), already
     * validated and normalized by customMcpServers(). Mounted WITHOUT any
     * pre-allow: their tools ride each driver's normal permission flow.
     * A server is either a command this machine runs (stdio) or a server
     * reached at a URL; a driver that cannot speak to one kind skips it. */
    custom?: Record<string, McpServerSpec>;
  };
  cwd?: string;
  /** Let the engine also load the MCP servers from the person's own CLI
   * setup (Claude Code's user-scope servers and claude.ai connectors). Off
   * by default: a bot gets the servers its owner gave it, and each extra
   * tool costs tokens on every model call. Codex already reads its own
   * config.toml and ignores this; the Claude driver drops
   * --strict-mcp-config for the turn. */
  mcpFromUserConfig?: boolean;
  /** Per-call ceiling (ms) for this turn's MCP tools, from the server config
   * `mcp.callTimeoutMinutes`. Absent = the driver's default (10 min). */
  mcpCallTimeoutMs?: number;
}

/** The engine session a turn runs in: its sessionKey, else its thread. */
export function sessionKeyOf(turn: Pick<SendTurnInput, "threadId" | "sessionKey">): string {
  return turn.sessionKey ?? turn.threadId;
}

/** An MCP server this machine starts and talks to over stdio. */
export interface StdioMcpSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** An MCP server reached over HTTP: streamable HTTP (`http`, the current
 * transport) or the older SSE transport. Header values are credentials
 * (`Authorization: Bearer …`) and travel like env values: never on argv. */
export interface RemoteMcpSpec {
  type: "http" | "sse";
  url: string;
  headers: Record<string, string>;
}

export type McpServerSpec = StdioMcpSpec | RemoteMcpSpec;

export interface TurnStartResult {
  turnId: TurnId;
}

export interface ProviderAdapter {
  readonly provider: DriverKind;
  readonly capabilities: {
    sessionModelSwitch: "in-session" | "unsupported";
    /** What a person must do before this engine can run a turn: nothing,
     * sign in to an account, or save an API key. Declared beside the
     * driver's own sign-in check so the two agree; absent = not declared,
     * and the capability registry reports it as unknown. */
    login?: LoginNeed;
    /** Facts above that rest on the provider's protocol schema rather than
     * a run seen working, with what would confirm them. Absent: none. */
    provenance?: Partial<Record<CapabilityFact, FactProvenance>>;
    /** True when the driver mounts turn.integrations.agents as MCP tools —
     * the harness only offers agents tooling (and prompts about it) to
     * drivers that can actually hand it to the agent. */
    agentsMcp?: boolean;
    /** True when the driver mounts isolated computer MCP descriptors (the
     * screenshot/click tools). Same rule as agentsMcp: a bot must never be
     * told it has a computer whose tools its driver cannot mount — it
     * burns turns hunting for tools that aren't there. */
    computerMcp?: boolean;
    /** True when the driver mounts turn.integrations.composio (the user's
     * connected apps). Same rule again: a key in the config says the user
     * HAS those connections, not that this driver can reach them. */
    composioMcp?: boolean;
    /** True when the driver can mount the first-party physical-phone MCP. */
    phoneMcp?: boolean;
    /** True when the driver can mount the built-in browser MCP. Same rule:
     * a bot must never be told it has a browser its driver cannot hand it. */
    browserMcp?: boolean;
    /** True when the driver can mount the Data tools MCP (the same stdio
     * proxy shape as the browser). Same rule: never tell a bot it has data
     * tools its driver cannot hand it. */
    dataMcp?: boolean;
    /** True when this engine accepts images in the prompt — gates image
     * paste in the composer. Same rule as computerMcp: never offer an
     * attachment an engine cannot open (a bot told it has an image it
     * cannot read burns the turn). */
    images?: boolean;
    /** True only when sendTurn consumes `images` as structured provider
     * input. Image-capable legacy drivers may instead read the attachment
     * path kept in `text`; central dispatch strips that tag only here. */
    nativeImageInput?: boolean;
    /** Effort levels this driver can pass to its CLI, ascending. Absent =
     * the driver cannot set effort, so the app never offers the control —
     * same rule as computerMcp: never show a knob the driver cannot turn. */
    effortLevels?: readonly EffortLevel[];
    /** The driver validates and applies model-specific variant IDs per session. */
    modelVariants?: boolean;
    /** True when the driver runs a model id its catalog does not list exactly
     * as asked (Claude Code takes any --model). A saved choice of a model the
     * engine no longer lists then keeps running as saved, instead of being
     * dropped for another one. */
    runsUnlistedModels?: boolean;
    /** True when the driver keeps a live session across turns and can take
     * a user message MID-TURN (delivered before the model's next call —
     * "steer"). The composer stays open during a turn on such an engine;
     * others keep the queue-one-and-wait behaviour. Same rule as the other
     * flags: never show a control the driver cannot honour. */
    queueing?: boolean;
    /** True only when local MCP calls can reach the human approval channel.
     * Full-auto/bypass provider instances must leave this false. */
    localComputerMcp?: boolean;
    /** True when the driver mounts turn.integrations.custom (the user's own
     * MCP servers from config). Same rule as composioMcp: an entry in the
     * config says the servers exist, not that this engine can reach them. */
    customMcp?: boolean;
    /** True when the engine holds back the tools of those servers itself and
     * its model searches them. Absent, also when it is not known: Hattera
     * counts the tools of all of a bot's servers together, and what is too much
     * to list is searched through its own directory (mcp-directory.ts). A
     * function where it hangs on the model a turn runs on. */
    searchesTools?: boolean | ((model: string) => boolean);
    /** Whether the engine runs file or shell tools of its own (its built-in
     * write, edit or shell), beside any app-supplied MCP tools. False only
     * for an engine whose every tool is an app-supplied MCP tool (the
     * harness runs the tool loop). Absent: not declared, and the permission
     * check assumes it does, so an app-supplied tool alone never proves the
     * engine asks before its own tools run. */
    builtInTools?: boolean;
    /** True when a turn given a resumeCursor runs in that exact native
     * session, or, if the provider refuses the session before accepting the
     * prompt, fails or starts a new session from recoveryText — never a blank
     * session that silently lacks the history; session.started says `rebuilt`
     * for that new session. The harness then keeps such a session across
     * externally appended messages and sends only those. */
    strictResume?: boolean;
    /** True when sendTurn can register the harness's hook helper with the
     * engine (integrations.hooks). Only Claude Code today; other engines
     * deliver the same information through their protocols. */
    hooks?: boolean;
    /** How a guest-driven turn on an OMB Cloud home can run on this engine:
     * "confined" = sendTurn honours `guestConfined` (no shell or command
     * execution, no reads outside its folder). Absent: such a turn is
     * refused. */
    guestTurns?: "confined";
    /** The engine can keep a permission of its own (an ACP agent's
     * allow_always), which Hattera can neither see nor remove. */
    keepsOwnPermissions?: true;
    /** What the instance's one-shot text call (generateText, or
     * generateMemoryText) can do: `any-model` runs the model named in
     * TextGenerationOptions.model, any of its catalog. Absent: the driver
     * has no one-shot call, and the router excludes it from a role that
     * needs one (`no-one-shot`, K-04). */
    oneShot?: OneShotSupport;
  };
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  /** Stop the turn running in this session (see SendTurnInput.sessionKey;
   * the thread id when the turn was sent without one). Other sessions on
   * the same thread keep running. */
  interruptTurn(sessionKey: string, turnId?: TurnId): Promise<void>;
  /** The turn running in this session has done what it was started for: end
   * it well, before its next model call. Asked while the tool call that
   * finished the work is still being answered. True: the engine ends it there
   * by its own means, as a turn that completed (`ok`), every request it made
   * counted, and a later turn in the same session finds the work done, not
   * broken off. False: it cannot end one that way, another tool of the turn
   * is still at work, or words sent into the turn may be unread; the turn
   * goes on as if nobody had asked. Absent: always false. */
  finishTurn?(sessionKey: string): Promise<boolean>;
  /** End this session's engine process now instead of at the driver's idle
   * timeout; a turn still running in it is stopped first. Resolves once the
   * close has started; the process then exits on its own or is killed after
   * the driver's grace. Its resume state goes with it, so only a caller that
   * will never resume this session calls it (a room run on its own key,
   * 1b-08). Absent: the driver keeps no process between turns, or leaves
   * idle ones to its own timeout. */
  closeSession?(sessionKey: string): Promise<void>;
  /** Answer a pending ask. Resolves with what actually happened — never
   * throws for an ask that is no longer there: `unavailable` means nobody
   * could take the answer (the turn ended, the broker died, the driver
   * has no asks), and the caller treats it as a deny. Callers branch on the
   * outcome, not on prose. */
  respondToRequest(
    sessionKey: string,
    requestId: string,
    decision: {
      behavior: "allow" | "deny" | "answer";
      message?: string;
      /** "Always allow this session": the driver answers a repeat of this
       * exact action, with a one-time yes, for the rest of the session (a
       * chat driver keeps the tool: its request says so in lastingAllows).
       * The app keeps no grant of its own. */
      always?: boolean;
      /** The lasting yes the owner picked, by its id in the request's
       * `lastingAllows`. Without it a yes is never sent as one the engine
       * keeps, even when the engine offers nothing else: that yes is
       * refused. */
      lastingId?: string;
    },
  ): Promise<RequestOutcome>;
  /** Deliver a user message into the RUNNING turn in this session. Only
   * drivers with `capabilities.queueing` implement it.
   *
   * - "steered" — the engine accepted the input into the live turn.
   * - "refused" — provably NOT delivered (no live turn, explicit RPC
   *   refusal, failed stdin write): the caller may queue it for the next
   *   turn without risk of running it twice.
   * - "indeterminate" — delivered, but the outcome is unknown (the RPC
   *   timed out after accept, transport failed, or the turn settled while
   *   the answer was in flight). The caller must NOT re-queue: the words
   *   may already be running, and replaying them would execute them twice. */
  steer?(sessionKey: string, text: string): Promise<SteerOutcome>;
  /** Change the approval level of the turn running in this session, without
   * stopping it. Only an engine whose live session accepts a mode change
   * implements it (Claude: a set_permission_mode control request).
   *
   * - "applied" — the engine confirmed the new mode; its next tool call or
   *   permission check uses it.
   * - "unsupported" — nothing live to change (no running turn, the engine
   *   fixes its mode at launch, or it refused). The caller still saves the
   *   level, which then takes effect at the next turn, and says so.
   * Only ask / edits / auto are ever sent: widening to full access is never a
   * live change. */
  setApprovalMode?(sessionKey: string, mode: "ask" | "edits" | "auto"): Promise<"applied" | "unsupported">;
  /** A turn is running in this session (by session key, as above). */
  hasSession(sessionKey: string): boolean;
  stopAll(): Promise<void>;
  onEvent(listener: RuntimeEventListener): () => void;
}

/** The tri-state result of Adapter.steer — see the contract above. */
export type SteerOutcome = "steered" | "refused" | "indeterminate";

// ── provider snapshot (upstream ServerProviderShape, reduced) ────────────
export interface ProviderSnapshot {
  /** Separate, explicitly authorized ChatGPT-plan billing (not Codex login). */
  chatgptPlan?: boolean;
  authenticationUnavailableReason?: string;
  state: "available" | "unavailable";
  reason?: string;
  authenticated?: boolean;
  /** Nobody knows: this "unavailable" or "not authenticated" is not an answer
   * the engine gave now. "no-answer": its probe timed out or said nothing
   * usable, or the driver found a login it cannot check; reading it again may
   * tell. "last-use-refused": the provider refused the last real use, and only
   * another use can show that it works again. The engine still counts as not
   * ready wherever one is chosen, but a turn may try it (turn-engine-check.ts). */
  unconfirmed?: "no-answer" | "last-use-refused";
  /** Vetted display identity from the provider CLI, never credentials.
   * `method` says how it is signed in when the CLI reports it: a personal
   * login, or the workspace API key. */
  account?: { email?: string; organization?: string; method?: "login" | "api-key" };
  version?: string | null;
  /** A non-blocking provider update that unlocks newer capabilities. The
   * engine remains usable; renderer surfaces the exact terminal command. */
  update?: {
    title: string;
    message: string;
    command: string;
  };
  /** How this instance is paid for, when the driver can tell: a reported
   * cost on a subscription is notional and the UI labels it as such. */
  billing?: "metered" | "subscription";
  /** A standing condition worth a look but with nothing to run: the engine
   * works, and something about how it is set up is costing the person
   * without their asking. Shown beside the update notice on Engines. */
  warning?: {
    title: string;
    message: string;
  };
}

// ── engine install descriptor ───────────────────────────────────────────
// How a user gets this engine onto their machine. Declared by the driver so
// that adding a provider stays "one file in drivers/ plus a registration":
// onboarding, the model picker, and settings all render from this instead of
// hardcoding per-engine copy in the UI.
//
// Installing is rarely the whole job — most CLIs then need an interactive
// sign-in. The app offers its supported browser/device flow or a write-only
// account form. signInCommand is an optional terminal alternative; it is not
// evidence that a hosted browser can finish setup.
export interface EngineInstall {
  /** Added by the registry: commands run on this server, not its web client. */
  platform?: "darwin" | "win32" | "linux";
  /** One-liner per platform. Omit a platform that has no such command —
   * the UI falls back to docsUrl rather than offering something that
   * cannot work there (a curl|bash line is not a Windows command). */
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  /** Docs or download page. The only route for GUI-installed engines. */
  docsUrl?: string;
  /** Interactive sign-in run after installing, when install isn't enough. */
  signInCommand?: string;
  /** `command` needs npm on PATH, so the UI can say so when Node is absent. */
  needsNode?: boolean;
  /** The app downloads and verifies a pinned provider runtime itself. */
  managed?: {
    label: string;
    downloadBytes: number;
  };
  /** Set up inside the app rather than in a terminal: the engine needs a key
   * saved under Settings → API keys, and the setup card links there. */
  settings?: "connections";
  /** A built-in server installer; never selected by a browser request. */
  server?: { package: string } | { vendor: "cursor" | "hermes" };
}

export interface ProviderAuthenticationStart {
  phase: "waiting" | "succeeded";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  /** A short-lived code to enter only at the provider's authorization URL. */
  userCode?: string;
}

export interface ProviderAuthenticationStatus extends Omit<ProviderAuthenticationStart, "phase"> {
  phase: "waiting" | "succeeded" | "failed" | "expired" | "cancelled";
  /** Safe, actionable copy; never unfiltered CLI output or credentials. */
  message?: string;
}

// ── driver SPI (upstream ProviderDriver — a plain record, not a service) ─
// `create` owns ALL per-instance state; two create calls share nothing.
// Failures must reject, never throw synchronously — the registry downgrades
// a rejection to an unavailable shadow snapshot.
export interface ModelCatalog {
  default: string;
  /** Who listed these models: the engine itself (`provider-listed`), or
   * nobody, so this is the list the driver ships (`fallback`). Absent when
   * the driver does not say. A fallback is never mixed into a listed one. */
  source?: import("../shared/routing.ts").CatalogListSource;
  options: Array<{
    id: string;
    label: string;
    /** The program picks the model itself when this one is asked for: it is
     * no model, so it is offered nowhere beside one (server/listed-models.ts).
     * Only the driver knows which of its rows that is. */
    ownChoice?: true;
    custom?: boolean;
    loaded?: boolean;
    /** upstream provider id (e.g. "zai", "nous") when the engine can report
     * it — the picker shows it as a muted badge so BYOK duplicates of the
     * same model id stay distinguishable. */
    provider?: string;
    /** The upstream provider serving this model (a models.dev provider id
     * where one fits, e.g. the first-party API the engine talks to), set
     * only from what the engine itself says: its catalog's provider or
     * owner field, its documented id structure, or the driver's own
     * first-party catalog on its default endpoint. Never guessed from a
     * model id. The model pool takes it as the entry's vendor (A2);
     * absent = unknown. */
    vendor?: string;
    /** total context window in tokens, when the driver knows it — sizes
     * the model-facing rebuild (server/context-rebuild.ts). Unknown falls
     * back to a pattern table over the model id, then a conservative default. */
    contextWindow?: number;
    /** Discovery hints; the native session revalidates these before each turn. */
    variants?: ModelVariantOption[];
    /** Optional evidence-bearing routing row; absence is never authorization. */
    routing?: import("../shared/provider-policy.ts").RoutingRow;
    /** What running the model costs, with its source (P1-05 suggests a
     * pool tier from it). Absent, or `unknown`, when nobody said; never
     * derived from the model id (server/drivers/catalog-contract.test.ts). */
    price?: import("../shared/routing.ts").ModelPrice;
    /** Whether this model needs a key or sign-in the engine has, with its
     * source (per model, for engines whose catalog mixes free and keyed
     * models). Absent, or `unknown`, when nothing says; the engine's own
     * sign-in state covers an engine that signs in once for every model. */
    auth?: import("../shared/routing.ts").ModelAuth;
    /** What the engine says this id runs now, in its own words (its display
     * name), when it states one. The same id listed with another later means
     * it now runs another model (an alias the engine moved on an update);
     * the pool follows that (migration 0041). Absent when the engine says
     * nothing. */
    listedAs?: string;
    /** The exact id the engine's own listing says this id runs; the id
     * itself when it is one. Absent when the engine does not say. Never
     * derived from the id text. */
    resolvesTo?: string;
    /** The model in `resolvesTo` without a mode the engine writes into it (a
     * longer context), when it has one. */
    withoutMode?: string;
    /** The person set the address of the provider named in `vendor`: it is
     * their own endpoint, not known to be that provider's service. */
    ownAddress?: true;
    /** Whether the model calls tools and reads images, with the source
     * that said so (today the owner, for a provider they added). Absent
     * when nobody said. */
    tools?: import("../shared/routing.ts").ModelCapabilityFact;
    images?: import("../shared/routing.ts").ModelCapabilityFact;
  }>;
}

/** The picker label for a model id when the catalog row carries no display
 * name: split on the word breaks the catalog treats as separators and
 * capitalize each part ("gpt-5.4-mini" → "Gpt 5.4 Mini"). Each harness
 * passes its own break class so existing labels stay byte-for-byte. */
export function titleCaseModelId(id: string, wordBreaks: RegExp): string {
  return id
    .split(wordBreaks)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** A picker label that carries a second facet — a display name, a provider
 * host — beside the model id, unless the facet is already what the id says.
 * `redundantWhen` decides what counts as "already said" and `decorate` how
 * the facet is appended, so every harness's labels stay exactly what they
 * were while the shape is written once. */
export function qualifiedModelLabel(
  id: string,
  qualifier: string | null | undefined,
  options: {
    redundantWhen?: (id: string, qualifier: string) => boolean;
    decorate?: (qualifier: string) => string;
  } = {},
): string {
  const { redundantWhen = () => false, decorate = (facet) => ` — ${facet}` } = options;
  if (!qualifier || redundantWhen(id, qualifier)) return id;
  return `${id}${decorate(qualifier)}`;
}

/** A fact about one model an instance learned from its provider while it
 * ran (source `observed`): kept with the instance's settings, so it holds
 * after a restart. */
export interface ObservedModelFact {
  /** The most tokens one answer may have, as the provider stated it. */
  maxOutputTokens: number;
  /** The base address that stated it: a fact from an address the instance
   * no longer has is not kept. */
  address: string;
}

export interface DriverCreateInput<Config> {
  instanceId: InstanceId;
  displayName: string | undefined;
  environment: Record<string, string>;
  enabled: boolean;
  config: Config;
  /** Keep a fact the instance learned about one of its models. Absent where
   * nothing is kept (a temporary instance, a test). */
  observeModelFact?: (model: string, fact: ObservedModelFact) => void;
  /** Where every lasting yes is kept (server/kept-answers.ts). Absent for a
   * driver on its own (a temporary instance, a test): it gets one of its own. */
  keptAnswers?: import("./kept-answers.ts").KeptAnswers;
}

export interface TextGenerationUsage {
  model: string;
  input?: number;
  output?: number;
  cachedInput?: number;
  costUsd?: number;
}

export interface TextGenerationOptions {
  signal?: AbortSignal;
  /** The model to run, by its provider id as the catalog lists it (K-04:
   * the router's pick for knowledge work). Absent: the driver's own choice
   * for helper calls. Honoured by a driver whose capabilities declare
   * `oneShot: "any-model"`. */
  model?: string;
  /** "off": the call needs no extended thinking (a short structured reply,
   * such as knowledge extraction), and thinking would be paid as output. A
   * driver whose engine has a documented switch turns it off; others ignore
   * it. Absent: the engine's own default. */
  reasoning?: "off";
  onUsage?: (usage: TextGenerationUsage) => void;
  /** How long the call may take, in place of the driver's own limit. */
  timeoutMs?: number;
}

export interface ProviderInstance {
  /** Account allowances through the native provider's effective login. */
  accountUsage?(): Promise<{ metrics: import("../shared/account-usage.ts").AccountMetric[]; source: string }>;
  /** HTTP reporting shares the bounded request pool, without native process probes. */
  readonly accountUsageTransport?: "http";
  readonly instanceId: InstanceId;
  readonly driverKind: DriverKind;
  readonly displayName: string | undefined;
  readonly enabled: boolean;
  readonly models: ModelCatalog;
  /** Refresh a live catalog without recreating the provider instance. */
  readonly refreshModels?: () => Promise<void>;
  /** What the last catalog probe gave (P1-19), for a driver that probes. */
  readonly catalogState?: () => CatalogState;
  /** Set on a later start while the catalog served from the last run is
   * still refreshing. A turn awaits it; listen does not. */
  readonly startupModelRefresh?: Promise<void>;
  /** Optional first-party runtime installation and account setup. */
  readonly installRuntime?: () => Promise<void>;
  readonly startAuthentication?: (method?: "device-code" | "browser-pkce") => Promise<ProviderAuthenticationStart>;
  readonly authenticationMethod?: "browser-pkce";
  readonly authenticationMethods?: readonly ("device-code" | "browser-pkce")[];
  readonly getAuthentication?: (flowId: string) => Promise<ProviderAuthenticationStatus>;
  readonly completeAuthentication?: (flowId: string, callbackUrl: string) => Promise<void>;
  readonly cancelAuthentication?: () => Promise<void>;
  /** Remove the sign-in the provider CLI stores on this server, so a
   * different account can connect. Never touches another instance's home. */
  readonly signOut?: () => Promise<void>;
  readonly adapter: ProviderAdapter;
  snapshot(): Promise<ProviderSnapshot>;
  /** Whether a turn on this model runs on the engine's own sign-in, the one
   * snapshot().authenticated is about. False for a model with its own
   * credential: a provider the person configured, or a host on this computer.
   * Absent: every model does. */
  usesOwnSignIn?(model: string): boolean;
  /** Cheap one-shot text call (upstream TextGeneration) — titles, summaries.
   * The signal is a best-effort cap: drivers that can honor it abort the
   * underlying provider call; the rest keep their own timeout. */
  generateText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** A one-shot text call for memory upkeep only, on an engine whose turns
   * are a whole agent process (the ACP family). It starts a fresh tool-free
   * session on the engine's own provider, so it is never offered to titles,
   * which would then spawn a process for every new chat. */
  generateMemoryText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** The isolated call below for a question instead of a review, on the model
   * that is named and with its usage reported: for an engine that has neither
   * of the two above (one-text-call.ts namedTextCall). It starts a process of
   * the engine, so titles and memory do not use it. */
  plainText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  /** Isolated, tool-free permission review on this same provider. Kept
   * separate from generateText so the UI never infers a security capability
   * from a generic helper that may expose prompts in argv or lack approvals.
   * The other way round is safe: see toolFreeText (drivers/review-call.ts). */
  reviewPermission?(prompt: string, signal?: AbortSignal): Promise<string>;
  /** The engine's binary changed (an update, another copy chosen): close
   * every pooled CLI process not running a turn now, and each one running a
   * turn when that turn ends, so the next turn starts the binary there now. */
  retireSessions?(): void;
  dispose(): Promise<void>;
}

/** How an engine is presented in the picker rail.
 *  `subscription` — first-party cloud catalog; Custom is extra.
 *  `custom` — no subscription catalog; Custom is the product.
 *  `api` — a cloud model catalog billed through an API key. */
export type EngineAccess = "subscription" | "custom" | "api";

export interface ProviderDriver<Config = unknown> {
  readonly driverKind: DriverKind;
  readonly metadata: {
    displayName: string;
    supportsMultipleInstances?: boolean;
    access?: EngineAccess;
    /** Its catalog (prices) is read from Hattera's models.dev catalog, so
     * the server lists its models again after that catalog is refreshed
     * (server/model-catalog/refresher.ts). */
    readsModelCatalog?: boolean;
  };
  /** How to get this engine installed. Omit for engines that need no local
   * binary (API-key drivers), which is what makes it optional. */
  readonly install?: EngineInstall;
  /** Decode the opaque config envelope; throw on invalid (→ shadow). */
  decodeConfig(raw: unknown): Config;
  defaultConfig(): Config;
  readonly models: ModelCatalog;
  /** Optional: report subscription allowance windows. A driver without it is
   * simply not listed by plan-usage or the awareness view. */
  readonly allowance?: AllowanceCapability;
  create(input: DriverCreateInput<Config>): Promise<ProviderInstance>;
}

export type AnyProviderDriver = ProviderDriver<any>;

let eventCounter = 0;
export const newEventId = () => `ev-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`;
export const newId = () => crypto.randomUUID();
