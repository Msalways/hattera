// A bot's connections that are reached by address, through the real server and
// each family of engines: what the engine is given holds nothing of the app, a
// call with it arrives with the app's key, and it stops with the connection.
// The parts have their own tests in connections/.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";
import type { RemoteMcpSpec } from "./contracts.ts";
import { RemoteMcpClient } from "./mcp-http.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";

const KEY = "fixture-app-key-0123456789";
const PATH = "/api/internal/connections/mail";
const TOOL = "read_notes";
/** The engines that run as a program. Each records what it was started with
 * and then holds its turn open, and the test calls in its place. */
const ENGINES = [
  { id: "claude", driver: "claudeAgent", fake: "fake-claude-cli.ts", env: { FAKE_CLAUDE_MODE: "hang" }, dump: "FAKE_CLAUDE_DUMP", model: "fake-model" },
  { id: "codex", driver: "codex", fake: "fake-codex-app-server.ts", env: { FAKE_CODEX_MODE: "review-hang", FAKE_CODEX_DUMP_TURNS_ONLY: "1" }, dump: "FAKE_CODEX_DUMP", model: "fake-model" },
  { id: "opencodeGo", driver: "opencodeGo", fake: "fake-acp-cli.ts", env: { FAKE_ACP_MODE: "hang" }, dump: "FAKE_ACP_DUMP", model: "fixture/opencode" },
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

const api = async (method: string, path: string, body?: unknown): Promise<any> => {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};
const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
const soon = () => AbortSignal.timeout(20_000);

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
  await expect.poll(found, { timeout: 30_000 }).toBeDefined();
  expect(read()).not.toContain(KEY);
  expect(read()).not.toContain(mail.url);
  return found()!;
}
async function open(spec: RemoteMcpSpec): Promise<() => Promise<string>> {
  const client = new RemoteMcpClient(spec);
  await client.initialize("engine", soon());
  return async () => JSON.stringify(await client.request("tools/call", { name: TOOL, arguments: {} }, soon()));
}

const connect = (bot: string) => api("POST", "/api/mcp/servers", { name: "mail", type: "http", url: mail.url, headers: { "X-Key": KEY }, enabled: true, bots: [bot] });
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
  await expect.poll(open, { timeout: 30_000 }).toBeDefined();
  await api("POST", `/api/threads/${threadId}/respond`, { requestId: await open(), behavior: "allow" });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-app-gateway-"));
  mail = await startFakeHttpMcp({ tools: [{ name: TOOL, inputSchema: { type: "object" } }], requireHeader: { name: "x-key", value: KEY } });
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, ["codex", "opencode"]);
  await api("PUT", "/api/config", { instances: { pi: { driver: "piAgent" } } });
  for (const { id, fake, env, dump } of ENGINES) {
    const cli = join(dir, `${id}.mjs`);
    writeFileSync(cli, [
      "#!/usr/bin/env node",
      "delete process.env.FAKE_ACP_TEXT_REPLY;",
      `Object.assign(process.env, ${JSON.stringify({ ...env, [dump]: dumpOf(id), ...(id === "claude" ? { FAKE_CLAUDE_RELEASE: release() } : {}) })});`,
      `await import(${JSON.stringify(new URL(`./testing/${fake}`, import.meta.url).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", `/api/instances/${id}`, { cli });
  }
}, 90_000);
afterAll(async () => {
  await fixture?.close();
  await mail?.close();
  await removeTempDir(dir);
});

it.each(ENGINES)("$id is given Hattera's address, and the app's key stays here", async ({ id, model }) => {
  const bot = await botOn(id, model);
  await connect(bot);
  await control("send", "--bot", bot, "--text", "Read my notes.");
  const spec = await givenTo(id);
  expect(spec.url).toBe(`${fixture.info.url}${PATH}`);
  const [before, call] = [mail.calls.length, await open(spec)];
  expect(await call()).toContain("recorded");
  expect(mail.calls).toHaveLength(before + 1);
  expect(JSON.stringify(mail.seenHeaders)).not.toContain(spec.headers.Authorization);

  await disconnect();
  await expect(call()).rejects.toThrow(/403/);
  expect(mail.calls).toHaveLength(before + 1);
  await control("interrupt", "--bot", bot);
  expect((await control("wait", "--bot", bot, "--timeout", "30")).target.busy).toBe(false);
}, 90_000);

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
  expect((await control("wait", "--channel", channel.id, "--timeout", "30")).status).toBe("settled");

  const calls = mail.calls.length;
  const ask = async (authorization: string) => (await fetch(spec.url, {
    method: "POST", headers: { ...spec.headers, authorization, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: {} } }),
  })).status;
  expect(await ask(spec.headers.Authorization!)).toBe(503);
  expect(await ask("Bearer nobody-holds-this")).toBe(401);
  expect(mail.calls).toHaveLength(calls);
  await disconnect();
}, 90_000);

it("an engine that is a model's API calls it with the app's key, and cannot once it is gone", async () => {
  let second: (() => void) | undefined;
  const asked: string[] = [];
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += String(part);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    const body = JSON.parse(raw || "{}") as { tools?: { function: { name: string } }[]; messages?: { role: string }[] };
    const tool = body.tools?.find((entry) => entry.function.name.endsWith(TOOL))?.function.name;
    const answered = (body.messages ?? []).filter((message) => message.role === "tool").length;
    if (tool) asked.push(raw);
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
      instances: { openaiCompat: { driver: "openai-compat" } },
    });
    const bot = await botOn("openaiCompat", "fixture-model");
    await connect(bot);
    const calls = mail.calls.length;
    await control("send", "--bot", bot, "--text", "Read my notes.");
    // Each call is asked about, as it was before.
    await allow(bot);
    await expect.poll(() => second, { timeout: 30_000 }).toBeDefined();
    expect(mail.calls).toHaveLength(calls + 1);
    await disconnect();
    second!();
    await allow(bot);
    await control("wait", "--bot", bot, "--timeout", "30");
    expect(mail.calls).toHaveLength(calls + 1);
    expect(asked.join("\n")).not.toContain(KEY);
  } finally {
    second?.();
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
  }
}, 90_000);
