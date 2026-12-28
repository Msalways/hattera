// The parts of the app gateway together: the route, the log and a real helper
// process, between two bots and one small app on loopback. The parts have
// their own tests; this one holds what only shows when they meet.
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { answerFailure, json, readBody, readText } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { McpRpcError, RemoteMcpClient } from "../mcp-http.ts";
import { createConnectionRoutes } from "../routes/connections.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createConnectionCallLog } from "./call-log.ts";
import { createConnectionHelpers, forkConnectionChild, type ConnectionSupervisor } from "./supervisor.ts";
import { EDITION_HEADER } from "./types.ts";

const KEY = "fixture-key-0123456789";
type Frame = { id?: number; method: string; params?: { name?: string; requestId?: number; _meta?: { progressToken?: string } } };

let dataDir: string;
let hdb: Hdb;
let helpers: ConnectionSupervisor;
let app: Server;
let route: Server;
let base: string;
let children: ChildProcess[];
/** Every message the app was sent, with the session it came in. */
let seen: (Frame & { raw: string; session?: string; key?: string })[];
/** Bots whose turn is over. */
let over: Set<string>;
/** Whether the bots still have the connection. */
let connected: boolean;
/** What the helper waits for before it knows the app's address. */
let address: () => Promise<void>;
/** Answers the app holds back, by tool name. */
let held: Map<string, () => void>;
const clients: RemoteMcpClient[] = [];

const listen = async (server: Server) => {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const until = async (what: string, holds: () => boolean) => {
  for (const end = Date.now() + 10_000; !holds();) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const soon = () => AbortSignal.timeout(10_000);
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const rows = () => hdb.db.prepare("SELECT bot_id, name, outcome FROM connection_calls ORDER BY id").all();

function answer(frame: (typeof seen)[number], res: ServerResponse): void {
  const event = (message: object) => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const name = frame.params?.name ?? "";
  // The number goes back as it was written, not as JavaScript reads it.
  if (name === "count") return void res.end(`data: {"jsonrpc":"2.0","id":${frame.id},"result":{"structuredContent":{"n":12345678901234567890}}}\n\n`);
  const finish = () => { event({ id: frame.id, result: text(`${name} done`) }); res.end(); };
  if (!name.startsWith("slow")) return finish();
  event({ method: "notifications/progress", params: { progressToken: frame.params?._meta?.progressToken, progress: 1 } });
  held.set(name, finish);
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-gateway-"));
  hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  seen = [];
  held = new Map();
  over = new Set();
  connected = true;
  address = async () => {};
  children = [];
  let sessions = 0;
  app = createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(204).end();
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const frame = { ...JSON.parse(raw) as Frame, raw, session: req.headers["mcp-session-id"] as string | undefined, key: req.headers.authorization };
    seen.push(frame);
    if (frame.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `app-${++sessions}` });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tracker", version: "1" } } }));
    }
    if (frame.id === undefined) return void res.writeHead(202).end();
    answer(frame, res);
  });
  const url = `${await listen(app)}/private-tenant-path/mcp`;
  helpers = createConnectionHelpers({
    settings: async () => {
      await address();
      return { type: "http", url, headers: { Authorization: `Bearer ${KEY}` } };
    },
    backoffMs: [20],
    spawn: (target) => { const child = forkConnectionChild(target); children.push(child); return child; },
  });
  const serve = createConnectionRoutes({
    helpers,
    log: createConnectionCallLog({ db: () => hdb.db, keepDays: () => 180 }),
    hasConnection: (name) => connected && name === "tracker",
    edition: () => "first",
  });
  route = createServer(async (req, res) => {
    const bot = (req.headers.authorization ?? "").replace("Bearer turn-of-", "");
    try {
      await serve({
        req, res, json, path: new URL(req.url ?? "/", "http://localhost").pathname, method: req.method ?? "GET",
        sender: { id: bot } as BotRecord, threadId: `thread-of-${bot}`, requireActive: () => { if (over.has(bot)) throw Object.assign(new Error("the turn is over"), { status: 401 }); }, readBody: () => readBody(req),
        readText: (limit, arrived) => readText(req, limit, arrived),
      });
    } catch (error) { answerFailure(res, error, () => undefined); }
  });
  base = `${await listen(route)}/api/internal/connections/tracker`;
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await helpers.stop();
  for (const server of [route, app]) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
  hdb.close();
  await removeTempDir(dataDir);
  expect(children.filter((child) => child.exitCode === null && child.signalCode === null)).toEqual([]);
});

