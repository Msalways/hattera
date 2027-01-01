// P1-08 acceptance, end to end: the `delegate` tool on the real harness with
// the routing spine on and fake engines.
//
// Every claim goes through the provider-mounted agents proxy of a live turn,
// the way an engine's own tool call does. Turns on the gated fake Claude are
// held open until the test writes their gate, so "two runs in flight" is
// observed, not raced. Runs are read straight from hattera.db (read-only).
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { runEnforcementChecks } from "../testing/enforcement-checks.ts";
import { placeEveryModel } from "../testing/pool-admission.ts";
import { freePortBlock } from "../testing/ports.ts";
import { handoffArgs } from "../testing/handoff-args.ts";
import { menuNames } from "../testing/menu-names.ts";
import type { PoolResponse } from "../../shared/routing.ts";
import { candidateId, leadLabel } from "./lead-routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const OPENCODE_MODELS = ["fixture/alpha-free", "fixture/beta-free"];

let child: ChildProcess;
let home = "";
let gates = "";
let base = "";
let stderr = "";
let authFile = "";
let acpDump = "";

const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const release = (key: string) => writeFileSync(join(gates, `${key}.gate`), "finish");
const dumpOf = (key: string): { argv?: string[]; mcpConfig?: any } | undefined => {
  try {
    return JSON.parse(readFileSync(join(gates, `${key}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const promptsOf = (key: string): string[] => {
  try {
    return readFileSync(join(gates, `${key}.prompts.jsonl`), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.stringify(JSON.parse(line)));
  } catch {
    return [];
  }
};
const liveToken = async (threadId: string): Promise<Record<string, string>> => {
  await expect.poll(() => dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 15_000 }).toBeTruthy();
  return { authorization: `Bearer ${dumpOf(threadId)!.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}` };
};
/** Call a tool through the agents proxy a live turn's engine was given. */
const proxyCall = async (threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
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
      proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "delegate-fixture", version: "1" } } }) + "\n");
    });
    return { text: String(result?.content?.[0]?.text ?? ""), isError: result?.isError === true };
  } finally {
    clearTimeout(timer);
    lines.close();
    proxy.stdin.destroy();
    await waitForExit(proxy, { signal: "SIGTERM" });
  }
};
/** Every tool a bot can reach: listed from the start, or in the menu. */
const toolNames = async (threadId: string): Promise<string[]> => {
  await liveToken(threadId);
  const server = dumpOf(threadId)!.mcpConfig.mcpServers.agents;
  const proxy = spawn(server.command, server.args, { cwd: ROOT, env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: proxy.stdout });
  try {
    return await new Promise<string[]>((resolve, reject) => {
      lines.on("line", (line) => {
        const response = JSON.parse(line);
        if (response.id === 1) proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        if (response.id === 2) resolve(response.result.tools.flatMap((tool: { name: string; description: string }) => (tool.name === "more_tools" ? menuNames(tool.description) : [tool.name])));
      });
      proxy.once("exit", (code) => reject(new Error(`proxy exited ${code}`)));
      proxy.stderr.resume();
      proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "delegate-fixture", version: "1" } } }) + "\n");
    });
  } finally {
    lines.close();
    proxy.stdin.destroy();
    await waitForExit(proxy, { signal: "SIGTERM" });
  }
};

const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
const botState = async (botId: string) => (await bots()).find((bot) => bot.id === botId);
const taskOf = async (botId: string, threadId: string) => (await botState(botId))?.tasks.find((task: any) => task.threadId === threadId);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const createBot = async (name: string, instanceId: string, model: string) => {
  const created = (await api("POST", "/api/bots", {})).body.bot;
  const patched = await api("PATCH", `/api/bots/${created.id}`, { name, notifications: true, modelSelection: { instanceId, model } });
  expect(patched.status).toBe(200);
  return patched.body.bot as { id: string; threadId: string; name: string };
};
/** Hold a turn open on the lead's own thread; its proxy is the lead's tools.
 * The lead here is a plain bot, so model routing picks its conversation's
 * model (A6): the owner pins it to the bot's gated model first, the way a
 * person switches one conversation's model. */
const holdLead = async (lead: { id: string; threadId: string }, text: string) => {
  await expect.poll(async () => Boolean((await botState(lead.id))?.busy), { timeout: 15_000 }).toBe(false);
  const task = (await botState(lead.id))?.tasks?.find((candidate: any) => candidate.threadId === lead.threadId);
  if (task?.modelRouting === "pending") {
    const pinned = await api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: (await botState(lead.id)).modelSelection, resetApprovalToAsk: true });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
  }
  rmSync(join(gates, `${lead.threadId}.gate`), { force: true });
  rmSync(join(gates, `${lead.threadId}.json`), { force: true });
  // Typed in the app: a change asked for by a script is checked first.
  const sent = await api("POST", `/api/bots/${lead.id}/messages`, { text, threadId: lead.threadId }, { origin: base });
  expect(sent.status).toBe(202);
  await liveToken(lead.threadId);
};
const pool = async (): Promise<PoolResponse> => (await api("GET", "/api/routing/pool")).body;
const runsOf = (botId: string): any[] => {
  const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT * FROM runs WHERE bot_id = ? ORDER BY created_at, id").all(botId) as any[]).map((row) => ({
      ...row,
      requested: JSON.parse(row.requested_json),
      result: row.result_json ? JSON.parse(row.result_json) : null,
    }));
  } finally {
    db.close();
  }
};
const idsIn = (text: string) => ({
  threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "",
  runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "",
});
const brief = (goal: string) => ({ goal, scope_in: "the files named", scope_out: "everything else", files: ["src/a.ts"], done_check: "pnpm test passes" });

/** Starts the server on the test's data, at first and again after a stop. */
const startServer = async () => {
  const port = Number(new URL(base).port);
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_LOOPBACK_TRUST: "owner",
      OMB_TEST_HARNESS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  chmodSync(FAKE_ACP, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-delegate-"));
  gates = join(home, "gates");
  authFile = join(home, "flaky-auth");
  acpDump = join(home, "acp-dump.json");
  const data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });
  mkdirSync(gates, { recursive: true });
  writeFileSync(authFile, "in");
  // The gated Claude of thread-aware-bots.e2e.test.ts: every turn holds until
  // <gates>/<key>.gate exists and dumps its launch under <key>, the key
  // being the agents server's thread id.
  const gated = join(home, "gated-claude.mjs");
  writeFileSync(gated, [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { PassThrough } from "node:stream";',
    'const at = process.argv.indexOf("--mcp-config");',
    "let thread = null;",
    "if (at >= 0) {",
    "  try {",
    '    const servers = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers ?? {};',
    "    for (const server of Object.values(servers)) thread ??= server?.env?.OMB_THREAD_ID ?? null;",
    "  } catch {}",
    "}",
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
    // <gates>/<key>.no-tools: the turn holds before its first tool call.
    `const quiet = existsSync(join(${JSON.stringify(gates)}, (thread ?? "peer") + ".no-tools"));`,
    `if (quiet) process.env.FAKE_CLAUDE_FINISH_GATE = join(${JSON.stringify(gates)}, thread + ".gate");`,
    'process.env.FAKE_CLAUDE_MODE = quiet ? "hang" : "slow";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});`,
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    threads: { maxConcurrentPerBot: 2 },
    features: { routingSpine: true, enforcementAutoCheck: false, authAutoCheck: false },
    instances: {
      gated: { driver: "claudeAgent", displayName: "Gated fixture", environment: { FAKE_CLAUDE_TEXT_ROUTES: join(home, "text-routes.json") }, config: { cli: gated } },
      opencode: { driver: "opencodeGo", displayName: "No-login fixture", environment: { FAKE_ACP_MODELS: OPENCODE_MODELS.join(","), FAKE_ACP_DUMP: acpDump }, config: { cli: FAKE_ACP } },
      // signed in until the test writes "out" to authFile
      flaky: { driver: "claudeAgent", displayName: "Flaky fixture", environment: { FAKE_CLAUDE_AUTH_FILE: authFile, FAKE_CLAUDE_TEXT_ROUTES: join(home, "text-routes.json") }, config: { cli: FAKE_CLAUDE } },
    },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  await startServer();
  // Every engine's models are in the pool before anything is delegated.
  const seeded = Date.now() + 30_000;
  while (new Set(((await pool()).entries ?? []).filter((entry) => entry.available).map((entry) => entry.instanceId)).size < 3) {
    if (Date.now() > seeded) throw new Error(`the pool never held all three engines: ${JSON.stringify(await pool())}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // The owner's levels: the no-login engine's models are for easy work, the
  // other engines' for normal.
  await placeEveryModel(base, { level: (entry) => (entry.instanceId === "opencode" ? "easy" : "normal") });
  // Writer roles go only to engines that passed the permission check.
  expect(await runEnforcementChecks(base, ["gated", "flaky"])).toEqual({ gated: "pass", flaky: "pass" });
}, 60_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

posixOnly("delegate (P1-08)", () => {
  it("opens a fresh thread per run on the chosen in-pool model; two runs on one worker run together; submit_result returns a short result", async () => {
    // Current versions: an older one stands behind its newer one and is no pick while that can run.
    const gatedModels = (await pool()).entries.filter((entry) => entry.instanceId === "gated" && entry.olderThan === null).map((entry) => entry.model);
    const [home0, modelA, modelB] = gatedModels;
    const lead = await createBot("Lead", "gated", home0!);
    const worker = await createBot("Worker", "gated", home0!);
    await holdLead(lead, "Split the feature in two.");
    expect(await toolNames(lead.threadId)).toContain("delegate");

    const first = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Slice A", brief: brief("Build slice A."), selection: { instance_id: "gated", model: modelA }, reason: "slice A is small" });
    expect(first.isError, first.text).toBe(false);
    const second = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Slice B", brief: brief(`Build slice B. ${"Detail. ".repeat(300)}`), selection: { instance_id: "gated", model: modelB } });
    expect(second.isError, second.text).toBe(false);
    const a = idsIn(first.text);
    const b = idsIn(second.text);
    expect(a.threadId && b.threadId && a.threadId !== b.threadId).toBeTruthy();

    // Two runs, frozen on their own selections, each owning its own thread.
    const queued = runsOf(worker.id);
    expect(queued.map((run) => [run.id, run.thread_id, run.requested.model, run.kind, run.selection_source, run.status])).toEqual([
      [a.runId, a.threadId, modelA, "delegation", "lead", "queued"],
      [b.runId, b.threadId, modelB, "delegation", "lead", "queued"],
    ]);
    expect((await taskOf(worker.id, a.threadId))?.modelSelection).toMatchObject({ instanceId: "gated", model: modelA });
    expect((await taskOf(worker.id, b.threadId))?.modelSelection).toMatchObject({ instanceId: "gated", model: modelB });

    // Selection outside the pool: refused with in-pool alternatives.
    const outside = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Slice C", brief: brief("Build C."), selection: { instance_id: "gated", model: "no-such-model" } });
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain("not in the model pool");
    const alternatives = outside.text.split("\n").filter((line) => line.startsWith("- "));
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.length).toBeLessThanOrEqual(5);
    // A teammate that serves no role needs a role to route by, or a selection (P1-14).
    expect((await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Slice D", brief: brief("Build D.") })).text).toContain("This teammate serves no routing role: give role");
    expect(runsOf(worker.id)).toHaveLength(2);

    // The lead's turn ends: both runs start, on one worker, at the same time.
    release(lead.threadId);
    await expect.poll(async () => [(await taskOf(worker.id, a.threadId))?.busy, (await taskOf(worker.id, b.threadId))?.busy], { timeout: 20_000 }).toEqual([true, true]);
    expect(runsOf(worker.id).map((run) => run.status)).toEqual(["running", "running"]);
    // Each engine process was started on its run's model. Both processes
    // start together but write their dumps independently, and a run is busy
    // before its engine dumps its launch, so wait for each: B's can land after A's.
    await expect.poll(() => Boolean(dumpOf(a.threadId)?.argv && dumpOf(b.threadId)?.argv), { timeout: 15_000 }).toBe(true);
    const modelArg = (argv: string[] | undefined) => argv?.[argv.indexOf("--model") + 1];
    await expect.poll(() => [modelArg(dumpOf(a.threadId)?.argv), modelArg(dumpOf(b.threadId)?.argv)], { timeout: 15_000 }).toEqual([modelA, modelB]);

    // A worker sees only its own tools (run_helpers, submit_result, propose_checks and
    // run_checks, P2-22): it cannot delegate further.
    expect(await toolNames(a.threadId)).toEqual(["run_helpers", "submit_result", "propose_checks", "run_checks"]);
    await expect(proxyCall(a.threadId, "delegate", { bot_id: lead.id, title: "Deeper", brief: brief("x"), selection: { instance_id: "gated", model: modelA } })).rejects.toThrow("Unknown tool: delegate");
    const deeper = await api("POST", "/api/internal/delegate", { toBotId: lead.id, title: "Deeper", brief: { goal: "x", doneCheck: "y" }, selection: { instanceId: "gated", model: modelA } }, await liveToken(a.threadId));
    expect(deeper.status).toBe(403);

    const submitted = await proxyCall(a.threadId, "submit_result", { status: "done", summary: "Slice A is built and tested.", artifacts: ["src/a.ts"], open_questions: ["Should A log?"] });
    expect(submitted.isError, submitted.text).toBe(false);
    release(a.threadId);
    release(b.threadId);

    await expect.poll(() => runsOf(worker.id).map((run) => run.status), { timeout: 20_000 }).toEqual(["succeeded", "succeeded"]);
    const [runA, runB] = runsOf(worker.id);
    expect(runA).toMatchObject({ actual_model: modelA, actual_source: "engine_reported" });
    expect(runA.result).toMatchObject({ status: "done", summary: "Slice A is built and tested.", artifacts: ["src/a.ts"], openQuestions: ["Should A log?"] });
    // Ended without submit_result: unstructured, its last message cut to 1,500 characters.
    expect(runB.result.status).toBe("unstructured");
    expect(runB.result.summary.length).toBe(1500);

    // The lead gets the short result, stamped by the harness, in its thread
    // and in the turn that wakes it.
    const results = async () => (await messages(lead.threadId)).filter((message) => (message.text ?? "").startsWith("@Worker replied to the delegated task:"));
    await expect.poll(async () => (await results()).length, { timeout: 20_000 }).toBe(2);
    const reported = (await results()).find((message) => message.text.includes(a.runId))!.text as string;
    expect(reported).toContain(`model: ${leadLabel({ instanceId: "gated", model: modelA, variant: "" })} · its engine said which model ran`);
    expect(reported).not.toContain(modelA);
    expect(reported).toContain("status: done");
    expect(reported).toContain("Slice A is built and tested.");
    expect(reported.length).toBeLessThan(2500);
    await expect.poll(() => promptsOf(lead.threadId).some((prompt) => prompt.includes(a.runId)), { timeout: 20_000 }).toBe(true);
  }, 120_000);

  it("runs a no-login engine's model the worker never uses", async () => {
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const lead = await createBot("Lead two", "gated", gatedDefault);
    const worker = await createBot("Worker two", "gated", gatedDefault);
    await holdLead(lead, "Hand this to the cheap model.");
    const model = OPENCODE_MODELS[1]!;
    // Nothing judges this work, so a model for easy work is refused by name
    // too; the owner puts it in normal.
    const place = (level: string) => api("PATCH", "/api/routing/pool", { entries: [{ instanceId: "opencode", model, level }] });
    const refused = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Cheap slice", brief: brief("Rename a variable."), selection: { instance_id: "opencode", model } });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("nothing will judge this") });
    expect((await place("normal")).status).toBe(200);
    const sent = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Cheap slice", brief: brief("Rename a variable."), selection: { instance_id: "opencode", model } });
    expect(sent.isError, sent.text).toBe(false);
    expect((await place("easy")).status).toBe(200);
    const { threadId, runId } = idsIn(sent.text);
    release(lead.threadId);
    await expect.poll(() => runsOf(worker.id)[0]?.status, { timeout: 30_000 }).toBe("succeeded");
    const run = runsOf(worker.id)[0];
    expect(run).toMatchObject({ id: runId, thread_id: threadId });
    expect(run.requested).toMatchObject({ instanceId: "opencode", model });
    // The engine ran the prompt on that model.
    const prompts = readFileSync(`${acpDump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(prompts.at(-1)).toMatchObject({ model });
    expect((await taskOf(worker.id, threadId))?.modelSelection).toMatchObject({ instanceId: "opencode", model });
  }, 90_000);

  it("never heals a run's thread to the bot's model when its engine signs out; the run fails with class auth", async () => {
    const entries = (await pool()).entries;
    const gatedDefault = entries.find((entry) => entry.instanceId === "gated")!.model;
    const flakyModel = entries.find((entry) => entry.instanceId === "flaky")!.model;
    const lead = await createBot("Lead three", "gated", gatedDefault);
    const worker = await createBot("Worker three", "gated", gatedDefault);
    await holdLead(lead, "Use the flaky account.");
    const sent = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Flaky slice", brief: brief("Do it."), selection: { instance_id: "flaky", model: flakyModel } });
    expect(sent.isError, sent.text).toBe(false);
    const { threadId } = idsIn(sent.text);

    // The worker's engine signs out before its run starts.
    writeFileSync(authFile, "out");
    await expect.poll(async () => (await api("GET", "/api/routing/engines")).body.engines.find((engine: any) => engine.instanceId === "flaky")?.state, { timeout: 15_000 }).toBe("signed-out");
    release(lead.threadId);

    await expect.poll(() => runsOf(worker.id)[0]?.status, { timeout: 30_000 }).toBe("failed");
    expect(runsOf(worker.id)[0]).toMatchObject({ failure_class: "auth" });
    // The thread still holds the run's selection, and nothing said it moved.
    expect((await taskOf(worker.id, threadId))?.modelSelection).toMatchObject({ instanceId: "flaky", model: flakyModel });
    expect((await messages(threadId)).some((message) => /isn't available, so it now uses/.test(message.tool?.name ?? ""))).toBe(false);
    // The failure goes back to the lead.
    await expect.poll(async () => (await messages(lead.threadId)).some((message) => (message.text ?? message.tool?.name ?? "").includes("auth")), { timeout: 20_000 }).toBe(true);
  }, 90_000);
});

posixOnly("route_preview and routing by role or level (P1-14)", () => {
  const idOf = (instanceId: string, model: string) => candidateId({ instanceId, model, variant: "" });
  const [alpha, beta] = OPENCODE_MODELS as [string, string];

  it("run_helpers: a helper reads in the bot's folder and answers in the same call, its cost is on the chat, and what still works stops with the turn", async () => {
    const shop = join(home, "shop");
    mkdirSync(shop, { recursive: true });
    writeFileSync(join(shop, "price.ts"), "export const price = 4711;\n");
    // The first marker in a prompt picks the reply: what it was shown, then its question.
    writeFileSync(join(home, "text-routes.json"), JSON.stringify({
      "const price = 4711": '{"answer":"4711, in price.ts:1"}',
      "Where is the price set": '{"look":[{"search":"price"}]}',
      "Never to be answered": "__HANG__",
    }));
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const lead = await createBot("Helped lead", "gated", gatedDefault);
    expect((await api("PATCH", `/api/bots/${lead.id}`, { cwd: shop })).status).toBe(200);
    await holdLead(lead, "look around");
    expect(await toolNames(lead.threadId)).toContain("run_helpers");
    const said = await proxyCall(lead.threadId, "run_helpers", { tasks: [{ name: "price", question: "Where is the price set?", difficulty: "normal" }] });
    expect(said.isError, said.text).toBe(false);
    expect(said.text).toContain("4711, in price.ts:1");
    const boards = async () => (await api("GET", `/api/threads/${lead.threadId}/helpers`)).body.boards as any[];
    const [board] = await boards();
    expect(board.tasks[0]).toMatchObject({ name: "price", state: "done", looked: ['searched "price"'], level: "normal" });
    expect(board.tasks[0].tokens.input).toBeGreaterThan(0);
    await expect.poll(async () => (await taskOf(lead.id, lead.threadId))?.usage?.costUsd ?? 0).toBeGreaterThan(0);

    const waiting = proxyCall(lead.threadId, "run_helpers", { board: board.id, tasks: [{ name: "never", question: "Never to be answered", difficulty: "normal" }] }).catch(() => null);
    await expect.poll(async () => (await boards())[0].tasks.find((task: any) => task.name === "never")?.state, { timeout: 10_000 }).toBe("working");
    release(lead.threadId);
    await expect.poll(async () => (await boards())[0].tasks.find((task: any) => task.name === "never")?.state, { timeout: 15_000 }).toBe("stopped");
    await waiting;
    expect((await api("GET", "/api/threads/no-such-thread/helpers")).status).toBe(404);
  }, 60_000);

  it("offers in-pool models nobody uses: route_preview lists them, propose_model and the team-setup catalog accept them, a removed one is refused", async () => {
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const chief = await createBot("Chief four", "gated", gatedDefault);
    expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
    const worker = await createBot("Worker four", "gated", gatedDefault);
    await holdLead(chief, "Plan the team and route the work.");
    const token = await liveToken(chief.threadId);
    expect(await toolNames(chief.threadId)).toEqual(expect.arrayContaining(["delegate", "route_preview"]));

    // No bot or thread uses alpha, yet it is a candidate (easy, below the
    // work's level). The designer reads code, so any engine may
    // serve it; the builder writes, and the no-login engine's enforcement is
    // unknown, so it is left out for the builder (P2-23).
    const preview = await proxyCall(chief.threadId, "route_preview", { candidates: true, role: "designer" });
    expect(preview.isError, preview.text).toBe(false);
    expect(preview.text).toContain(idOf("opencode", alpha));
    expect(preview.text).toContain(idOf("opencode", beta));
    expect(preview.text).toMatch(/^Role designer, normal work\. Candidates, first choice first/);
    for (const brand of ["opencode", "gated", "fixture/", gatedDefault]) expect(preview.text).not.toContain(brand);
    expect(preview.text.length).toBeLessThan(2_000);
    const builderPreview = await proxyCall(chief.threadId, "route_preview", { candidates: true, role: "builder" });
    expect(builderPreview.text).not.toContain(idOf("opencode", alpha));
    expect(builderPreview.text).toMatch(/Excluded: .*2 no-enforcement/);

    // propose_model: an in-pool model no bot uses is accepted.
    const propose = (model: string) => api("POST", "/api/internal/model-requests", {
      fromBotId: chief.id, fromThreadId: chief.threadId, forBotId: worker.id, modelSelection: { instanceId: "opencode", model }, reason: "cheap work",
    }, token);
    const accepted = await propose(alpha);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);

    // The team-setup catalog lists every in-pool model of each ready engine.
    const catalog = await api("GET", "/api/internal/team-setup-catalog", undefined, token);
    expect(catalog.status).toBe(200);
    const opencode = catalog.body.instances.find((instance: any) => instance.instanceId === "opencode");
    expect(opencode).toMatchObject({ modelsChosen: true });
    expect(opencode.models.options.map((option: any) => option.id).sort()).toEqual([...OPENCODE_MODELS].sort());

    // The owner removes beta: it is refused, and leaves the catalog.
    const removed = await api("PATCH", "/api/routing/pool", { entries: [{ instanceId: "opencode", model: beta, status: "removed_by_owner" }] });
    expect(removed.status).toBe(200);
    const refused = await propose(beta);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("the owner removed it from the model pool");
    const after = (await api("GET", "/api/internal/team-setup-catalog", undefined, token)).body.instances.find((instance: any) => instance.instanceId === "opencode");
    expect(after.models.options.map((option: any) => option.id)).toEqual([alpha]);
    expect((await api("PATCH", "/api/routing/pool", { entries: [{ instanceId: "opencode", model: beta, status: "in_pool" }] })).status).toBe(200);
    release(chief.threadId);
  }, 90_000);

  it("delegate with no selection takes the router's top candidate and records router_top; easy work that nothing will judge starts at normal; another pick needs a reason", async () => {
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const lead = await createBot("Lead five", "gated", gatedDefault);
    const worker = await createBot("Worker five", "gated", gatedDefault);
    await holdLead(lead, "Route three slices.");

    // The designer reads code, so the no-login engine may serve it (P2-23).
    const preview = await proxyCall(lead.threadId, "route_preview", { candidates: true, bot_id: worker.id, role: "designer" });
    const topId = /^1 ([0-9a-z]{5}) /m.exec(preview.text)?.[1];
    expect(topId, preview.text).toBeTruthy();

    const routed = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "designer", title: "Top pick", brief: brief("Design the top slice.") });
    expect(routed.isError, routed.text).toBe(false);
    const [top] = runsOf(worker.id);
    expect(top).toMatchObject({ selection_source: "router_top", role_id: "designer" });
    expect(top.route_decision_id).toBeTruthy();
    expect(idOf(top.requested.instanceId, top.requested.model)).toBe(topId);

    // Easy work goes to the easy level only when a check or a review will
    // judge it. This worker has no project, so it starts at normal.
    const easy = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "designer", difficulty: "easy", difficulty_reason: "one field", title: "Easy pick", brief: brief("Rename a field.") });
    expect(easy.isError, easy.text).toBe(false);
    const second = runsOf(worker.id)[1];
    expect(second).toMatchObject({ selection_source: "router_top" });
    expect(second.requested.instanceId).not.toBe("opencode");

    // Naming one in the easy level does not get round that, with a reason or
    // without (the levels brief, rules 11 and 12).
    const easier = idOf("opencode", alpha);
    const below = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "designer", title: "Pick", brief: brief("x"), selection: { id: easier }, reason: "it is a small one" });
    expect(below.isError).toBe(true);
    expect(below.text).toContain(`id ${easier} is in easy, below normal: work runs there only when a check of the project's or a review by another bot will judge the result`);
    // A candidate of the work's level that is not the top needs a reason; no refusal names a brand.
    const other = /^2 ([0-9a-z]{5}) /m.exec(preview.text)?.[1];
    expect(other, preview.text).toBeTruthy();
    const refused = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "designer", title: "Pick", brief: brief("x"), selection: { id: other } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`id ${other} is not the first candidate`);
    for (const { text } of [below, refused]) expect(text).not.toContain("opencode");
    expect(runsOf(worker.id)).toHaveLength(2);
    release(lead.threadId);
  }, 90_000);
});

