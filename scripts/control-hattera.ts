#!/usr/bin/env -S node --experimental-strip-types
// Thin, agent-friendly CLI over the same guarded MCP operations exposed to
// external clients. It deliberately owns no second API client or wait loop.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

import { handleToolCall, request, validateBaseUrl } from "./mcp-server.ts";
import { launchUi, runControlOmbUi } from "./testing/control-hattera-ui.ts";
import { assertMayStartServer } from "./testing/may-start-servers.mjs";
import { removeTempDir, waitForExit } from "../server/testing/cleanup.ts";
import { freePortBlock } from "../server/testing/ports.ts";
import { waitForServerReady } from "../server/testing/server-ready.ts";
import { STATIC_CLAUDE_MODELS } from "../server/drivers/claude.ts";
import { sealedNodePath } from "../server/testing/sealed-path.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Deterministic name for the seeded starter bot of a verification fixture,
 * deliberately outside the server/names.ts pool so no suite can plan a bot
 * that collides with the starter (#1257). */
export const FIXTURE_STARTER_BOT_NAME = "Fixture Starter";
const FAKE_CLI = join(ROOT, "server", "testing", "fake-claude-cli.ts");
/** Fake engines a fixture may run beside the fake Claude. */
export const FIXTURE_ENGINES = ["codex", "cline", "opencode", "qwen", "grok", "kimi", "droid", "gemini", "grok-api", "antigravity"] as const;
export type FixtureEngine = (typeof FIXTURE_ENGINES)[number];

// `ui` verbs never discover anything: each takes the handle its launch printed.
const MUTATING = new Set([
  "new-bot", "new-channel", "send", "send-channel", "interrupt", "set-model", "edit",
  "ui click", "ui type", "ui press", "ui flag", "ui eval",
]);

export class ControlOmbError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

type ToolCaller = typeof handleToolCall;
type Requester = typeof request;

export interface ControlOmbDependencies {
  callTool?: ToolCaller;
  request?: Requester;
  env?: NodeJS.ProcessEnv;
}

export const HELP_UI = `renderer (needs a ui launch handle; every verb takes --ui HANDLE, never discovery):
  node --experimental-strip-types scripts/control-hattera.ts ui launch [--entry threads] [--tool-calls JSON] [--mode happy] [--routing-spine] [--engines codex,opencode]
  ui snapshot --ui HANDLE [--interactive]
  ui click --ui HANDLE (--ref @eN | --name NAME)
  ui type --ui HANDLE (--ref @eN | --name NAME) --text TEXT
  ui press --ui HANDLE --keys KEYS
  ui screenshot --ui HANDLE --out PATH.png
  ui console --ui HANDLE
  ui eval --ui HANDLE --js CODE
  ui flag --ui HANDLE --set features.NAME=VALUE [--dry-run]
  ui wait-settle --ui HANDLE [--timeout 30]
  ui help`;

export const HELP = `control-hattera — verify a running Hattera instance through its shared MCP core

read-only:
  doctor [--url URL]
  bots [--url URL]
  channels [--url URL]
  models [--url URL]
  messages --bot ID [--task ID] [--limit 30] [--url URL]
  messages --channel ID [--task ID] [--limit 30] [--url URL]
  wait --bot ID [--task ID] [--timeout 30] [--url URL]
  wait --channel ID [--task ID] [--timeout 30] [--url URL]

mutating (an explicit --url or OPENMAUSBOT_URL/OMB_PORT is required):
  new-bot --name NAME [--url URL]
  new-channel --name NAME --members ID,ID [--url URL]
  send --bot ID --text TEXT [--task ID] [--dry-run] [--url URL]
  send-channel --channel ID --text TEXT [--task ID] [--dry-run] [--url URL]
  interrupt --bot ID [--task ID] [--dry-run] [--url URL]
  interrupt --channel ID [--task ID] [--dry-run] [--url URL]
  edit --bot ID --message ID --text TEXT [--task ID] [--dry-run] [--url URL]
  set-model --bot ID --instance ID --model ID [--task ID] [--effort LEVEL] [--dry-run] [--url URL]

${HELP_UI}

isolated fixture:
  node --experimental-strip-types scripts/control-hattera.ts launch [--routing-spine] [--engines ${FIXTURE_ENGINES.join(",")}]
    --routing-spine turns on features.routingSpine (model pool, roles, runs);
    --engines adds fake engines beside the fake Claude.

Output is JSON. launch and ui launch own a temporary fake-engine server until interrupted.`;

const commonOptions = {
  url: { type: "string" },
} satisfies ParseArgsOptionsConfig;

/** Strict flag parsing for one command; `ui` verbs parse their tail the same way. */
export function parse(
  command: string,
  args: string[],
  options: ParseArgsOptionsConfig = {},
): Record<string, unknown> & { url?: string } {
  try {
    return parseArgs({
      args,
      options: { ...commonOptions, ...options },
      strict: true,
      allowPositionals: false,
    }).values as Record<string, unknown> & { url?: string };
  } catch (error) {
    throw new ControlOmbError(
      error instanceof Error ? error.message : String(error),
      `run control-hattera help for the ${command} syntax`,
    );
  }
}

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ControlOmbError(`${name} is required`);
  return value.trim();
}

