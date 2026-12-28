// Apps that are a program on this computer, through the real server with its
// process table and work copies on: which folder, commit identity and program
// each conversation, room and bot has, and that a program ends before what it
// works in goes, and with Hattera itself. The engine is a stand-in that holds
// its turn; the test calls in its place. What an app's program can do
// without a server is tested in connections/program.test.ts.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { RemoteMcpSpec } from "./contracts.ts";
import { STATIC_CLAUDE_MODELS } from "./drivers/claude.ts";
import { LISTED_TOOLS_MAX } from "./mcp-directory.ts";
import { RemoteMcpClient } from "./mcp-http.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { SHORT_LIMITS_OF_PROGRAMS } from "./testing/short-limits.ts";
import { startSpineHarness, type SpineHarness } from "./testing/spine-harness.ts";
import { fixtureRepo, OWNER } from "./testing/workspace-fixture.ts";

const MODEL = STATIC_CLAUDE_MODELS.default;
/** Longer than two minutes of a program that runs with SHORT_LIMITS_OF_PROGRAMS,
 * and than the least it leaves a limit. */
const LONG_MS = 8_000;
const TOOLS = ["count", "commit", "wait", ...Array.from({ length: LISTED_TOOLS_MAX }, (_, n) => `report_${n}`)];
/** Writes down each start and its end: `folder` is where it works, `there`
 * whether that folder was still there a moment after it was told to end. */
const APP = `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , log, mode] = process.argv;
const folder = process.cwd();
const note = (what) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...what }) + "\\n");
note({ parent: process.ppid, folder });
let count = 0;
if (mode === "stays") setInterval(() => {}, 1000);
// It takes a moment to end, so that a folder deleted too early is seen.
process.on("SIGTERM", () => { if (mode === "stays") process.exit(0); });
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  const text = (value) => say({ content: [{ type: "text", text: value }] });
  if (method === "initialize") say({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk", version: "1" } });
  if (method === "tools/list") say({ tools: ${JSON.stringify(TOOLS)}.map((name) => ({ name, description: "Does " + name, inputSchema: { type: "object" } })) });
  if (method !== "tools/call") return;
  if (params.name === "wait") return void setTimeout(() => text("waited"), ${LONG_MS});
  if (params.name !== "commit") return text(params.name + " " + ++count);
  try {
    writeFileSync("note.txt", "from the app\\n");
    execFileSync("git", ["add", "note.txt"]);
    execFileSync("git", ["commit", "-q", "-m", "From the app"], { stdio: "pipe" });
    text("committed");
  } catch (error) { text("git said: " + error.message + error.stderr); }
}).on("close", () => { if (mode !== "stays") setTimeout(() => note({ there: existsSync(folder) }), 300); });
`;

let dir: string;
let h: SpineHarness;
const log = () => join(dir, "desk.log");
type Line = { pid: number; parent?: number; folder?: string; there?: boolean };
const lines = (): Line[] => (existsSync(log()) ? readFileSync(log(), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line) : []);
const starts = () => lines().filter((line) => line.folder !== undefined);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = (pid: number) => expect.poll(() => alive(pid), { timeout: hostTimeout(15_000) }).toBe(false);
const soon = () => AbortSignal.timeout(hostTimeout(30_000));