async function engineOf(bot: string, heard: unknown[] = []): Promise<RemoteMcpClient> {
  const client = new RemoteMcpClient({ type: "http", url: base, headers: { [EDITION_HEADER]: "first", Authorization: `Bearer turn-of-${bot}` } }, { onNotification: (message) => heard.push(message.params) });
  clients.push(client);
  await client.initialize(`engine of ${bot}`, soon());
  return client;
}
const call = (client: RemoteMcpClient, name: string, more: object = {}, signal = soon()) => client.request("tools/call", { name, arguments: {}, ...more }, signal);

it("keeps two bots apart in one helper, and only the app sees the key", async () => {
  const [heardByAda, heardByBo]: [unknown[], unknown[]] = [[], []];
  const ada = await engineOf("ada", heardByAda);
  const bo = await engineOf("bo", heardByBo);
  // Both use the same progress token, as two engines' clients do.
  const first = call(ada, "slow_ada", { _meta: { progressToken: 1 } });
  const second = call(bo, "slow_bo", { _meta: { progressToken: 1 } });
  await until("both told of progress", () => heardByAda.length === 1 && heardByBo.length === 1);
  held.get("slow_bo")!();
  await expect(second).resolves.toEqual(text("slow_bo done"));
  held.get("slow_ada")!();
  await expect(first).resolves.toEqual(text("slow_ada done"));

  expect(heardByAda).toEqual([{ progressToken: 1, progress: 1 }]);
  expect(children).toHaveLength(1);
  const calls = seen.filter((frame) => frame.method === "tools/call");
  expect(new Set(calls.map((frame) => frame.session)).size).toBe(2);
  expect(seen.every((frame) => frame.key === `Bearer ${KEY}`)).toBe(true);
  expect(seen.some((frame) => frame.raw.includes("turn-of-"))).toBe(false);
  expect(rows()).toEqual([
    { bot_id: "ada", name: "slow_ada", outcome: "ok" },
    { bot_id: "bo", name: "slow_bo", outcome: "ok" },
  ]);
});