function positiveInteger(value: unknown, name: string, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new ControlOmbError(`${name} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}

function configuredUrl(raw: unknown, env: NodeJS.ProcessEnv, requiredForMutation: boolean): string | undefined {
  const explicit = typeof raw === "string" && raw.trim()
    ? raw.trim()
    : env.OPENMAUSBOT_URL?.trim() || (env.OMB_PORT ? `http://127.0.0.1:${env.OMB_PORT}` : "");
  if (!explicit) {
    if (requiredForMutation) {
      throw new ControlOmbError(
        "mutating commands require an explicit Hattera instance",
        "start `control-hattera launch`, then pass its URL with --url",
      );
    }
    return undefined;
  }
  return validateBaseUrl(explicit);
}

function target(values: Record<string, unknown>): { type: "bot" | "channel"; id: string } {
  const bot = typeof values.bot === "string" ? values.bot.trim() : "";
  const channel = typeof values.channel === "string" ? values.channel.trim() : "";
  if (Boolean(bot) === Boolean(channel)) {
    throw new ControlOmbError("provide exactly one of --bot ID or --channel ID");
  }
  return bot ? { type: "bot", id: bot } : { type: "channel", id: channel };
}

function dryRun(command: string, values: Record<string, unknown>, tool: string, args: Record<string, unknown>) {
  return values["dry-run"] === true ? { ok: true, dryRun: true, command, tool, arguments: args } : null;
}

/** Map friendly CLI commands onto the already-tested MCP tool boundary. */
export async function runControlOmb(
  argv: string[],
  dependencies: ControlOmbDependencies = {},
): Promise<unknown> {
  const [command = "help", ...args] = argv;
  if (command === "help" || command === "--help" || command === "-h") return HELP;
  if (command === "launch") throw new ControlOmbError("launch is available only from the executable CLI");
  // The first positional after `ui` is the verb; its tail is parsed strictly per verb.
  if (command === "ui") return runControlOmbUi(args);

  const env = dependencies.env ?? process.env;
  const callTool = dependencies.callTool ?? handleToolCall;
  const requester = dependencies.request ?? request;
  const mutation = MUTATING.has(command);
  const call = async (tool: string, input: Record<string, unknown>, rawUrl: unknown) => {
    const url = configuredUrl(rawUrl, env, mutation);
    const fetcher = url
      ? (path: string, options: RequestInit = {}) => requester(path, options, url)
      : requester;
    return callTool(tool, input, fetcher);
  };

  if (command === "doctor") {
    const values = parse(command, args);
    const endpoint = configuredUrl(values.url, env, false);
    const [rawHealth, models] = await Promise.all([
      call("get_system_health", {}, values.url),
      call("list_available_models", {}, values.url),
    ]);
    const health = rawHealth as { status: string; endpoint?: string; app: string; packaged: boolean };
    const instances = (models as { instances?: Array<{ instanceId?: string; snapshot?: { state?: string } }> }).instances ?? [];
    return {
      ok: health.app === "openmausbot"
        && instances.some((instance) => instance.snapshot?.state === "available"),
      health: endpoint ? { ...health, endpoint } : health,
      availableEngines: instances
        .filter((instance) => instance.snapshot?.state === "available")
        .map((instance) => instance.instanceId),
      instances,
    };
  }

  if (command === "bots" || command === "channels" || command === "models") {
    const values = parse(command, args);
    const tool = command === "bots" ? "list_bots" : command === "channels" ? "list_channels" : "list_available_models";
    return call(tool, {}, values.url);
  }

  if (command === "new-bot") {
    const values = parse(command, args, {
      name: { type: "string" },
      title: { type: "string" },
      section: { type: "string" },
    });
    return call("create_bot", {
      name: required(values.name, "--name"),
      ...(values.title ? { title: values.title } : {}),
      ...(values.section ? { section: values.section } : {}),
    }, values.url);
  }

  if (command === "new-channel") {
    const values = parse(command, args, {
      name: { type: "string" },
      members: { type: "string" },
      section: { type: "string" },
    });
    const memberIds = required(values.members, "--members").split(",").map((id) => id.trim()).filter(Boolean);
    if (!memberIds.length || new Set(memberIds).size !== memberIds.length) {
      throw new ControlOmbError("--members must contain unique comma-separated bot IDs");
    }
    return call("create_channel", {
      name: required(values.name, "--name"),
      member_ids: memberIds,
      ...(values.section ? { section: values.section } : {}),
    }, values.url);
  }

  if (command === "send" || command === "send-channel") {
    const values = parse(command, args, {
      bot: { type: "string" },
      channel: { type: "string" },
      text: { type: "string" },
      task: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    });
    const expected = command === "send" ? "bot" : "channel";
    const destination = target(values);
    if (destination.type !== expected) throw new ControlOmbError(`${command} requires --${expected} ID`);
    const tool = expected === "bot" ? "send_bot_message" : "send_channel_message";
    const input = {
      [`${expected}_id`]: destination.id,
      text: required(values.text, "--text"),
      ...(values.task !== undefined ? { task_id: required(values.task, "--task") } : {}),
    };
    return dryRun(command, values, tool, input) ?? call(tool, input, values.url);
  }

  if (command === "edit") {
    // The rewind a person performs in the composer: edit an earlier user
    // message, fork the thread there, and answer again. It is the only
    // mapped way to make the harness REBUILD a thread rather than resume
    // the provider's session, which is what a replay path needs to be
    // observable from the control surface at all.
    const values = parse(command, args, {
      bot: { type: "string" }, message: { type: "string" }, text: { type: "string" },
      task: { type: "string" }, "dry-run": { type: "boolean", default: false },
    });
    const input = {
      bot_id: required(values.bot, "--bot"),
      message_id: required(values.message, "--message"),
      text: required(values.text, "--text"),
      ...(values.task !== undefined ? { task_id: required(values.task, "--task") } : {}),
    };
    return dryRun(command, values, "edit_bot_message", input) ?? call("edit_bot_message", input, values.url);
  }

  if (command === "set-model") {
    const values = parse(command, args, {
      bot: { type: "string" }, task: { type: "string" }, instance: { type: "string" },
      model: { type: "string" }, effort: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    });
    const input = {
      bot_id: required(values.bot, "--bot"),
      instance_id: required(values.instance, "--instance"),
      model: required(values.model, "--model"),
      ...(values.task !== undefined ? { task_id: required(values.task, "--task") } : {}),
      ...(values.effort !== undefined ? { effort: required(values.effort, "--effort") } : {}),
    };
    return dryRun(command, values, "set_bot_model", input) ?? call("set_bot_model", input, values.url);
  }

  if (command === "wait" || command === "messages" || command === "interrupt") {
    const values = parse(command, args, {
      bot: { type: "string" },
      channel: { type: "string" },
      task: { type: "string" },
      timeout: { type: "string" },
      limit: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    });
    const destination = target(values);
    const pinned = values.task !== undefined ? { task_id: required(values.task, "--task") } : {};
    if (command === "wait") {
      return call("wait_for_conversation", {
        target_type: destination.type,
        target_id: destination.id,
        ...pinned,
        timeout_seconds: positiveInteger(values.timeout, "--timeout", 30, 120),
      }, values.url);
    }
    if (command === "messages") {
      const tool = destination.type === "bot" ? "get_bot_messages" : "get_channel_messages";
      return call(tool, {
        [`${destination.type}_id`]: destination.id,
        ...pinned,
        limit: positiveInteger(values.limit, "--limit", 30, 200),
      }, values.url);
    }
    const tool = "interrupt_conversation";
    const input = { target_type: destination.type, target_id: destination.id, ...pinned };
    return dryRun(command, values, tool, input) ?? call(tool, input, values.url);
  }

  throw new ControlOmbError(`unknown command ${JSON.stringify(command)}`, "run control-hattera help");
}

/** What `launch` sets up beyond the plain fixture. */
export interface LaunchOptions {
  /** features.routingSpine in the fixture's config.json. */
  routingSpine: boolean;
  engines: FixtureEngine[];
}

/** `launch [--routing-spine] [--engines a,b]`, strictly: an unknown flag or
 * engine is refused rather than ignored. */
export function parseLaunchOptions(args: string[]): LaunchOptions {
  const values = parse("launch", args, { "routing-spine": { type: "boolean" }, engines: { type: "string" } });
  if (values.url !== undefined) throw new ControlOmbError("launch starts its own fixture; it takes no --url");
  return { routingSpine: values["routing-spine"] === true, engines: fixtureEngines(values.engines) };
}

/** The fake engines `--engines a,b` names, strictly; none without the flag. */
export function fixtureEngines(flag: unknown): FixtureEngine[] {
  const engines: FixtureEngine[] = [];
  if (flag !== undefined) {
    const names = required(flag, "--engines").split(",").map((name) => name.trim()).filter(Boolean);
    if (!names.length) throw new ControlOmbError("--engines needs at least one fake engine");
    for (const name of names) {
      if (!(FIXTURE_ENGINES as readonly string[]).includes(name)) {
        throw new ControlOmbError(`unknown fake engine "${name}"`, `choose from ${FIXTURE_ENGINES.join(", ")}`);
      }
      if (engines.includes(name as FixtureEngine)) throw new ControlOmbError(`fake engine "${name}" is named more than once`);
      engines.push(name as FixtureEngine);
    }
  }
  return engines;
}

export interface VerificationServer {
  info: { url: string; pid: number; dataDir: string; logPath: string };
  fixtureDumpPath: string;
  child: ChildProcess;
  close(): Promise<void>;
}

/** The environment of a verification server child: a temporary home in
 * `dataDir`, the fake engine's knobs from `parentEnv`, node on PATH, and
 * nothing else from the parent shell or this machine's installed CLIs. A
 * test that restarts its own fixture server on the same data uses this too. */
export function verificationServerEnvironment(parentEnv: NodeJS.ProcessEnv, dataDir: string, port: number): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  const platformKeys = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"]);
  for (const [key, value] of Object.entries(parentEnv)) {
    const normalized = key.toUpperCase();
    if (value && platformKeys.has(normalized)) childEnv[normalized] = value;
  }
  const fixtureTemp = join(dataDir, "tmp");
  Object.assign(childEnv, {
    HOME: dataDir,
    USERPROFILE: dataDir,
    APPDATA: join(dataDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(dataDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(dataDir, ".config"),
    XDG_CACHE_HOME: join(dataDir, ".cache"),
    XDG_DATA_HOME: join(dataDir, ".local", "share"),
    TEMP: fixtureTemp,
    TMP: fixtureTemp,
    TMPDIR: fixtureTemp,
    HERMES_HOME: join(dataDir, ".hermes"),
    OMB_DATA_DIR: dataDir,
    OMB_PORT: String(port),
    OMB_WEBHOOK_PORT: String(port + 1),
    // The fixture controller explicitly owns its disposable home. Production
    // self-hosted servers require a session even from their own host.
    OMB_LOOPBACK_TRUST: "owner",
    // A fixture never reaches models.dev: its catalog is the bundled one.
    OMB_DISABLE_MODEL_CATALOG_FETCH: "1",
    // The fixture's default CLI behaviour; a caller that sets
    // FAKE_CLAUDE_MODE explicitly overrides it below to drive the CLI's
    // failure paths (exit-early, dead-session, hang...) through the real
    // server. Nothing else from the parent shell reaches the fixture.
    FAKE_CLAUDE_MODE: parentEnv.FAKE_CLAUDE_MODE || "happy",
    FAKE_CLAUDE_DUMP: join(dataDir, "fake-claude-dump.json"),
    // Keep the environment hermetic while allowing POSIX to resolve the
    // fake CLI's `#!/usr/bin/env node` shebang. Windows resolves that same
    // fixture through spawnCli without a shell.
    // node's folder without any engine CLI installed beside it
    // (sealed-path.ts), kept in the fixture's own folder: the server can
    // outlive this launcher.
    PATH: sealedNodePath(join(dataDir, ".sealed-path")),
    // ...and keep engine discovery to that PATH and this home. Without it the
    // server also scans /opt/homebrew/bin, /usr/local/bin and the login
    // shell's PATH, so a developer's own `codex` (or any engine CLI) becomes
    // an "available" engine that CI never has (#2035).
    OMB_TEST_SEALED_PATH: "1",
  });
  // The fake engine's own knobs (mode, replies, tool calls) are the one thing
  // a caller may script into the child: FAKE_CLAUDE_* crosses, nothing else.
  for (const [key, value] of Object.entries(parentEnv)) {
    // FAKE_CLAUDE_DUMP stays the launcher's: assertions read fixtureDumpPath.
    if (key.startsWith("FAKE_CLAUDE_") && key !== "FAKE_CLAUDE_DUMP" && value) childEnv[key] = value;
  }
  if (parentEnv.FAKE_CODEX_MODE === "logged-out") childEnv.FAKE_CODEX_MODE = "logged-out";
  // A test's key for relaying an organization library into the fixture
  // (POST /api/testing/org-library); the route does not exist without it.
  if (parentEnv.OMB_TEST_ORG_LIBRARY_KEY) childEnv.OMB_TEST_ORG_LIBRARY_KEY = parentEnv.OMB_TEST_ORG_LIBRARY_KEY;
  // Live calls against server/testing/fake-openai-live.ts only: a loopback
  // URL, and a key that only ever reaches that fake.
  const liveUrl = parentEnv.OMB_OPENAI_LIVE_URL?.trim() ?? "";
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(liveUrl)) {
    childEnv.OMB_OPENAI_LIVE_URL = liveUrl;
    if (parentEnv.OMB_OPENAI_LIVE_KEY) childEnv.OMB_OPENAI_LIVE_KEY = parentEnv.OMB_OPENAI_LIVE_KEY;
  }
  // An install fixture may point npm at an owned loopback registry. Never
  // pass the launcher's normal registry or npm credentials into the child.
  const npmRegistry = parentEnv.OMB_TEST_NPM_REGISTRY_URL?.trim() ?? "";
  // In npm's own settings file: an install gets no npm_config_* of the
  // server's environment (server/child-env.ts).
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(npmRegistry)) writeFileSync(join(dataDir, ".npmrc"), `registry=${npmRegistry}\n`);
  // Voice-note e2e fault injection: arms the one-shot audio-append failure
  // prelude inside the fixture server (see fail-audio-append-once.mjs).
  if (parentEnv.OMB_TEST_FAIL_AUDIO_APPEND_ONCE) {
    childEnv.OMB_TEST_FAIL_AUDIO_APPEND_ONCE = parentEnv.OMB_TEST_FAIL_AUDIO_APPEND_ONCE;
  }
  // Unanswered-approval e2e: the Claude broker's deadline fires on a marker
  // file in the fixture's home instead of after 15 minutes
  // (approval-clock-hooks.mjs).
  if (parentEnv.OMB_TEST_APPROVAL_CLOCK === "1") childEnv.OMB_TEST_APPROVAL_CLOCK = "1";
  // Stalled-turn e2e: the stall watchdog's window elapses on a marker file
  // instead of after 20 minutes of silence (stall-clock-hooks.mjs).
  if (parentEnv.OMB_TEST_STALL_CLOCK === "1") childEnv.OMB_TEST_STALL_CLOCK = "1";
  if (parentEnv.OMB_TEST_OBSTRUCT_ATTACHMENTS === "1") childEnv.OMB_TEST_OBSTRUCT_ATTACHMENTS = "1";
  // Desktop mode: the server runs as the desktop app runs it, and the owner
  // capability the app would hand it is this one (see desktop-parent.mjs).
  if (parentEnv.OMB_TEST_DESKTOP_OWNER_TOKEN) {
    childEnv.OMB_TEST_DESKTOP_OWNER_TOKEN = parentEnv.OMB_TEST_DESKTOP_OWNER_TOKEN;
    childEnv.OMB_DESKTOP_PARENT = "1";
  }
  return childEnv;
}

