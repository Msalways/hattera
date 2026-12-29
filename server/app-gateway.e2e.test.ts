// A bot's connections, to apps reached by address and to programs on this
// computer, through the real server and each family of engines: what the
// engine's program is given holds neither the app's address or command nor its
// key, a call made with it arrives with the key, and it stops with the turn and
// with the connection. The engines are stand-ins that call nothing: the test
// calls in their place, so how an engine names an app's tools, and when it asks,
// is not shown here. A model's API makes its own calls. The parts have their own
// tests in connections/.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";
import { NOT_PERFORMED_HEADER } from "./connections/types.ts";
import type { RemoteMcpSpec } from "./contracts.ts";
import { RemoteMcpClient } from "./mcp-http.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeHttpMcpOptions } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const KEY = "fixture-app-key-0123456789";
const PATH = "/api/internal/connections/mail";
const TOOL = "read_notes";
/** The engines that run as a program. Each records what it was started with
 * and then holds its turn open, and the test calls in its place. */
const ENGINES = [
  { id: "claude", driver: "claudeAgent", fake: "fake-claude-cli.ts", env: { FAKE_CLAUDE_MODE: "hang" }, dump: "FAKE_CLAUDE_DUMP", model: "fake-model" },
  { id: "codex", driver: "codex", fake: "fake-codex-app-server.ts", env: { FAKE_CODEX_MODE: "review-hang", FAKE_CODEX_DUMP_TURNS_ONLY: "1" }, dump: "FAKE_CODEX_DUMP", model: "fake-model" },
  { id: "opencodeGo", driver: "opencodeGo", fake: "fake-acp-cli.ts", env: { FAKE_ACP_MODE: "hang", FAKE_ACP_DUMP_PROMPT: "1" }, dump: "FAKE_ACP_DUMP", model: "fixture/opencode" },
  { id: "pi", driver: "piAgent", fake: "fake-pi-cli.ts", env: { FAKE_PI_MODE: "hang" }, dump: "FAKE_PI_DUMP", model: "ollama-cloud/glm-5.2" },
] as const;

let dir: string;
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
let mail: FakeHttpMcp;
const dumpOf = (id: string) => join(dir, `${id}.json`);
/** The ACP fake writes what a session was given beside its dump, which every
 * later start of the program replaces. */
const recordOf = (id: string) => (id === "opencodeGo" ? `${dumpOf(id)}.mcp.json` : dumpOf(id));
const release = () => join(dir, "release");
/** One line for each start of a program: the names, never the values, of the
 * arguments and variables that held the app's address or key. */
const leaksOf = (id: string) => `${dumpOf(id)}.leaks`;
/** An app that is a program: it writes down where it was started and whether it
 * had its key, and counts its calls. */