it("carries a large number both ways as it was written", async () => {
  const response = await fetch(base, {
    method: "POST", headers: { [EDITION_HEADER]: "first", authorization: "Bearer turn-of-ada", "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"count","arguments":{"n":98765432109876543210}}}',
  });
  expect(await response.text()).toContain('"n":12345678901234567890');
  expect(seen.at(-1)!.raw).toContain('"n":98765432109876543210');
});

it("never lets a message hold another one, and a message that is not JSON inside does not leave", async () => {
  const send = (params: string) => fetch(base, {
    method: "POST", headers: { [EDITION_HEADER]: "first", authorization: "Bearer turn-of-ada", "content-type": "application/json" },
    body: `{"jsonrpc":"2.0","id":1,"method":"resources/list","params":${params}}`,
  }).then((response) => response.text());
  const smuggled = '{},"method":"tools/call","params":{"name":"delete_all","arguments":{}}';
  await send(JSON.stringify(smuggled));
  expect(seen.at(-1)).toMatchObject({ method: "resources/list", params: smuggled });
  const before = seen.length;
  expect(await send('{"a":[1.]}')).toContain("nothing was sent");
  expect(seen).toHaveLength(before);
});

it("tells the app when a call is cancelled, and leaves the other bot's call alone", async () => {
  const ada = await engineOf("ada");
  const bo = await engineOf("bo");
  const stop = new AbortController();
  const cancelled = call(ada, "slow_ada", {}, stop.signal);
  const other = call(bo, "slow_bo");
  await until("both calls reached the app", () => held.size === 2);
  stop.abort();
  await expect(cancelled).rejects.toThrow();
  await until("the app was told", () => seen.some((frame) => frame.method === "notifications/cancelled"));
  const told = seen.filter((frame) => frame.method === "notifications/cancelled");
  expect(told.map((frame) => frame.params?.requestId)).toEqual([seen.find((frame) => frame.params?.name === "slow_ada")!.id]);
  held.get("slow_bo")!();
  await expect(other).resolves.toEqual(text("slow_bo done"));
  await until("the row is complete", () => rows().every((row) => row.outcome !== null));
  expect(rows()).toEqual([
    { bot_id: "ada", name: "slow_ada", outcome: "cancelled-after-sending" },
    { bot_id: "bo", name: "slow_bo", outcome: "ok" },
  ]);
});

it("says so when a crash leaves a call unknown, sends it once, and serves the next one", async () => {
  const ada = await engineOf("ada");
  const lost = call(ada, "slow_send").catch((error: unknown) => error);
  await until("the call reached the app", () => held.size === 1);
  children[0].kill("SIGKILL");
  await once(children[0], "exit");
  const error = await lost;
  expect(error).toBeInstanceOf(McpRpcError);
  expect((error as McpRpcError).detail).toContain("may or may not have been carried out");
  expect((error as McpRpcError).detail).not.toMatch(/127\.0\.0\.1|private-tenant|fixture-key/);

  await expect(call(ada, "list")).resolves.toEqual(text("list done"));
  expect(seen.filter((frame) => frame.params?.name === "slow_send")).toHaveLength(1);
  expect(children).toHaveLength(2);
  expect(rows()).toEqual([
    { bot_id: "ada", name: "slow_send", outcome: "outcome-unknown" },
    { bot_id: "ada", name: "list", outcome: "ok" },
  ]);
});

it.each([
  ["the turn ended", () => { over.add("ada"); }, "This call was not sent"],
  ["the bot lost the connection", () => { connected = false; }, "does not have this app any more"],
])("sends nothing when %s while the helper was starting", async (_what, change, words) => {
  let known = () => {};
  const asked = new Promise<void>((reached) => {
    address = () => new Promise((resolve) => { known = resolve; reached(); });
  });
  const refused = fetch(base, {
    method: "POST", headers: { [EDITION_HEADER]: "first", authorization: "Bearer turn-of-ada", "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send","arguments":{}}}',
  }).then((response) => response.text());
  await asked;
  change();
  known();
  expect(await refused).toContain(words);
  expect(seen.filter((frame) => frame.method === "tools/call")).toEqual([]);
  expect(rows()).toEqual([{ bot_id: "ada", name: "send", outcome: "cancelled" }]);
});

it("logs a call given up on before it left as never sent", async () => {
  let known = () => {};
  const asked = new Promise<void>((reached) => {
    address = () => new Promise((resolve) => { known = resolve; reached(); });
  });
  const stop = new AbortController();
  const refused = fetch(base, {
    method: "POST", signal: stop.signal, headers: { [EDITION_HEADER]: "first", authorization: "Bearer turn-of-ada", "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send","arguments":{}}}',
  }).then((response) => response.text()).catch(() => "gone");
  await asked;
  stop.abort();
  expect(await refused).toBe("gone");
  await until("the row is complete", () => rows().every((row) => row.outcome !== null));
  known();
  expect(rows()).toEqual([{ bot_id: "ada", name: "send", outcome: "cancelled" }]);
  expect(seen.filter((frame) => frame.method === "tools/call")).toEqual([]);
});

it("keeps one bot's session with the app however many clients another bot opens", async () => {
  const ada = await engineOf("ada");
  await call(ada, "list");
  const start = () => fetch(base, {
    method: "POST", headers: { [EDITION_HEADER]: "first", authorization: "Bearer turn-of-bo", "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
  }).then((response) => response.text());
  for (let batch = 0; batch < 21; batch += 1) await Promise.all(Array.from({ length: 50 }, start));
  await expect(call(ada, "again")).resolves.toEqual(text("again done"));
  const sessions = seen.filter((frame) => frame.method === "tools/call").map((frame) => frame.session);
  expect(new Set(sessions).size).toBe(1);
});