/** The node arguments of a verification server child: the fixture hooks its
 * environment asks for, then the server. A test that restarts its own
 * fixture server on the same data starts it with these too. */
export function verificationServerArgs(childEnv: NodeJS.ProcessEnv): string[] {
  const hook = (file: string) => ["--import", pathToFileURL(join(ROOT, "server", "testing", file)).href];
  return [
    "--experimental-strip-types",
    ...(childEnv.OMB_TEST_FAIL_AUDIO_APPEND_ONCE === "1" ? hook("fail-audio-append-once.mjs") : []),
    ...(childEnv.OMB_TEST_DESKTOP_OWNER_TOKEN ? hook("desktop-parent.mjs") : []),
    ...(childEnv.OMB_TEST_APPROVAL_CLOCK === "1" ? hook("approval-clock-hooks.mjs") : []),
    ...(childEnv.OMB_TEST_STALL_CLOCK === "1" ? hook("stall-clock-hooks.mjs") : []),
    ...(childEnv.OMB_TEST_OBSTRUCT_ATTACHMENTS === "1" ? hook("obstruct-attachments.mjs") : []),
    join(ROOT, "server", "index.ts"),
  ];
}

/** Start one foreground-owned, fake-engine server with no access to user data. */
export async function launchVerificationServer(
  parentEnv: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  localVm?: { binDir: string; host: string; sshKey: string; staticDir: string },
  browser?: { binaryPath: string; executablePath: string },
  /** A stand-in enterprise layer (the folder shape core loads) and the key
   * it should accept, so a recipe can prove entitled behaviour offline. */
  enterprise?: { dir: string; licenseKey: string },
  room?: { scripted: boolean },
  /** Optional repository-owned fake providers for multi-engine setup checks. */
  extraProviders: FixtureEngine[] = [],
  /** Programmatic tests only: an owned loopback Boat provider, never a live account. */
  boatFixtureApi?: string,
  /** Server features the fixture's config.json turns on. */
  /** enforcementAutoCheck false: no permission check turn lands on a fake
   * engine by itself (tests run the checks they need). */
  features: { routingSpine?: boolean; enforcementAutoCheck?: boolean } = {},
): Promise<VerificationServer> {
  if (boatFixtureApi) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(boatFixtureApi)) {
      throw new ControlOmbError("Boat verification requires an explicit loopback HTTP provider");
    }
    try { new URL(boatFixtureApi); }
    catch { throw new ControlOmbError("Boat verification requires a valid loopback port"); }
  }
  if (localVm) {
    const endpoint = new URL(localVm.host);
    if (endpoint.protocol !== "ssh:" || endpoint.hostname !== "127.0.0.1" || endpoint.password) {
      throw new ControlOmbError("Local VM verification requires an explicit loopback Podman machine");
    }
  }
  const port = await freePortBlock([0, 1]);
  if (signal?.aborted) throw new ControlOmbError("verification launch cancelled");
  // Everything above only checks what was asked for. From here on it starts a
  // server: closed on a person's computer unless they open it (may-start-servers.mjs).
  assertMayStartServer("a Hattera server");
  const url = `http://127.0.0.1:${port}`;
  // Native browser daemons use UNIX sockets; a macOS temp home can exceed
  // their path limit. This is still an owned, randomly named fixture only.
  const dataDir = mkdtempSync(join(browser && process.platform !== "win32" ? "/tmp" : tmpdir(), "openmausbot-verify-data-"));
  const fixtureTemp = join(dataDir, "tmp");
  const fixtureDumpPath = join(dataDir, "fake-claude-dump.json");
  mkdirSync(fixtureTemp, { recursive: true });
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidenceDir, { recursive: true });
  const logPath = join(evidenceDir, `server-${Date.now()}-${process.pid}.log`);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    ...(boatFixtureApi ? { box: { token: "box_verification_fixture" } } : {}),
    // With several engines ready and no saved choice, new bots wait for the
    // person to choose (P1-10: no engine wins by its name). A fixture with
    // extra engines saves its default the way a person would: the fake Claude.
    ...(extraProviders.length ? { defaultModelSelection: { instanceId: "claude", model: STATIC_CLAUDE_MODELS.default } } : {}),
    ...(features.routingSpine ? { features: { routingSpine: true, ...(features.enforcementAutoCheck === false ? { enforcementAutoCheck: false } : {}) } } : {}),
    instances: {
      ...(extraProviders.includes("codex") ? { codex: {
        driver: "codex", displayName: "Verification Codex", config: { cli: fileURLToPath(new URL("../server/testing/fake-codex-app-server.ts", import.meta.url)) },
      } } : {}),
      ...(extraProviders.includes("cline") ? { cline: {
        driver: "clineAgent", displayName: "Verification Cline",
        config: { cli: fileURLToPath(new URL("../server/testing/fake-acp-cli.ts", import.meta.url)) },
        environment: { CLINE_PROVIDER: "openai-compatible", CLINE_MODEL: "fixture-model", CLINE_API_KEY: "fixture-only",
          FAKE_ACP_DUMP: join(dataDir, "cline-launch.json") },
      } } : {}),
      ...(extraProviders.includes("opencode") ? { opencodeGo: {
        driver: "opencodeGo", displayName: "OpenCode (test provider)",
        config: { cli: fileURLToPath(new URL("../server/testing/fake-acp-cli.ts", import.meta.url)) },
        environment: {
          FAKE_ACP_MODELS: "fixture/opencode",
          FAKE_ACP_TEXT_REPLY: "hello from fake OpenCode",
          FAKE_ACP_DUMP: join(dataDir, "opencode-launch.json"),
        },
      } } : {}),
      ...(extraProviders.includes("qwen") ? { qwen: {
        driver: "qwenAgent", displayName: "Qwen (unconfigured test provider)",
        config: { cli: fileURLToPath(new URL("../server/testing/fake-acp-cli.ts", import.meta.url)) },
      } } : {}),
      ...(extraProviders.includes("grok") ? { grok: { driver: "grokAgent", displayName: "Verification Grok" } } : {}),
      ...(extraProviders.includes("kimi") ? { kimi: { driver: "kimiAgent", displayName: "Verification Kimi" } } : {}),
      ...(extraProviders.includes("droid") ? { droid: { driver: "droidAgent", displayName: "Verification Droid" } } : {}),
      ...(extraProviders.includes("gemini") ? { gemini: { driver: "geminiAgent", displayName: "Verification Gemini" } } : {}),
      ...(extraProviders.includes("grok-api") ? { grokApi: { driver: "grok", displayName: "Verification Grok API" } } : {}),
      ...(extraProviders.includes("antigravity") ? { antigravity: { driver: "antigravityAgent", displayName: "Verification Antigravity" } } : {}),
      claude: {
        driver: "claudeAgent",
        displayName: "Verification fixture",
        config: { cli: FAKE_CLI },
        ...(room?.scripted ? { environment: { FAKE_CLAUDE_ROOM_PLAN: join(dataDir, "room-plan.json") } } : {}),
      },
    },
  }, null, 2));

  const log = openSync(logPath, "a", 0o600);
  const childEnv = verificationServerEnvironment(parentEnv, dataDir, port);
  // Opt-in live Local VM fixture: keep the temporary home and fake engine,
  // granting only the explicitly selected machine connection and static UI.
  if (localVm) Object.assign(childEnv, {
    OMB_EXTRA_PATH: [localVm.binDir, ...(process.platform === "win32" ? [join(childEnv.SYSTEMROOT || "C:\\Windows", "System32")] : [])].join(delimiter),
    CONTAINER_HOST: localVm.host,
    CONTAINER_SSHKEY: localVm.sshKey,
    OMB_STATIC_DIR: localVm.staticDir,
  });
  if (enterprise) Object.assign(childEnv, { OMB_ENTERPRISE_DIR: enterprise.dir, OMB_LICENSE_KEY: enterprise.licenseKey });
  if (browser) Object.assign(childEnv, {
    OMB_AGENT_BROWSER_PATH: browser.binaryPath,
    AGENT_BROWSER_EXECUTABLE_PATH: browser.executablePath,
  });
  if (boatFixtureApi) childEnv.OMB_BOX_API = boatFixtureApi;
  const serverArgs = verificationServerArgs(childEnv);
  // Release checks can use the built server instead of paying the source
  // TypeScript import cost. It still gets this fixture's isolated home/env.
  if (parentEnv.OMB_VERIFY_SERVER_ENTRY) serverArgs[serverArgs.length - 1] = resolve(parentEnv.OMB_VERIFY_SERVER_ENTRY);
  const child = spawn(process.execPath, serverArgs, {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", log, log],
  });
  closeSync(log);

  // Ready when it answers health, failed when it exits first: no clock of
  // our own, which only measured how loaded the machine was
  // (server/testing/server-ready.ts). The caller's signal (Ctrl-C, a test's
  // own budget) is what stops a server that never answers.
  try {
    await waitForServerReady(child, url, {
      name: "verification server",
      signal,
      output: () => `see ${logPath}`,
      accept: async (response) => response.ok && (await response.json() as { app?: string }).app === "openmausbot",
    });
  } catch (error) {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(dataDir);
    if (signal?.aborted) throw new ControlOmbError("verification launch cancelled");
    throw error;
  }

  // The first-run seed gives the starter a random friendly name from
  // server/names.ts, and that pool shares names with bots e2e suites plan
  // ("Quill" among them). A name-based assertion then reports the starter as
  // a phantom leaked bot and flakes (#1257). Pin the name so fixture state is
  // deterministic for every suite built on this launcher; identity remains
  // the honest comparison in tests either way.
  try {
    // Seeding is part of launch, not a one-second health probe: first-run
    // filesystem work can exceed a second on Windows, so it gets no clock of
    // its own either, only the caller's signal.
    const list = await fetch(`${url}/api/bots`, { headers: { origin: url }, signal });
    const body = list.ok ? await list.json() as { bots?: Array<{ id: string }> } : null;
    const seeded = body?.bots;
    if (!Array.isArray(seeded) || seeded.length !== 1) {
      throw new Error(`verification fixture did not seed exactly one starter bot; see ${logPath}`);
    }
    const rename = await fetch(`${url}/api/bots/${seeded[0].id}/profile`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ name: FIXTURE_STARTER_BOT_NAME }),
      signal,
    });
    if (!rename.ok) throw new Error(`verification starter rename failed (${rename.status}); see ${logPath}`);
  } catch (error) {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(dataDir);
    throw error;
  }

  let closed = false;
  return {
    info: { url, pid: child.pid!, dataDir, logPath },
    fixtureDumpPath,
    child,
    async close() {
      if (closed) return;
      closed = true;
      await waitForExit(child, { signal: "SIGTERM" });
      await removeTempDir(dataDir);
    },
  };
}