const APP = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, folder: process.cwd(), key: process.env.MAIL_KEY }) + "\\n");
let count = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  if (method === "initialize") say({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mail", version: "1" } });
  if (method === "tools/list") say({ tools: [{ name: "read_notes", inputSchema: { type: "object" } }] });
  if (method === "tools/call") say({ content: [{ type: "text", text: "count " + ++count }] });
});
`;
const app = () => join(dir, "mail-program.mjs");
const appLog = () => join(dir, "mail-program.log");
const appStarts = () => (existsSync(appLog()) ? readFileSync(appLog(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; folder: string; key: string }) : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const command = (key = KEY) => ({ command: process.execPath, args: [app(), appLog()], env: { MAIL_KEY: key } });
const connectProgram = async (bot: string) => {
  rmSync(appLog(), { force: true });
  await api("POST", "/api/mcp/servers", { name: "mail", ...command(), bots: [bot] });
  await api("PATCH", "/api/mcp/servers/mail", { enabled: true });
};
const TOOLS: FakeHttpMcpOptions = { tools: [{ name: TOOL, inputSchema: { type: "object" } }] };
const KEYED: FakeHttpMcpOptions = { ...TOOLS, requireHeader: { name: "x-key", value: KEY } };

const api = async (method: string, path: string, body?: unknown): Promise<any> => {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};
const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
/** How long `wait` may take, in seconds. */
const WAIT = String(hostTimeout(30));
const soon = () => AbortSignal.timeout(hostTimeout(20_000));

/** The connection in what an engine was given, however deep it was packed. */
function connectionIn(value: unknown): RemoteMcpSpec | undefined {
  if (typeof value === "string") {
    if (!/^[[{]/.test(value)) return undefined;
    try { return connectionIn(JSON.parse(value)); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  const spec = value as RemoteMcpSpec;
  if (typeof spec.url === "string" && spec.url.endsWith(PATH) && spec.headers) return { type: spec.type, url: spec.url, headers: spec.headers };
  for (const inner of Object.values(value)) {
    const found = connectionIn(inner);
    if (found) return found;
  }
  return undefined;
}
async function givenTo(id: string): Promise<RemoteMcpSpec> {
  const read = () => (existsSync(recordOf(id)) ? readFileSync(recordOf(id), "utf8") : "");
  // One fake writes a line for each start, the others one document.
  const found = () => connectionIn(read()) ?? read().split("\n").map(connectionIn).findLast((spec) => spec !== undefined);
  let spec: RemoteMcpSpec | undefined;
  await expect.poll(() => (spec = found()), { timeout: hostTimeout(30_000) }).toBeDefined();
  expect(read()).not.toContain(KEY);
  expect(read()).not.toContain(mail.url);
  expect(read()).not.toContain("mail-program");
  return spec!;
}
async function open(spec: RemoteMcpSpec): Promise<() => Promise<string>> {
  const client = new RemoteMcpClient(spec);
  await client.initialize("engine", soon());
  return async () => JSON.stringify(await client.request("tools/call", { name: TOOL, arguments: {} }, soon()));
}

/** A new connection is saved switched off, whatever is sent with it. */
async function connect(bot: string, url = mail.url, headers: Record<string, string> = { "X-Key": KEY }): Promise<void> {
  await api("POST", "/api/mcp/servers", { name: "mail", type: "http", url, headers, bots: [bot] });
  await api("PATCH", "/api/mcp/servers/mail", { enabled: true });
}
const callWith = (spec: RemoteMcpSpec, authorization = spec.headers.Authorization!) => fetch(spec.url, {
  method: "POST", headers: { ...spec.headers, Authorization: authorization, "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: {} } }),
});
/** What a bearer gets for a call, as an HTTP status. */
const statusFor = async (...call: Parameters<typeof callWith>) => (await callWith(...call)).status;
async function stop(bot: string): Promise<void> {
  await control("interrupt", "--bot", bot);
  expect((await control("wait", "--bot", bot, "--timeout", WAIT)).target.busy).toBe(false);
}
/** Starts a turn that stays open, and answers what its engine was given. */
async function turnOf(bot: string): Promise<RemoteMcpSpec> {
  rmSync(release(), { force: true });
  rmSync(dumpOf("claude"), { force: true });
  await control("send", "--bot", bot, "--text", "Read my notes.");
  return givenTo("claude");
}
const disconnect = () => api("DELETE", "/api/mcp/servers/mail");
async function botOn(instance: string, model: string): Promise<string> {
  const { bot } = await control("new-bot", "--name", `Mail through ${instance}`);
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: instance, model } });
  return bot.id;
}

/** Answers the card of the bot's one open request. */
async function allow(bot: string): Promise<void> {
  const { threadId } = (await api("GET", "/api/bots?messages=0")).bots.find((entry: { id: string }) => entry.id === bot);
  const open = async () => (await api("GET", `/api/threads/${threadId}/messages`)).messages
    .find((message: any) => message.kind === "options" && message.card?.requestId && !message.card.answered)?.card.requestId as string | undefined;
  await expect.poll(open, { timeout: hostTimeout(30_000) }).toBeDefined();
  await api("POST", `/api/threads/${threadId}/respond`, { requestId: await open(), behavior: "allow" });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-app-gateway-"));
  mail = await startFakeHttpMcp(KEYED);
  writeFileSync(app(), APP);
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, ["codex", "opencode"]);
  for (const { id, fake, env, dump } of ENGINES) {
    const cli = join(dir, `${id}.mjs`);
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      `const holds = (value) => ${JSON.stringify([KEY, new URL(mail.url).host, "mail-program"])}.some((part) => value.includes(part));`,
      "const leaks = [...process.argv.map((value, index) => [`argument ${index}`, value]), ...Object.entries(process.env)].filter(([, value]) => holds(value)).map(([name]) => name);",
      `appendFileSync(${JSON.stringify(leaksOf(id))}, JSON.stringify(leaks) + "\\n");`,
      "delete process.env.FAKE_ACP_TEXT_REPLY;",
      `Object.assign(process.env, ${JSON.stringify({ ...env, [dump]: dumpOf(id), ...(id === "claude" ? { FAKE_CLAUDE_RELEASE: release(), FAKE_CLAUDE_TEXT_DUMP: `${dumpOf(id)}.text` } : {}) })});`,
      `await import(${JSON.stringify(new URL(`./testing/${fake}`, import.meta.url).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", `/api/instances/${id}`, { cli });
  }
}, hostTimeout(90_000));
// Also after a test that failed: no app is given to a bot while another one
// works, and there is one app of this name.
afterEach(async () => {
  const working = async () => (await api("GET", "/api/bots?messages=0")).bots.filter((bot: { busy?: boolean }) => bot.busy) as { id: string }[];
  for (const bot of await working()) await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  await expect.poll(async () => (await working()).length, { timeout: hostTimeout(30_000) }).toBe(0);
  const { servers } = await api("GET", "/api/mcp/servers");
  if (servers.some((server: { name: string }) => server.name === "mail")) await disconnect();
}, hostTimeout(60_000));
afterAll(async () => {
  await fixture?.close();
  await mail?.close();
  await removeTempDir(dir);
});