posixOnly("verifier diversity from the lead (related_run)", () => {
  // The owner's verifier rule here compares accounts: the same related run
  // and the same rule code as vendor diversity, one level down
  // (vendor-level rules are covered in vendor-routing.test.ts). The builder
  // writes, so its run lands on an engine that enforces permissions per call
  // (P2-23); the verifier only reads, and may use any.
  it("route_preview and delegate for a verifier with the builder's run apply the verifier's diversity rule", async () => {
    const rule = (level: string) => api("PATCH", "/api/routing/roles", { roles: [{ roleId: "verifier", diversity: [{ differentFrom: "builder", level, required: false }] }] });
    expect((await rule("account")).status).toBe(200);
    const entries = (await pool()).entries;
    const gatedDefault = entries.find((entry) => entry.instanceId === "gated")!.model;
    const lead = await createBot("Lead seven", "gated", gatedDefault);
    const worker = await createBot("Worker seven", "gated", gatedDefault);
    const checker = await createBot("Checker seven", "gated", gatedDefault);
    await holdLead(lead, "Build, then verify on another vendor.");
    const built = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "builder", title: "Build", brief: brief("Build it.") });
    expect(built.isError, built.text).toBe(false);
    const builderRun = idsIn(built.text).runId;
    const builderRequested = runsOf(worker.id).find((run) => run.id === builderRun)!.requested;
    expect(builderRequested.instanceId).not.toBe("opencode");
    // An older version is a candidate only while its newer one cannot take the
    // work (the levels brief, rule 15a). The builder's own model can take the
    // check, on another bot, so its older version stays behind it too.
    const sameAccount = entries.filter((entry) => entry.instanceId === builderRequested.instanceId && entry.usable);
    expect(sameAccount.some((entry) => entry.olderThan !== null)).toBe(true);
    const sameAccountIds = sameAccount.filter((entry) => entry.olderThan === null).map((entry) => candidateId(entry));
    expect(sameAccountIds).toContain(candidateId({ ...builderRequested, variant: "" }));
    expect(sameAccountIds.length).toBeGreaterThan(0);
    const marked = (text: string) => text.split("\n").filter((line) => /^\d+ /.test(line) && line.split(" ").includes("diversity")).map((line) => line.split(" ")[1]);

    const plain = await proxyCall(lead.threadId, "route_preview", { candidates: true, role: "verifier" });
    expect(marked(plain.text)).toEqual([]);
    const diverse = await proxyCall(lead.threadId, "route_preview", { candidates: true, role: "verifier", related_run: builderRun });
    expect(diverse.isError, diverse.text).toBe(false);
    expect(marked(diverse.text).sort()).toEqual([...sameAccountIds].sort());
    const unknown = await proxyCall(lead.threadId, "route_preview", { candidates: true, role: "verifier", related_run: "no-such-run" });
    expect(unknown).toMatchObject({ isError: true, text: expect.stringContaining("There is no delegated run no-such-run") });

    // Nobody checks their own work: the builder's bot is refused.
    const own = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "verifier", title: "Verify", brief: brief("Verify it."), related_run: builderRun });
    expect(own).toMatchObject({ isError: true, text: expect.stringContaining("nobody checks their own work") });
    const verify = await proxyCall(lead.threadId, "delegate", { bot_id: checker.id, role: "verifier", title: "Verify", brief: brief("Verify it."), related_run: builderRun });
    expect(verify.isError, verify.text).toBe(false);
    const run = runsOf(checker.id).find((candidate) => candidate.id === idsIn(verify.text).runId)!;
    expect(run).toMatchObject({ role_id: "verifier", selection_source: "router_top" });
    const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
    try {
      const decision = db.prepare("SELECT constraints_json FROM route_decisions WHERE id = ?").get(run.route_decision_id) as { constraints_json: string };
      const builderVendor = entries.find((entry) => entry.instanceId === builderRequested.instanceId && entry.model === builderRequested.model && entry.variant === "")?.vendor ?? null;
      expect(JSON.parse(decision.constraints_json).related).toMatchObject([{ roleId: "builder", instanceId: builderRequested.instanceId, model: builderRequested.model, vendor: builderVendor,
        made: { bots: [worker.id] } }]);
    } finally {
      db.close();
    }
    expect((await rule("vendor")).status).toBe(200);
    release(lead.threadId);
  }, 90_000);
});

