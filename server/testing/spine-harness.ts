// The real harness with the routing spine on and fake engines, for the
// routing e2e suites (P1-16, P1-17). The same moves as delegate.e2e.test.ts:
// a gated fake Claude holds every turn until the test writes
// <gates>/<thread>.gate and dumps its launch under that thread id; tool calls
// go through the agents proxy a live turn's engine was given; runs and
// ledgers are read straight from hattera.db, read-only.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";

import { removeTempDir, waitForExit } from "./cleanup.ts";
import { runEnforcementChecks } from "./enforcement-checks.ts";
import { STATIC_CLAUDE_MODELS } from "../drivers/claude.ts";
import { installFakeSecurity, pathWithFakeSecurity } from "./fake-security.ts";
import { placeEveryModel } from "./pool-admission.ts";
import type { PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { freePortBlock } from "./ports.ts";
import { handoffArgs } from "./handoff-args.ts";
import { waitForServerReady } from "./server-ready.ts";
import { assertMayStartServer } from "../../scripts/testing/may-start-servers.mjs";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SERVER_DIR, "..");
export const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
export const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");

export interface SpineHarness {
  /** The server's process id. */
  pid: number;
  home: string;
  gates: string;
  api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  /** Let a held turn on the gated engine finish. */
  release(key: string): void;
  dumpOf(key: string): { pid?: number; argv?: string[]; mcpConfig?: any } | undefined;
  proxyCall(threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  createBot(name: string, instanceId: string, model: string): Promise<{ id: string; threadId: string; name: string }>;
  botState(botId: string): Promise<any>;
  taskOf(botId: string, threadId: string): Promise<any>;
  messages(threadId: string): Promise<any[]>;
  /** Send the lead a message and hold its turn open on the gated engine. */
  holdLead(lead: { id: string; threadId: string }, text: string): Promise<void>;
  pool(): Promise<any>;
  /** The models of an account that Hattera may run now, as the pool lists
   * them. Throws when there is none, so a fixture never goes on without.
   * An older version is left out: it stands behind its newer one and is no
   * pick while that one can run. */
  usableModels(instanceId?: string): Promise<PoolEntry[]>;
  /** Rows of hattera.db, read-only. */
  query(sql: string, ...values: (string | number)[]): any[];
  /** Calls the server made to the fake macOS `security` first on its PATH
   * (always empty off macOS). A test copy never reads the keychain. */
  securityCalls(): string[];
  /** Ends the server with `signal`, as a crash (SIGKILL) or an update would,
   * and starts it again on the same data and port. `between` runs while it is
   * down. */
  restart(signal: NodeJS.Signals, between?: () => void): Promise<void>;
  /** The last lines of the server's log, for a test that fails. */
  output(): string;
  /** Stops the server; throws if it ever ran `security`. `left` looks at the
   * data folder the stopped server leaves, before it is removed. */
  stop(left?: (data: string) => void): Promise<void>;
}

/** Start the server with `instances` beside the gated fake Claude (id
 * `gated`). `instances(home)` runs before the config is written, for files
 * an instance reads; `prepare(data)` runs before that with the data folder,
 * for files the server finds at boot. Resolves once `seededInstances` have
 * entries in the pool.
 * `threads` and `features` add to the config's; `gateByBot` keys each
 * launch's gate and dump by `<thread>.<bot>`, so two bots' turns in one
 * thread are held and read apart. `env` adds to the server's environment.
 * A launch's replies are scripted by writing <gates>/<key>.replies.json
 * (a FAKE_CLAUDE_REPLIES array) before it starts. */
export async function startSpineHarness(options: {
  prefix: string;
  instances: (home: string) => Record<string, unknown>;
  seededInstances: number;
  threads?: Record<string, unknown>;
  features?: Record<string, unknown>;
  gateByBot?: boolean;
  /** The gated engine lists its models itself, each as an exact id, as a
   * current CLI does: a review needs two models its engine tells apart. */
  listsExactModels?: boolean;
  env?: Record<string, string>;
  /** Runs with the data folder before the server starts, for files it
   * finds at boot (a hattera.db made to fail the spine's start, say, or a
   * project registered through the store). Awaited when it is async. */
  prepare?: (data: string) => void | Promise<void>;
  /** Instances the per-call enforcement check runs on once the pool is
   * seeded, each expected to pass; default every Claude instance, `gated`
   * included, or none when `features` turns the spine off (the check is the
   * spine's and answers 409 without it). Automatic checks are off, so
   * nothing else is checked. So are automatic sign-in checks
   * (features.authAutoCheck), unless `features` turns them on: no check
   * turn lands on a fake engine a test drives. */
  enforcementChecks?: readonly string[];
  /** More top-level config.json sections, such as `memory`. */
  config?: Record<string, unknown>;
}): Promise<SpineHarness> {
  assertMayStartServer("a Hattera server");
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_ACP, 0o755);
  const home = mkdtempSync(join(tmpdir(), options.prefix));
  const gates = join(home, "gates");
  const data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });
  mkdirSync(gates, { recursive: true });
  await options.prepare?.(data);
  const gated = join(home, "gated-claude.mjs");
  writeFileSync(gated, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { PassThrough } from "node:stream";',
    'const at = process.argv.indexOf("--mcp-config");',
    "let thread = null;",
    "let bot = null;",
    "if (at >= 0) {",
    "  try {",
    '    const servers = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers ?? {};',
    "    for (const server of Object.values(servers)) {",
    "      thread ??= server?.env?.OMB_THREAD_ID ?? null;",
    "      bot ??= server?.env?.OMB_BOT_ID ?? null;",
    "    }",
    "  } catch {}",
    "}",
    `if (${options.gateByBot === true} && thread && bot) thread = thread + "." + bot;`,
    // <gates>/<key>.replies.json, when the test wrote one: the launch's
    // scripted replies (FAKE_CLAUDE_REPLIES), read before the fake loads.
    `try { process.env.FAKE_CLAUDE_REPLIES = readFileSync(join(${JSON.stringify(gates)}, (thread ?? "peer") + ".replies.json"), "utf8"); } catch {}`,
    ...(options.listsExactModels ? [`process.env.FAKE_CLAUDE_MODELS = ${JSON.stringify(JSON.stringify(STATIC_CLAUDE_MODELS.options.map(({ id, label }) => ({ value: id, resolvedModel: id, displayName: label }))))};`] : []),
    "const relay = new PassThrough();",
    "const real = process.stdin;",
    'Object.defineProperty(process, "stdin", { value: relay, configurable: true });',
    "let decided = false;",
    'let held = "";',
    'real.on("data", (chunk) => {',
    "  if (decided) { relay.write(chunk); return; }",
    "  held += chunk;",
    '  const nl = held.indexOf("\\n");',
    "  if (nl === -1) return;",
    '  const key = thread ?? "peer";',
    `  process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(gates)}, key + ".gate");`,
    `  process.env.FAKE_CLAUDE_DUMP = join(${JSON.stringify(gates)}, key + ".json");`,
    `  process.env.FAKE_CLAUDE_PROMPTS = join(${JSON.stringify(gates)}, key + ".prompts.jsonl");`,
    "  decided = true;",
    "  relay.write(held);",
    '  held = "";',
    "});",
    'real.on("end", () => relay.end());',
    'process.env.FAKE_CLAUDE_MODE = "slow";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});`,
  ].join("\n"), { mode: 0o700 });
  const instances: Record<string, { driver?: string }> = { gated: { driver: "claudeAgent", displayName: "Gated fixture", config: { cli: gated } }, ...options.instances(home) } as Record<string, { driver?: string }>;
  writeFileSync(join(data, "config.json"), JSON.stringify({
    ...options.config,
    threads: { maxConcurrentPerBot: 2, ...options.threads },
    features: { routingSpine: true, enforcementAutoCheck: false, authAutoCheck: false, ...options.features },
    instances,
  }));
  // The server is a test copy by its temporary HOME (server/test-copy.ts) and
  // never reads the macOS keychain; a fake `security` first on its PATH
  // catches it if it does, and stop() fails the suite.
  const fakeSecurity = installFakeSecurity(home);
  const path = pathWithFakeSecurity(fakeSecurity, process.env.PATH);
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  let stderr = "";
  const start = (): ChildProcess => {
    const started = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: ROOT,
      env: {
        ...(path ? { PATH: path } : {}),
        HOME: home,
        USERPROFILE: home,
        OMB_PORT: String(port),
        OMB_WEBHOOK_PORT: String(port + 1),
        OMB_LOOPBACK_TRUST: "owner",
        OMB_TEST_HARNESS: "1",
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    started.stderr!.on("data", (chunk) => (stderr += chunk));
    return started;
  };
  let child = start();

  const api: SpineHarness["api"] = async (method, path, body, headers = {}) => {
    const response = await fetch(`${base}${path}`, body
      ? { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
      : { method, headers });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const dumpOf: SpineHarness["dumpOf"] = (key) => {
    try {
      return JSON.parse(readFileSync(join(gates, `${key}.json`), "utf8"));
    } catch {
      return undefined;
    }
  };
  // A plain wait, not expect.poll: suites reach the helpers below from
  // beforeAll, where vitest refuses expect.poll ("must be called inside a
  // test") and skips the whole file.
  const waitUntil = async (what: string, ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 15_000;
    while (!(await ready())) {
      if (Date.now() > deadline) throw new Error(`Timed out after 15 s waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const liveToken = (threadId: string) =>
    waitUntil(`a live turn on thread ${threadId}`, () => Boolean(dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN));
  const proxyCall: SpineHarness["proxyCall"] = async (threadId, name, args) => {
    await liveToken(threadId);
    const server = dumpOf(threadId)!.mcpConfig.mcpServers.agents;
    const proxy = spawn(server.command, server.args, { cwd: ROOT, env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: proxy.stdout });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<any>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Mounted proxy ${name} timed out`)), 15_000);
        lines.on("line", (line) => {
          try {
            const response = JSON.parse(line);
            if (response.error) { reject(new Error(JSON.stringify(response.error))); return; }
            if (response.id === 1) {
              proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
              proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: handoffArgs(name, args) } }) + "\n");
            }
            if (response.id === 2) resolve(response.result);
          } catch { reject(new Error("Mounted proxy returned malformed JSON")); }
        });
        proxy.once("error", reject);
        proxy.once("exit", (code, signal) => reject(new Error(`Mounted proxy exited before replying: ${signal ?? code}`)));
        proxy.stdin.on("error", reject);
        proxy.stderr.resume();
        proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "spine-fixture", version: "1" } } }) + "\n");
      });
      return { text: String(result?.content?.[0]?.text ?? ""), isError: result?.isError === true };
    } finally {
      clearTimeout(timer);
      lines.close();
      proxy.stdin.destroy();
      await waitForExit(proxy, { signal: "SIGTERM" });
    }
  };
  const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
  const botState = async (botId: string) => (await bots()).find((bot) => bot.id === botId);
  const harness: SpineHarness = {
    pid: child.pid!,
    home,
    gates,
    api,
    release: (key) => writeFileSync(join(gates, `${key}.gate`), "finish"),
    dumpOf,
    proxyCall,
    async createBot(name, instanceId, model) {
      const created = (await api("POST", "/api/bots", {})).body.bot;
      const patched = await api("PATCH", `/api/bots/${created.id}`, { name, notifications: true, modelSelection: { instanceId, model } });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      return patched.body.bot as { id: string; threadId: string; name: string };
    },
    botState,
    taskOf: async (botId, threadId) => (await botState(botId))?.tasks.find((task: any) => task.threadId === threadId),
    messages: async (threadId) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[],
    async holdLead(lead, text) {
      await waitUntil(`bot ${lead.id} to go idle`, async () => !(await botState(lead.id))?.busy);
      rmSync(join(gates, `${lead.threadId}.gate`), { force: true });
      rmSync(join(gates, `${lead.threadId}.json`), { force: true });
      const sent = await api("POST", `/api/bots/${lead.id}/messages`, { text, threadId: lead.threadId });
      expect(sent.status).toBe(202);
      await liveToken(lead.threadId);
    },
    pool: async () => (await api("GET", "/api/routing/pool")).body,
    async usableModels(instanceId = "gated") {
      const { entries } = await harness.pool() as PoolResponse;
      const usable = entries.filter((entry) => entry.instanceId === instanceId && entry.usable && entry.olderThan === null);
      if (!usable.length) throw new Error(`no model of ${instanceId} may run: ${JSON.stringify(entries.map((entry) => [entry.instanceId, entry.model, entry.whyNot]))}`);
      return usable;
    },
    query(sql, ...values) {
      const db = new DatabaseSync(join(data, "hattera.db"), { readOnly: true });
      try {
        return db.prepare(sql).all(...values) as any[];
      } finally {
        db.close();
      }
    },
    output: () => stderr.split("\n").slice(-30).join("\n"),
    securityCalls: () => fakeSecurity?.calls() ?? [],
    async restart(signal, between) {
      await waitForExit(child, { signal });
      between?.();
      child = start();
      await waitForServerReady(child, base, { output: () => stderr });
    },
    async stop(left) {
      await waitForExit(child, { signal: "SIGTERM" });
      try {
        left?.(data);
        fakeSecurity?.assertNeverCalled("The spine-harness server");
      } finally {
        await removeTempDir(home);
      }
    },
  };

  try {
    await waitForServerReady(child, base, { output: () => stderr });
    const seeded = Date.now() + 30_000;
    while (new Set(((await harness.pool()).entries ?? []).filter((entry: any) => entry.available).map((entry: any) => entry.instanceId)).size < options.seededInstances) {
      if (Date.now() > seeded) throw new Error(`the pool never held ${options.seededInstances} engines: ${JSON.stringify(await harness.pool())}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // The owner's yes to each account that needs one, and their levels.
    if (options.seededInstances > 0) await placeEveryModel(base);
    const checked = options.enforcementChecks ?? (options.features?.routingSpine === false
      ? []
      : Object.entries(instances).filter(([, instance]) => instance.driver === "claudeAgent").map(([id]) => id));
    const details: Record<string, string> = {};
    const verdicts = await runEnforcementChecks(base, checked, details);
    for (const id of checked) expect(verdicts[id], `the permission check of ${id} (${details[id]})`).toBe("pass");
  } catch (error) {
    // The caller never gets the harness, so its afterAll cannot stop it.
    await harness.stop();
    throw error;
  }
  return harness;
}