it.each(ENGINES)("$id is given Hattera's address, and the app's address and key are in none of its settings, arguments and variables", async ({ id, model }) => {
  const bot = await botOn(id, model);
  await connect(bot);
  await control("send", "--bot", bot, "--text", "Read my notes.");
  const spec = await givenTo(id);
  expect(spec.url).toBe(`${fixture.info.url}${PATH}`);
  const [before, call] = [mail.calls.length, await open(spec)];
  expect(await call()).toContain("recorded");
  expect(mail.calls).toHaveLength(before + 1);
  // Noted on every install: this server has model routing off.
  const store = new DatabaseSync(join(fixture.info.dataDir, "hattera.db"), { readOnly: true });
  try {
    // The bot gets its answer first; how the call ended is noted right after.
    await vi.waitFor(() =>
      expect(store.prepare("SELECT connection, name, outcome FROM connection_calls WHERE bot_id = ?").all(bot)).toEqual([{ connection: "mail", name: TOOL, outcome: "ok" }]),
    { timeout: hostTimeout(5_000) });
  } finally {
    store.close();
  }
  expect(JSON.stringify(mail.seenHeaders)).not.toContain(spec.headers.Authorization);
  const starts = readFileSync(leaksOf(id), "utf8").trim().split("\n");
  expect(starts.filter((names) => names !== "[]")).toEqual([]);

  await disconnect();
  await expect(call()).rejects.toThrow(/does not have this app any more/);
  expect(mail.calls).toHaveLength(before + 1);
  // With the app there again, what a stopped turn was given is worth nothing.
  await stop(bot);
  await connect(bot);
  expect(await statusFor(spec)).toBe(401);
  expect(mail.calls).toHaveLength(before + 1);
}, hostTimeout(90_000));

it.each(ENGINES)("$id is given Hattera's address for an app that is a program too, and Stop ends the program", async ({ id, model }) => {
  // What the engine before was given is not this one's.
  rmSync(recordOf(id), { force: true });
  const bot = await botOn(id, model);
  await connectProgram(bot);
  await control("send", "--bot", bot, "--text", "Read my notes.");
  const spec = await givenTo(id);
  expect(spec.url).toBe(`${fixture.info.url}${PATH}`);
  // It was started before the engine, which uses the same one.
  expect(appStarts()).toMatchObject([{ key: KEY }]);
  expect(await (await open(spec))()).toContain("count 1");
  expect(appStarts()).toHaveLength(1);
  const starts = readFileSync(leaksOf(id), "utf8").trim().split("\n");
  expect(starts.filter((names) => names !== "[]")).toEqual([]);
  await stop(bot);
  await expect.poll(() => alive(appStarts()[0]!.pid), { timeout: hostTimeout(10_000) }).toBe(false);
  expect(await statusFor(spec)).toBe(401);
  expect(appStarts()).toHaveLength(1);
}, hostTimeout(90_000));

/** The one line a person reads about an app that is missing. */
async function noticesOf(threadId: string): Promise<string[]> {
  return (await api("GET", `/api/threads/${threadId}/messages`)).messages.map((message: any) => message.tool?.name ?? "").filter((name: string) => name.startsWith("notice:"));
}
const MISSING = 'notice: The bot works without an app: "mail" did not start or could not be reached. Open Plugins → MCP servers and use Test there to see why.';
const threadOf = async (bot: string): Promise<string> => (await api("GET", "/api/bots?messages=0")).bots.find((entry: { id: string }) => entry.id === bot).threadId;