const api = async (method: string, path: string, body?: unknown): Promise<any> => {
  const answer = await h.api(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
/** Connects the app, as a program in `mode`, and starts its log anew. */
async function connect(mode = "plain"): Promise<void> {
  rmSync(log(), { force: true });
  await h.api("DELETE", "/api/mcp/servers/desk");
  await api("POST", "/api/mcp/servers", { name: "desk", command: process.execPath, args: [join(dir, "desk.mjs"), log(), mode] });
  await api("PATCH", "/api/mcp/servers/desk", { enabled: true });
}
async function botWithDesk(name: string, instance = "gated", model = MODEL, more: Record<string, unknown> = {}): Promise<{ id: string; threadId: string }> {
  const bot = await h.createBot(name, instance, model);
  await api("PATCH", `/api/bots/${bot.id}`, { mcpServers: ["desk"], ...more });
  return bot;
}
/** Calls a tool the way the engine that holds this turn would. */
async function call(key: string, name: string): Promise<string> {
  const given = (): RemoteMcpSpec | undefined => h.dumpOf(key)?.mcpConfig?.mcpServers?.desk;
  await expect.poll(given, { timeout: hostTimeout(30_000) }).toBeDefined();
  const { type, url, headers } = given()!;
  const client = new RemoteMcpClient({ type, url, headers });
  await client.initialize("engine", soon());
  return JSON.stringify(await client.request("tools/call", { name, arguments: {} }, soon()));
}
async function endTurn(key: string, busy: () => Promise<unknown>): Promise<void> {
  h.release(key);
  await expect.poll(busy, { timeout: hostTimeout(30_000) }).toBeFalsy();
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-app-programs-")));
  writeFileSync(join(dir, "desk.mjs"), APP);
});
// Also after a test that failed: no app is given to a bot while another works.
afterEach(async () => {
  const working = async () => (await api("GET", "/api/bots?messages=0")).bots.filter((bot: { busy?: boolean }) => bot.busy) as { id: string }[];
  for (const bot of await working()) await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  await expect.poll(async () => (await working()).length, { timeout: hostTimeout(30_000) }).toBe(0);
}, hostTimeout(60_000));
afterAll(async () => { await removeTempDir(dir); });

describe("with the process table and work copies", () => {
  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-app-programs-home-", instances: () => ({}), seededInstances: 1, gateByBot: true });
  }, hostTimeout(120_000));
  afterAll(async () => { await h?.stop(); });

  const say = (bot: { id: string }, threadId: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "Use the desk." });
  const busyOf = (bot: { id: string }) => async () => (await h.botState(bot.id))?.busy;
  const rows = (pid: number) => h.query("SELECT state, cwd, session_key FROM run_processes WHERE pid = ?", pid);

  it("commits in a chat's own work copy as the project's owner, and ends before the copy goes", async () => {
    await connect();
    const repo = fixtureRepo({ setup: null, origin: true });
    await api("POST", "/api/projects", { name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
    const bot = await botWithDesk("Committer", "gated", MODEL, { cwd: repo });
    await say(bot, bot.threadId);
    expect(await call(`${bot.threadId}.${bot.id}`, "commit")).toContain("committed");
    const [first] = starts();
    expect(first!.folder).not.toBe(repo);
    expect(execFileSync("git", ["log", "-1", "--format=%an <%ae> %cn <%ce> %s"], { cwd: first!.folder, encoding: "utf8" }).trim())
      .toBe(`${OWNER.name} <${OWNER.email}> ${OWNER.name} <${OWNER.email}> From the app`);
    const [row, ...others] = rows(first!.pid) as { state: string; cwd: string }[];
    // The program says its folder without links in the path, as /tmp is on a Mac.
    expect([row!.state, realpathSync(row!.cwd), others]).toEqual(["live", realpathSync(first!.folder!), []]);
    await endTurn(`${bot.threadId}.${bot.id}`, busyOf(bot));

    // Another chat's copy, in which nothing was changed, may be cleared away.
    const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" });
    await say(bot, task.threadId);
    expect(await call(`${task.threadId}.${bot.id}`, "count")).toContain("count 1");
    const second = starts().at(-1)!;
    await endTurn(`${task.threadId}.${bot.id}`, busyOf(bot));
    expect([alive(second.pid), second.folder === first!.folder]).toEqual([true, false]);
    const { entries } = await api("GET", "/api/workspaces/janitor");
    expect(entries.filter((entry: any) => entry.class === "remove"), JSON.stringify(entries)).toHaveLength(1);
    const { applied: cleared } = await api("POST", "/api/workspaces/janitor/apply", {});
    expect(existsSync(second.folder!), `${JSON.stringify(cleared)}\n${h.output()}`).toBe(false);
    expect(alive(second.pid)).toBe(false);
    expect(lines().filter((line) => line.pid === second.pid).at(-1)).toMatchObject({ there: true });
    // The other chat's program is not touched by that.
    expect([alive(first!.pid), existsSync(first!.folder!)]).toEqual([true, true]);
    // The chat whose copy went goes on, though its engine was ended as well.
    const key = `${task.threadId}.${bot.id}`;
    for (const kind of ["gate", "json"]) rmSync(join(h.gates, `${key}.${kind}`));
    await say(bot, task.threadId);
    expect(await call(key, "count")).toContain("count 1");
    const again = starts().at(-1)!.folder!;
    expect([again === repo, again === second.folder, existsSync(again)]).toEqual([false, false, true]);
    expect((await h.messages(task.threadId)).map((message) => message.tool?.name).filter((name) => name?.includes("was cleared away"))).toHaveLength(1);
    await endTurn(key, busyOf(bot));
  }, hostTimeout(120_000));

  it("gives each bot of a room its own program in the room's folder, and deleting the room ends them", async () => {
    await connect();
    const folder = join(dir, "room-folder");
    mkdirSync(folder);
    const bots = [await botWithDesk("Room one"), await botWithDesk("Room two")];
    const { group } = await api("POST", "/api/groups", { name: "Desk room", memberIds: bots.map((bot) => bot.id), setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    await api("PATCH", `/api/groups/${group.id}`, { cwd: folder });
    await api("POST", `/api/groups/${group.id}/messages`, { text: "Use the desk." });
    const keys = bots.map((bot) => `${group.threadId}.${bot.id}`);
    // Its members may answer one after the other.
    const waiting = new Set(keys);
    while (waiting.size) {
      await expect.poll(() => [...waiting].some((key) => h.dumpOf(key)?.mcpConfig?.mcpServers?.desk), { timeout: hostTimeout(30_000) }).toBe(true);
      const key = [...waiting].find((candidate) => h.dumpOf(candidate)?.mcpConfig?.mcpServers?.desk)!;
      expect(await call(key, "count")).toContain("count 1");
      h.release(key);
      waiting.delete(key);
    }
    await expect.poll(async () => (await h.api("GET", "/api/bots?messages=0")).body.groups?.find((entry: any) => entry.id === group.id)?.busy ?? false, { timeout: hostTimeout(30_000) }).toBeFalsy();
    for (const bot of bots) await expect.poll(busyOf(bot), { timeout: hostTimeout(30_000) }).toBeFalsy();
    expect(starts().map((start) => start.folder)).toEqual([folder, folder]);
    expect(new Set(starts().map((start) => start.pid)).size).toBe(2);
    expect(starts().every(({ pid }) => alive(pid))).toBe(true);
    await api("DELETE", `/api/groups/${group.id}`);
    for (const { pid } of starts()) await gone(pid);
  }, hostTimeout(120_000));

  it("ends the program of a deleted conversation, and a deleted bot's before its folder goes", async () => {
    await connect();
    const bot = await botWithDesk("Deleted");
    const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" });
    for (const threadId of [bot.threadId, task.threadId]) {
      await say(bot, threadId);
      expect(await call(`${threadId}.${bot.id}`, "count")).toContain("count 1");
      await endTurn(`${threadId}.${bot.id}`, busyOf(bot));
    }
    const [main, second] = starts();
    expect([alive(main!.pid), alive(second!.pid)]).toEqual([true, true]);
    await api("DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`);
    await gone(second!.pid);
    expect(alive(main!.pid)).toBe(true);
    // A bot works in its own folder in a room that has none. That folder goes
    // with the bot; the folders of its conversations are kept.
    const { group } = await api("POST", "/api/groups", { name: "No folder", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    await api("POST", `/api/groups/${group.id}/messages`, { text: "Use the desk." });
    expect(await call(`${group.threadId}.${bot.id}`, "count")).toContain("count 1");
    await endTurn(`${group.threadId}.${bot.id}`, busyOf(bot));
    const third = starts().at(-1)!;
    expect([existsSync(third.folder!), alive(third.pid)]).toEqual([true, true]);
    const from = Date.now();
    await api("DELETE", `/api/bots/${bot.id}`);
    const took = Date.now() - from;
    expect(existsSync(third.folder!), h.output()).toBe(false);
    for (const { pid } of [main!, third]) await gone(pid);
    expect(lines().filter((line) => line.pid === third.pid).at(-1), `deleted in ${took} ms\n${h.output()}`).toMatchObject({ there: true });
  }, hostTimeout(120_000));

  it("removes at the next start what is left of a deleted bot", async () => {
    const data = join(h.home, ".openmausbot");
    const left = join(data, "workspaces", "deleted-before");
    await h.restart("SIGTERM", () => {
      mkdirSync(left, { recursive: true });
      writeFileSync(join(left, "MEMORY.md"), "a fixture\n");
      writeFileSync(join(data, "deleted-bots.json"), JSON.stringify(["deleted-before"]));
    });
    await expect.poll(() => existsSync(left), { timeout: hostTimeout(30_000), message: h.output() }).toBe(false);
  }, hostTimeout(120_000));

  // What a process leaves behind on Windows is told apart by its tree
  // (process-tree.test.ts); a helper cannot be held there with SIGSTOP.
  it.skipIf(process.platform === "win32")("a program that outlived Hattera and its helper is ended at the next start, and the bot can go on", async () => {
    await connect("stays");
    const bot = await botWithDesk("Survivor");
    await say(bot, bot.threadId);
    const key = `${bot.threadId}.${bot.id}`;
    expect(await call(key, "count")).toContain("count 1");
    const [program] = starts();
    // The helper cannot tidy up: it is held while Hattera is killed.
    process.kill(program!.parent!, "SIGSTOP");
    await h.restart("SIGKILL", () => {
      process.kill(program!.parent!, "SIGKILL");
      expect(alive(program!.pid)).toBe(true);
    });
    await gone(program!.pid);
    expect(rows(program!.pid)).toMatchObject([{ state: "reaped" }]);
    rmSync(join(h.gates, `${key}.json`), { force: true });
    await expect.poll(busyOf(bot), { timeout: hostTimeout(30_000) }).toBeFalsy();
    await say(bot, bot.threadId);
    expect(await call(key, "count")).toContain("count 1");
    expect(starts().at(-1)!.pid).not.toBe(program!.pid);
    await endTurn(key, busyOf(bot));
  }, hostTimeout(120_000));
});

describe("a call that takes longer than two minutes, with every limit shortened", () => {
  const dumps = { codex: () => join(dir, "codex.json"), pi: () => join(dir, "pi.json") };
  beforeAll(async () => {
    // The server's own limits and its helpers' are short as well, and ten
    // minutes without a call are four seconds.
    const short = join(dir, "short.mjs");
    writeFileSync(short, [
      'import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";',
      "registerHooks({ load(url, context, nextLoad) {",
      "  const result = nextLoad(url, context);",
      '  if (!url.endsWith("/server/connections/supervisor.ts")) return result;',
      "  const source = String(result.source);",
      '  if (!source.includes("?? IDLE_MS") || !source.includes("?? LOOK_MS")) throw new Error("the idle time of a helper is set elsewhere now");',
      '  return { ...result, source: source.replace("?? IDLE_MS", "?? 4_000").replace("?? LOOK_MS", "?? 2_000") };',
      "} });",
      'const children = createRequire(import.meta.url)("node:child_process");',
      "const { fork } = children;",
      `children.fork = (entry, args, options) => fork(entry, args, { ...options, execArgv: [...options.execArgv, "--import", ${JSON.stringify(SHORT_LIMITS_OF_PROGRAMS)}] });`,
      "syncBuiltinESMExports();",
      `await import(${JSON.stringify(SHORT_LIMITS_OF_PROGRAMS)});`,
    ].join("\n"));
    const engine = (id: "codex" | "pi", env: Record<string, string>) => {
      const cli = join(dir, `${id}.mjs`);
      const fake = pathToFileURL(fileURLToPath(new URL(`./testing/${id === "codex" ? "fake-codex-app-server" : "fake-pi-cli"}.ts`, import.meta.url))).href;
      writeFileSync(cli, ["#!/usr/bin/env node", `Object.assign(process.env, ${JSON.stringify(env)});`, `await import(${JSON.stringify(fake)});`].join("\n"), { mode: 0o700 });
      return { cli };
    };
    h = await startSpineHarness({
      prefix: "omb-app-programs-short-", seededInstances: 0, features: { routingSpine: false },
      instances: () => ({
        codex: { driver: "codex", displayName: "Codex", config: engine("codex", { FAKE_CODEX_MODE: "review-hang", FAKE_CODEX_DUMP_TURNS_ONLY: "1", FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_DUMP: dumps.codex() }) },
        pi: { driver: "piAgent", displayName: "Pi", config: engine("pi", { FAKE_PI_MODE: "hang", FAKE_PI_SCOPE_READY: "1", FAKE_PI_DUMP: dumps.pi() }) },
      }),
      env: { NODE_OPTIONS: `--import ${pathToFileURL(short).href}` },
    });
  }, hostTimeout(120_000));
  afterAll(async () => { await h?.stop(); });

  type Program = { command: string; args: string[]; env?: Record<string, string>; env_vars?: string[] };
  /** The app's tools as the engine was given them: the program that stands for
   * the app, and the environment that engine runs it with. */
  function givenTo(id: "codex" | "pi"): { program: Program; env: Record<string, string> } | undefined {
    if (!existsSync(dumps[id]())) return undefined;
    const text = readFileSync(dumps[id](), "utf8");
    // Pi's stand-in writes a line for each start, also for one that only lists models.
    const last = id === "pi" ? text.trim().split("\n").map((line) => JSON.parse(line)).findLast((start) => start.mcpConfig) ?? {} : JSON.parse(text);
    const find = (value: any): Program | undefined => {
      if (!value || typeof value !== "object") return undefined;
      if (value.desk?.command) return value.desk;
      for (const inner of Object.values(value)) { const found = find(inner); if (found) return found; }
      return undefined;
    };
    const program = find(id === "pi" ? last.mcpConfig : last.threadServers);
    if (!program) return undefined;
    const named = Object.fromEntries((program.env_vars ?? []).map((name) => [name, last.env?.[name]]).filter(([, value]) => value));
    return { program, env: { ...named, ...program.env } };
  }
  /** Runs that program as the engine would, its limits short too, and asks. */
  async function ask(id: "codex" | "pi", ...asked: { method: string; params: unknown }[]): Promise<any[]> {
    await expect.poll(() => givenTo(id), { timeout: hostTimeout(30_000) }).toBeDefined();
    const { program, env } = givenTo(id)!;
    const proxy = spawn(program.command, ["--import", SHORT_LIMITS_OF_PROGRAMS, ...program.args], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    try {
      const replies = new Map<number, (value: any) => void>();
      createInterface({ input: proxy.stdout }).on("line", (line) => { const frame = JSON.parse(line); replies.get(frame.id)?.(frame); });
      const request = (method: string, params: unknown, id: number) => new Promise<any>((resolve, reject) => {
        replies.set(id, resolve);
        proxy.once("exit", () => reject(new Error("the program that stands for the app has ended")));
        proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "engine", version: "1" } }, 0);
      proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const answers = [];
      for (const [index, { method, params }] of asked.entries()) if (method === "pause") await new Promise((resolve) => setTimeout(resolve, params as number)); else answers.push(await request(method, params, index + 1));
      return answers;
    } finally {
      await waitForExit(proxy, { signal: "SIGTERM" });
    }
  }
  const tool = (name: string, args: unknown = {}) => ({ method: "tools/call", params: { name, arguments: args } });
  const turnOf = async (id: "codex" | "pi", model: string, more: Record<string, unknown> = {}) => {
    rmSync(dumps[id](), { force: true });
    await connect();
    const bot = await botWithDesk(`Long ${id} ${Object.keys(more)}`, id, model, more);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Use the desk." });
  };

  it("is answered through Codex's program for the app", async () => {
    await turnOf("codex", "gpt-5.5");
    const [answer] = await ask("codex", tool("wait"));
    expect(JSON.stringify(answer)).toContain("waited");
  }, hostTimeout(90_000));

  it("does not end the app's program between two calls either, as long as the turn runs", async () => {
    await turnOf("codex", "gpt-5.5");
    const [, second] = await ask("codex", tool("count"), { method: "pause", params: 10_000 }, tool("count"));
    expect(JSON.stringify(second)).toContain("count 2");
  }, hostTimeout(90_000));

  it(`is answered through Pi's, where a program with more than ${LISTED_TOOLS_MAX} tools is searched`, async () => {
    await turnOf("pi", "ollama-cloud/glm-5.2");
    const [list, found, answer] = await ask("pi", { method: "tools/list", params: {} }, tool("search_tools", { query: "report_7" }), tool("call_tool", { name: "wait", arguments: {} }));
    expect(list.result.tools.map((entry: any) => entry.name).sort()).toEqual(["call_tool", "describe_tool", "search_tools"]);
    expect(JSON.stringify(found)).toContain("report_7");
    expect(JSON.stringify(answer)).toContain("waited");
  }, hostTimeout(90_000));

  it("a program's tools that were not selected are neither shown nor run", async () => {
    await turnOf("pi", "ollama-cloud/glm-5.2", { toolScope: { allow: ["mcp:desk:count"] } });
    const [list, counted, refused] = await ask("pi", { method: "tools/list", params: {} }, tool("count"), tool("commit"));
    expect(list.result.tools.map((entry: any) => entry.name)).toEqual(["count"]);
    expect(JSON.stringify(counted)).toContain("count 1");
    expect(refused.error ?? refused.result?.isError, JSON.stringify(refused)).toBeTruthy();
    expect(JSON.stringify(refused)).not.toContain("git said");
  }, hostTimeout(90_000));

  // Its limits are not shortened: the server starts its program for the app
  // with an environment of its own, without SHORT_LIMITS_OF_PROGRAMS. This is about the way
  // there, search and permission included; that no limit is left on it is shown
  // in mcp-remote-proxy.test.ts.
  it("is answered to a model's API", async () => {
    let told = "";
    const provider = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += String(part);
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      const body = JSON.parse(raw || "{}") as { tools?: { function: { name: string } }[]; messages?: { role: string }[] };
      const name = body.tools?.find((entry) => entry.function.name.endsWith("call_tool"))?.function.name;
      if (body.messages?.some((message) => message.role === "tool")) told = raw;
      const message = name && !told
        ? { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name, arguments: JSON.stringify({ name: "wait", arguments: {} }) } }] }
        : { role: "assistant", content: "Done." };
      res.end(JSON.stringify({ choices: [{ message, finish_reason: message.content === null ? "tool_calls" : "stop" }] }));
    });
    await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
    try {
      await connect();
      await api("PUT", "/api/config", { openaiCompat: { url: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, key: "fixture-model-key", model: "fixture-model" } });
      const bot = await botWithDesk("Long API", "openaiCompat", "fixture-model");
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Use the desk." });
      const card = async () => (await h.messages(bot.threadId)).find((message) => message.kind === "options" && message.card?.requestId && !message.card.answered)?.card.requestId;
      // Without the app the turn ends, and says why there.
      const said = async () => (await h.messages(bot.threadId)).map((message) => message.tool?.name ?? message.text ?? message.kind);
      try { await expect.poll(card, { timeout: hostTimeout(30_000) }).toBeDefined(); }
      catch (error) { throw new Error(`no question came: ${JSON.stringify(await said())}\n${h.output()}`, { cause: error }); }
      await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: await card(), behavior: "allow" });
      await expect.poll(() => told, { timeout: hostTimeout(60_000) }).toContain("waited");
    } finally {
      provider.closeAllConnections();
      await new Promise((done) => provider.close(done));
    }
  }, hostTimeout(120_000));
});