export function controlResultSucceeded(command: string, result: unknown): boolean {
  if (command === "doctor") return (result as { ok?: unknown })?.ok === true;
  if (command === "wait") return (result as { status?: unknown })?.status === "settled";
  if (command === "ui") return (result as { ok?: unknown })?.ok !== false;
  return true;
}

/** pnpm swallows Ctrl-C; a launcher that owns processes must get the signal itself. */
function requireForegroundTerminal(command: string): void {
  if (["control:hattera", "control:omb"].includes(process.env.npm_lifecycle_event ?? "")) {
    throw new ControlOmbError(
      `${command} must own the terminal directly so Ctrl-C can clean up its children`,
      `run \`node --experimental-strip-types scripts/control-hattera.ts ${command}\``,
    );
  }
}

async function main() {
  const command = process.argv[2] ?? "help";
  if (command === "ui" && process.argv[3] === "launch") {
    requireForegroundTerminal("ui launch");
    await launchUi(process.argv.slice(4));
    return;
  }
  if (command === "launch") {
    const options = parseLaunchOptions(process.argv.slice(3));
    requireForegroundTerminal("launch");
    const startup = new AbortController();
    const cancelStartup = () => startup.abort();
    process.once("SIGINT", cancelStartup);
    process.once("SIGTERM", cancelStartup);
    let session: VerificationServer;
    try {
      session = await launchVerificationServer(process.env, startup.signal, undefined, undefined, undefined, undefined,
        options.engines, undefined, { routingSpine: options.routingSpine });
    } finally {
      process.removeListener("SIGINT", cancelStartup);
      process.removeListener("SIGTERM", cancelStartup);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...session.info, routingSpine: options.routingSpine, engines: ["claude", ...options.engines] }, null, 2)}\n`);
    await new Promise<void>((resolve) => {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        void session.close().finally(resolve);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      session.child.once("close", () => {
        if (!stopping) {
          stopping = true;
          process.exitCode = 1;
          process.stderr.write(`${JSON.stringify({
            ok: false,
            error: `verification server exited unexpectedly; see ${session.info.logPath}`,
          }, null, 2)}\n`);
          void removeTempDir(session.info.dataDir).finally(resolve);
        }
      });
    });
    return;
  }
  const result = await runControlOmb(process.argv.slice(2));
  process.stdout.write(typeof result === "string" ? `${result}\n` : `${JSON.stringify(result, null, 2)}\n`);
  if (!controlResultSucceeded(command, result)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const failure = error instanceof ControlOmbError
      ? { ok: false, error: error.message, ...(error.hint ? { hint: error.hint } : {}) }
      : { ok: false, error: error instanceof Error ? error.message : String(error) };
    process.stderr.write(`${JSON.stringify(failure, null, 2)}\n`);
    process.exitCode = 1;
  });
}