posixOnly("delegate to a role (P1-15)", () => {
  const runById = (runId: string) => {
    const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
    try {
      return db.prepare("SELECT id, bot_id, thread_id, status, role_id, selection_source FROM runs WHERE id = ?").get(runId) as any;
    } finally {
      db.close();
    }
  };

  it("picks a free bound bot; when every one is at capacity the run waits on the role and the first bot to free a slot takes it, first in first out; an unbound role is refused", async () => {
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    // Every run here holds on the gated engine until the test releases it.
    const held = { selection: { instance_id: "gated", model: gatedDefault }, reason: "the fixture engine that holds a run open" };
    const lead = await createBot("Lead six", "gated", gatedDefault);
    const busy = await createBot("Builder busy", "gated", gatedDefault);
    const free = await createBot("Builder free", "gated", gatedDefault);
    const unbound = await createBot("Helper six", "gated", gatedDefault);
    const bound = await api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [busy.id, free.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);

    // The busy builder fills both its slots (capacity 2).
    await holdLead(lead, "Two slices for the busy builder.");
    const filling: { threadId: string; runId: string }[] = [];
    for (const title of ["Busy one", "Busy two"]) {
      const sent = await proxyCall(lead.threadId, "delegate", { bot_id: busy.id, role: "builder", title, brief: brief(title), ...held });
      expect(sent.isError, sent.text).toBe(false);
      filling.push(idsIn(sent.text));
    }
    release(lead.threadId);
    await expect.poll(async () => Promise.all(filling.map(async ({ threadId }) => (await taskOf(busy.id, threadId))?.busy)), { timeout: 20_000 }).toEqual([true, true]);

    await holdLead(lead, "Hand the rest to whichever builder is free.");
    // Role with no bound bot: refused with what to do and the role id.
    const nobody = await proxyCall(lead.threadId, "delegate", { role: "designer", title: "Mock", brief: brief("Draw it.") });
    expect(nobody.isError).toBe(true);
    expect(nobody.text).toContain("Assign a bot to this role first");
    expect(nobody.text).toContain("designer");
    // Naming a bot needs no role binding.
    const direct = await proxyCall(lead.threadId, "delegate", { bot_id: unbound.id, role: "builder", title: "Direct", brief: brief("Help."), ...held });
    expect(direct.isError, direct.text).toBe(false);

    // One builder at capacity: the run goes to the other.
    const toFree = await proxyCall(lead.threadId, "delegate", { role: "builder", title: "Free one", brief: brief("Build free one."), ...held });
    expect(toFree.isError, toFree.text).toBe(false);
    expect(runById(idsIn(toFree.text).runId)).toMatchObject({ bot_id: free.id, role_id: "builder" });
    const toFreeAgain = await proxyCall(lead.threadId, "delegate", { role: "builder", title: "Free two", brief: brief("Build free two."), ...held });
    expect(runById(idsIn(toFreeAgain.text).runId)).toMatchObject({ bot_id: free.id });

    // Both at capacity: the run waits on the role (P2-12), with no bot and
    // no thread yet, in the durable capacity queue. A second one waits
    // behind it.
    const waiting = await proxyCall(lead.threadId, "delegate", { role: "builder", title: "Waiting", brief: brief("Build when a slot frees."), ...held });
    expect(waiting.isError, waiting.text).toBe(false);
    expect(waiting.text).toContain("waits 1st in line for the first bot of the role builder");
    const queued = idsIn(waiting.text);
    expect(queued.threadId).toBe("");
    expect(runById(queued.runId)).toMatchObject({ status: "queued", bot_id: null, thread_id: null, role_id: "builder" });
    const behind = idsIn((await proxyCall(lead.threadId, "delegate", { role: "builder", title: "Behind", brief: brief("Build after Waiting."), ...held })).text);
    const line = () => {
      const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
      try {
        return db.prepare("SELECT ref, target_kind, target_id FROM run_queue ORDER BY seq").all();
      } finally {
        db.close();
      }
    };
    expect(line()).toEqual([{ ref: queued.runId, target_kind: "role", target_id: "builder" }, { ref: behind.runId, target_kind: "role", target_id: "builder" }]);
    release(lead.threadId);
    const freeHolders = [idsIn(toFree.text).threadId, idsIn(toFreeAgain.text).threadId];
    await expect.poll(async () => Promise.all(freeHolders.map(async (threadId) => (await taskOf(free.id, threadId))?.busy)), { timeout: 20_000 }).toEqual([true, true]);
    expect(runById(queued.runId).status).toBe("queued");

    // The free builder frees a slot first: it takes the first queued run,
    // first in, first out, in a fresh thread of its own.
    release(freeHolders[0]!);
    await expect.poll(() => runById(queued.runId).status, { timeout: 20_000 }).toBe("running");
    expect(runById(queued.runId).bot_id).toBe(free.id);
    expect(runById(queued.runId).thread_id).toBeTruthy();
    expect(runById(behind.runId)).toMatchObject({ status: "queued", bot_id: null });
    expect(line()).toEqual([{ ref: behind.runId, target_kind: "role", target_id: "builder" }]);
    // Then the busy builder frees one: the run behind starts there.
    release(filling[0]!.threadId);
    await expect.poll(() => runById(behind.runId).status, { timeout: 20_000 }).toBe("running");
    expect(runById(behind.runId).bot_id).toBe(busy.id);
    expect(line()).toEqual([]);
    for (const runId of [queued.runId, behind.runId]) release(runById(runId).thread_id);
    release(freeHolders[1]!);
    release(filling[1]!.threadId);
  }, 120_000);

  it("the owner's Stop on the lead's conversation cancels the runs it delegated, except one delegated with detach (P2-13)", async () => {
    const gatedDefault = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const held = { selection: { instance_id: "gated", model: gatedDefault }, reason: "the fixture engine that holds a run open" };
    const lead = await createBot("Lead stop", "gated", gatedDefault);
    const worker = await createBot("Worker stop", "gated", gatedDefault);
    await holdLead(lead, "Two slices, one must finish either way.");
    const stopped = idsIn((await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Stops", brief: brief("Build it."), ...held })).text);
    const kept = idsIn((await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Keeps", brief: brief("Build it anyway."), on_parent_cancel: "detach", ...held })).text);
    release(lead.threadId);
    await expect.poll(async () => Promise.all([stopped.threadId, kept.threadId].map(async (threadId) => (await taskOf(worker.id, threadId))?.busy)), { timeout: 20_000 }).toEqual([true, true]);

    // The owner stops the lead's conversation.
    await expect.poll(async () => Boolean((await botState(lead.id))?.busy), { timeout: 15_000 }).toBe(false);
    expect((await api("POST", `/api/bots/${lead.id}/interrupt`, { threadId: lead.threadId })).status).toBe(200);
    await expect.poll(() => runById(stopped.runId).status, { timeout: 20_000 }).toBe("cancelled");
    await expect.poll(async () => (await taskOf(worker.id, stopped.threadId))?.busy, { timeout: 20_000 }).toBe(false);
    expect(runById(kept.runId).status).toBe("running");
    // The lead's conversation says once what was stopped.
    await expect.poll(async () => (await messages(lead.threadId)).filter((message) => String(message.tool?.name ?? "").includes(`Stopped run ${stopped.runId}`)).length, { timeout: 20_000 }).toBe(1);
    release(kept.threadId);
    await expect.poll(() => runById(kept.runId).status, { timeout: 20_000 }).not.toBe("running");
    expect(runById(kept.runId).status).not.toBe("cancelled");
  }, 120_000);
});

posixOnly("the lead's wake while its other runs go on", () => {
  // A lead was woken for every slice that ended: one ended eight seconds
  // before the other, and the lead woke to say "the first fix is done" and
  // slept again. A done result now waits for the lead's last run. Each wake
  // is one turn of the lead's whose prompt is a delegation wake.
  const wakesOf = (threadId: string) => promptsOf(threadId).filter((prompt) => prompt.includes("[A delegated task just completed]") || prompt.includes("[A delegated task failed]"));
  /** Long enough for a wake to land: a run's end is delivered at once. */
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 2_000));
  const done = { status: "done", summary: "Built and tested." };
  const statusOf = (runId: string): string => {
    const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
    try {
      return (db.prepare("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;
    } finally {
      db.close();
    }
  };
  const startTeam = async (name: string, workers: number) => {
    const model = (await pool()).entries.find((entry) => entry.instanceId === "gated")!.model;
    const lead = await createBot(`Lead ${name}`, "gated", model);
    const team = [];
    for (let index = 0; index < workers; index += 1) team.push(await createBot(`Worker ${name} ${index + 1}`, "gated", model));
    await holdLead(lead, "Split the fix.");
    const delegate = async (worker: { id: string }, title: string, extra: Record<string, unknown> = {}) => {
      const sent = await proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title, brief: brief(`Fix ${title}.`), selection: { instance_id: "gated", model }, ...extra });
      expect(sent.isError, sent.text).toBe(false);
      return idsIn(sent.text);
    };
    return { lead, team, delegate };
  };
  const finish = async (run: { threadId: string; runId: string }, result: Record<string, unknown>) => {
    const submitted = await proxyCall(run.threadId, "submit_result", result);
    expect(submitted.isError, submitted.text).toBe(false);
    release(run.threadId);
    await expect.poll(() => statusOf(run.runId), { timeout: 20_000 }).not.toBe("running");
  };

  it("two parallel slices wake the lead once, after the second ends", async () => {
    const { lead, team: [worker], delegate } = await startTeam("pair", 1);
    const first = await delegate(worker!, "slice one");
    const second = await delegate(worker!, "slice two");
    release(lead.threadId);
    await expect.poll(() => [statusOf(first.runId), statusOf(second.runId)], { timeout: 20_000 }).toEqual(["running", "running"]);

    await finish(first, done);
    const results = async () => (await messages(lead.threadId)).filter((message) => (message.text ?? "").startsWith(`@${worker!.name} replied to the delegated task:`));
    // The first result is in the lead's thread at once; the lead sleeps on.
    await expect.poll(async () => (await results()).length, { timeout: 20_000 }).toBe(1);
    await quiet();
    expect(wakesOf(lead.threadId)).toEqual([]);

    await finish(second, done);
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(1);
    await quiet();
    expect(wakesOf(lead.threadId)).toHaveLength(1);
    expect(await results()).toHaveLength(2);
  }, 120_000);

  it("a failure wakes the lead at once, and so does a run delegated with wake each, while the other runs go on", async () => {
    const { lead, team: [one, two], delegate } = await startTeam("mixed", 2);
    const each = await delegate(one!, "each", { wake: "each" });
    const held = await delegate(one!, "held");
    const failing = await delegate(two!, "failing");
    const last = await delegate(two!, "last");
    release(lead.threadId);
    await expect.poll(() => [each, held, failing, last].map((run) => statusOf(run.runId)), { timeout: 20_000 }).toEqual(["running", "running", "running", "running"]);

    // Done while three runs go on: held.
    await finish(held, done);
    await quiet();
    expect(wakesOf(lead.threadId)).toEqual([]);
    // The worker's failure, while two go on: at once.
    await finish(failing, { status: "failed", summary: "The fixture cannot be fixed." });
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(1);
    // wake each, done while one goes on: at once.
    await finish(each, done);
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(2);
    // The last run's end wakes the lead once more.
    await finish(last, done);
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(3);
    await quiet();
    expect(wakesOf(lead.threadId)).toHaveLength(3);
  }, 120_000);

  /** A run that holds in its worker's turn while the server is stopped and
   * started again, and what the conversations and Needs you say then. */
  const cutByRestart = async (name: string, signal: NodeJS.Signals, toolCalled: boolean) => {
    const { lead, team: [worker], delegate } = await startTeam(name, 1);
    const run = await delegate(worker!, "the cut slice");
    if (!toolCalled) writeFileSync(join(gates, `${run.threadId}.no-tools`), "");
    release(lead.threadId);
    await expect.poll(() => statusOf(run.runId), { timeout: 20_000 }).toBe("running");
    await liveToken(run.threadId);
    if (toolCalled) await expect.poll(async () => (await messages(run.threadId)).some((message) => message.tool?.ok === true), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => Boolean((await taskOf(lead.id, lead.threadId))?.busy), { timeout: 20_000 }).toBe(false);
    rmSync(join(gates, `${run.threadId}.json`), { force: true });
    await waitForExit(child, { signal });
    await startServer();
    const rows = async (threadId: string) => (await messages(threadId)).map((message) => message.tool?.name ?? "").filter((row) => /^error:|failed|Hattera restarted/.test(row));
    const listed = async () => ((await api("GET", "/api/needs-you")).body.items as any[]).filter((item) => item.botId === worker!.id || item.kind === "cut_by_restart");
    return { lead, run, rows, listed };
  };

  it.each(["SIGKILL", "SIGTERM"] as const)("a run a restart cut before any tool call runs again: once, with no line that it failed and nothing in Needs you (%s)", async (signal) => {
    const { lead, run, rows, listed } = await cutByRestart(`again ${signal}`, signal, false);
    // Its worker's turn runs again.
    await liveToken(run.threadId);
    expect(statusOf(run.runId)).toBe("running");
    expect(await rows(run.threadId)).toEqual([]);
    expect(await rows(lead.threadId)).toEqual([]);
    expect(await listed()).toEqual([]);
    expect(wakesOf(lead.threadId)).toEqual([]);
    await finish(run, done);
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(1);
    await quiet();
    expect(wakesOf(lead.threadId)).toHaveLength(1);
  }, 120_000);

  it.each(["SIGKILL", "SIGTERM"] as const)("a run a restart cut after a tool call does not run again: its chat says so, and its lead is told once (%s)", async (signal) => {
    const { lead, run, rows, listed } = await cutByRestart(`told ${signal}`, signal, true);
    await expect.poll(() => wakesOf(lead.threadId).length, { timeout: 20_000 }).toBe(1);
    expect(statusOf(run.runId)).toBe("interrupted");
    expect(wakesOf(lead.threadId)[0]).toContain(`Delegated run interrupted (${signal === "SIGTERM" ? "Hattera restarted" : "Hattera stopped unexpectedly"}) [run id: ${run.runId}]`);
    expect(await rows(run.threadId)).toEqual(["error: turn interrupted — Hattera restarted"]);
    // Needs you has it once, as the run that failed, not as a cut turn too.
    expect(await listed()).toMatchObject([{ kind: "run_failed", run: { runId: run.runId } }]);
    await quiet();
    expect(dumpOf(run.threadId)).toBeUndefined();
    expect(wakesOf(lead.threadId)).toHaveLength(1);
  }, 120_000);
});