it.each(ENGINES)("$id goes on without an app that does not start: the bot reads which, and the person once", async ({ id, model }) => {
  const bot = await botOn(id, model);
  await connectProgram(bot);
  await api("PUT", "/api/mcp/servers/mail", { command: join(dir, "is-not-there"), args: [], env: {} });
  const records = [dumpOf(id), recordOf(id), `${dumpOf(id)}.text`, `${dumpOf(id)}.prompt.json`];
  for (let turn = 0; turn < 2; turn += 1) {
    for (const file of records) rmSync(file, { force: true });
    await control("send", "--bot", bot, "--text", "What is two and two?");
    const read = () => records.filter((file) => existsSync(file)).map((file) => readFileSync(file, "utf8")).join("\n");
    // An engine with a session of its own is not told again what it has read.
    await expect.poll(read, { timeout: hostTimeout(30_000) }).toMatch(turn ? /./ : /Missing apps: \\*"mail/);
    expect(read()).not.toContain(PATH);
    expect(await noticesOf(await threadOf(bot))).toEqual([MISSING]);
    await stop(bot);
  }
}, hostTimeout(90_000));

it("the chat says which app a turn waits for, and that the wait is over", async () => {
  let open = (): void => {};
  const slow = createServer((_req, res) => { open = () => res.writeHead(500).end(); });
  await new Promise<void>((ready) => slow.listen(0, "127.0.0.1", ready));
  try {
    const bot = await botOn("claude", "fake-model");
    await connect(bot, `http://127.0.0.1:${(slow.address() as AddressInfo).port}/mcp`);
    rmSync(release(), { force: true });
    await control("send", "--bot", bot, "--text", "What is two and two?");
    const row = async () => (await api("GET", `/api/threads/${await threadOf(bot)}/messages`)).messages.map((message: any) => message.tool).find((tool: any) => tool?.spoken === "Waiting for mail to answer");
    await expect.poll(row, { timeout: hostTimeout(30_000) }).toBeDefined();
    expect((await row()).ok).toBeUndefined();
    open();
    await expect.poll(async () => (await row()).ok, { timeout: hostTimeout(30_000) }).toBe(true);
    await expect.poll(async () => noticesOf(await threadOf(bot)), { timeout: hostTimeout(30_000) }).toEqual([MISSING]);
    await stop(bot);
  } finally {
    slow.closeAllConnections();
    await new Promise((done) => slow.close(done));
  }
}, hostTimeout(90_000));

it("an app that does not list its tools is named to the person once, and to the bot in its next turn", async () => {
  const broken = createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => { raw += part; }).on("end", () => {
      const { id, method } = JSON.parse(raw || "{}") as { id?: number; method?: string };
      if (id === undefined) return void res.writeHead(req.method === "POST" ? 202 : 405).end();
      const answer = method === "initialize"
        ? { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mail", version: "1" } } }
        : { error: { code: -32000, message: "No list" } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise<void>((ready) => broken.listen(0, "127.0.0.1", ready));
  try {
    const bot = await botOn("claude", "fake-model");
    await connect(bot, `http://127.0.0.1:${(broken.address() as AddressInfo).port}/mcp`);
    const client = new RemoteMcpClient(await turnOf(bot));
    await client.initialize("engine", soon());
    const unlisted = [expect.stringMatching(/^notice: .*"mail"/)];
    for (let time = 0; time < 2; time += 1) await expect(client.request("tools/list", {}, soon())).rejects.toThrow();
    expect(await noticesOf(await threadOf(bot))).toEqual(unlisted);
    await stop(bot);
    rmSync(dumpOf("claude"), { force: true });
    await control("send", "--bot", bot, "--text", "What is two and two?");
    await expect.poll(() => (existsSync(dumpOf("claude")) ? readFileSync(dumpOf("claude"), "utf8") : ""), { timeout: hostTimeout(30_000) }).toMatch(/Missing apps: \\*"mail/);
    expect(await noticesOf(await threadOf(bot))).toEqual(unlisted);
    await stop(bot);
  } finally {
    broken.closeAllConnections();
    await new Promise((done) => broken.close(done));
  }
}, hostTimeout(90_000));

it("a room member goes on without an app that does not start as well", async () => {
  rmSync(release(), { force: true });
  rmSync(dumpOf("claude"), { force: true });
  const bot = await botOn("claude", "fake-model");
  // Nobody listens there.
  await connect(bot, "http://127.0.0.1:9/mcp");
  const { channel } = await control("new-channel", "--name", "Quiet room", "--members", bot);
  await control("send-channel", "--channel", channel.id, "--text", "What is two and two?");
  await expect.poll(() => existsSync(dumpOf("claude")), { timeout: hostTimeout(30_000) }).toBe(true);
  expect(readFileSync(dumpOf("claude"), "utf8")).toMatch(/Missing apps: \\*"mail/);
  expect(readFileSync(dumpOf("claude"), "utf8")).not.toContain(PATH);
  writeFileSync(release(), "");
  expect((await control("wait", "--channel", channel.id, "--timeout", WAIT)).status).toBe("settled");
  const { groups } = await api("GET", "/api/bots?messages=0");
  expect(await noticesOf(groups.find((group: { id: string }) => group.id === channel.id).threadId)).toEqual([MISSING]);
}, hostTimeout(90_000));

it("an app that is a program runs in the engine's folder, keeps its state for the next turn, and ends when its command is edited", async () => {
  const bot = await botOn("claude", "fake-model");
  await connectProgram(bot);
  const spec = await turnOf(bot);
  const call = await open(spec);
  expect(await call()).toContain("count 1");
  expect(appStarts()[0]!.folder).toBe(JSON.parse(readFileSync(dumpOf("claude"), "utf8")).cwd);
  writeFileSync(release(), "");
  expect((await control("wait", "--bot", bot, "--timeout", WAIT)).target.busy).toBe(false);
  expect(await statusFor(spec)).toBe(503);

  rmSync(release(), { force: true });
  await control("send", "--bot", bot, "--text", "Read them again.");
  await expect.poll(() => call().catch(String), { timeout: hostTimeout(30_000) }).toContain("count 2");
  await api("PUT", "/api/mcp/servers/mail", command("another-key"));
  await expect(call()).rejects.toThrow(/This app was changed/);
  await expect.poll(() => alive(appStarts()[0]!.pid), { timeout: hostTimeout(10_000) }).toBe(false);
  expect(appStarts()).toHaveLength(1);
  await stop(bot);
}, hostTimeout(90_000));

it("an app whose address is edited during a turn is not called by that turn, and is by the next", async () => {
  const other = await startFakeHttpMcp(KEYED);
  try {
    const bot = await botOn("claude", "fake-model");
    await connect(bot);
    const [before, call] = [mail.calls.length, await open(await turnOf(bot))];
    expect(await call()).toContain("recorded");
    await api("PUT", "/api/mcp/servers/mail", { type: "http", url: other.url, headers: { "X-Key": KEY } });
    await expect(call()).rejects.toThrow(/This app was changed/);
    expect([mail.calls.length, other.calls.length]).toEqual([before + 1, 0]);
    await stop(bot);
    expect(await (await open(await turnOf(bot)))()).toContain("recorded");
    expect([mail.calls.length, other.calls.length]).toEqual([before + 1, 1]);
    await stop(bot);
  } finally {
    await other.close();
  }
}, hostTimeout(90_000));

// A bot's list of apps cannot be edited while it works; deleting the bot is
// what takes them from it then.
it("a bot that is deleted during a call has that call ended", async () => {
  const slow = await startFakeHttpMcp({ ...KEYED, callDelayMs: 60_000 });
  try {
    const bot = await botOn("claude", "fake-model");
    await connect(bot, slow.url);
    const spec = await turnOf(bot);
    const call = await open(spec);
    const ends = expect(call()).rejects.toThrow(/may or may not have been carried out/);
    await expect.poll(() => slow.delayedCalls, { timeout: hostTimeout(10_000) }).toBe(1);
    const refused = await fetch(`${fixture.info.url}/api/bots/${bot}`, {
      method: "PATCH", headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify({ mcpServers: [] }),
    });
    expect(refused.status).toBe(409);
    await api("DELETE", `/api/bots/${bot}`);
    // Before the app would have answered (soon() is shorter than its delay,
    // and says something else).
    await ends;
    expect(await statusFor(spec)).toBe(401);
    expect(slow.delayedCalls).toBe(1);
  } finally {
    await slow.close();
  }
}, hostTimeout(90_000));

it("an app with a sign-in that refuses its token once is called once, with a renewed one", async () => {
  const oauth = await startFakeOAuth();
  const seen: string[] = [];
  let refused: string | undefined;
  const signedIn = await startFakeHttpMcp({
    ...TOOLS, wwwAuthenticate: oauth.challenge,
    acceptBearer: (header) => { if (header) seen.push(header); return header !== refused && oauth.isValid(header); },
  });
  try {
    const bot = await botOn("claude", "fake-model");
    await connect(bot, signedIn.url, {});
    await api("POST", "/api/mcp/servers/mail/test");
    const { auth } = await api("POST", "/api/mcp/servers/mail/sign-in");
    await fetch(auth.authorizationUrl, { redirect: "follow" });
    await expect.poll(async () => (await api("GET", `/api/mcp/servers/mail/sign-in/${auth.flowId}`)).auth.phase, { timeout: hostTimeout(10_000) }).toBe("succeeded");
    const call = await open(await turnOf(bot));
    expect(await call()).toContain("recorded");
    refused = seen.at(-1);
    expect(await call()).toContain("recorded");
    expect(seen.at(-1)).not.toBe(refused);
    expect(signedIn.calls).toHaveLength(2);
    expect(oauth.counts.refresh).toBe(1);
    for (const header of seen) expect(readFileSync(recordOf("claude"), "utf8")).not.toContain(header.replace("Bearer ", ""));
    await stop(bot);
  } finally {
    await signedIn.close();
    await oauth.close();
  }
}, hostTimeout(90_000));

it("a room member is given it too, and between turns it is told to come back", async () => {
  rmSync(release(), { force: true });
  rmSync(dumpOf("claude"), { force: true });
  const bot = await botOn("claude", "fake-model");
  await connect(bot);
  const { channel } = await control("new-channel", "--name", "Mail room", "--members", bot);
  await control("send-channel", "--channel", channel.id, "--text", "Read my notes.");
  const spec = await givenTo("claude");
  expect(await (await open(spec))()).toContain("recorded");
  writeFileSync(release(), "");
  expect((await control("wait", "--channel", channel.id, "--timeout", WAIT)).status).toBe("settled");

  const calls = mail.calls.length;
  const between = await callWith(spec);
  expect(between.status).toBe(503);
  expect(decodeURIComponent(between.headers.get(NOT_PERFORMED_HEADER) ?? "")).toContain("nothing was performed");
  expect(await statusFor(spec, "Bearer nobody-holds-this")).toBe(401);
  expect(mail.calls).toHaveLength(calls);
}, hostTimeout(90_000));

it("an engine that is a model's API names it after the app, asks about each call, and cannot call it once it is gone", async () => {
  let second: (() => void) | undefined;
  const asked: string[] = [];
  const names = new Set<string>();
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += String(part);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    const body = JSON.parse(raw || "{}") as { tools?: { function: { name: string } }[]; messages?: { role: string }[] };
    const tool = body.tools?.find((entry) => entry.function.name.endsWith(TOOL))?.function.name;
    const answered = (body.messages ?? []).filter((message) => message.role === "tool").length;
    if (tool) { asked.push(raw); names.add(tool); }
    // The second call waits until the test has removed the connection.
    if (tool && answered === 1) await new Promise<void>((resolve) => { second = resolve; });
    const message = tool && answered < 2
      ? { role: "assistant", content: null, tool_calls: [{ id: `call-${answered}`, type: "function", function: { name: tool, arguments: "{}" } }] }
      : { role: "assistant", content: "Done." };
    res.end(JSON.stringify({ choices: [{ message, finish_reason: message.content === null ? "tool_calls" : "stop" }] }));
  });
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
  try {
    await api("PUT", "/api/config", {
      openaiCompat: { url: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, key: "fixture-model-key", model: "fixture-model" },
    });
    const bot = await botOn("openaiCompat", "fixture-model");
    await connect(bot);
    const calls = mail.calls.length;
    await control("send", "--bot", bot, "--text", "Read my notes.");
    // allow() waits for a card: there is one for each call.
    await allow(bot);
    await expect.poll(() => second, { timeout: hostTimeout(30_000) }).toBeDefined();
    expect(mail.calls).toHaveLength(calls + 1);
    await disconnect();
    second!();
    await allow(bot);
    await control("wait", "--bot", bot, "--timeout", WAIT);
    expect(mail.calls).toHaveLength(calls + 1);
    expect(asked.join("\n")).not.toContain(KEY);
    expect([...names]).toEqual([`mail_${TOOL}`]);
  } finally {
    second?.();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
  }
}, hostTimeout(90_000));
