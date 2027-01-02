// What the server gives an engine in place of an app's address, and what the
// gateway knows of a connection when a call comes in. With real helpers, a
// real sign-in and small apps on loopback; the server around it is a stand-in.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { McpServerSpec, RemoteMcpSpec } from "../contracts.ts";
import { answerFailure, json, readBody, readText } from "../harness/http.ts";
import { openHdb } from "../hdb/open.ts";
import { RemoteMcpClient } from "../mcp-http.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { setCliWorkspaceEnv } from "../procs.ts";
import { LookingSource } from "../routine-events/looking/source.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeHttpMcpOptions } from "../testing/fake-http-mcp-server.ts";
import { startFakeOAuth, type FakeOAuth, type FakeOAuthOptions } from "../testing/fake-oauth-server.ts";
import { betweenTurns, createConnectionGateway, onlyReads, type ConnectionGateway } from "./gateway.ts";
import type { MissingApp } from "./missing.ts";
import { forkConnectionChild } from "./supervisor.ts";
import { BUDGET_HEADER, connectionIdentity, EDITION_HEADER, SEARCHED_HEADER } from "./types.ts";

const KEY = "fixture-key-0123456789";
const BEARER = "bearer-of-the-conversation";
/** Another bot's, which has every connection there is. */
const BO = "bearer-of-bo";
const NOTES: McpServerSpec = { command: "node", args: ["notes.mjs"], env: { TOKEN: "for-the-command" } };

let dir: string;
let origin: string;
let server: Server;
let gateway: ConnectionGateway;
let signIn: McpOAuthManager;
/** Every connection there is, and those the bot has. */
let configured: Record<string, McpServerSpec>;
let own: Set<string>;
let children: ChildProcess[];
let closing: (() => Promise<unknown>)[];
/** The connections said to have changed, in order. */
let told: string[];
/** Threads with a turn that runs. */
let working: Set<string>;
/** How far the gateway's clock is ahead. */
let ahead: number;
/** Where calls are logged, in the test that looks at it. */
let logged: DatabaseSync | null = null;
const clients: RemoteMcpClient[] = [];

const soon = () => AbortSignal.timeout(10_000);
const serversOf = () => Object.fromEntries(Object.entries(configured).filter(([name]) => own.has(name)));
const mount = () => gateway.mount(serversOf(), () => BEARER);
const urlOf = (servers: Record<string, McpServerSpec>, name: string) => servers[name] as RemoteMcpSpec;

async function app(options: FakeHttpMcpOptions = {}): Promise<FakeHttpMcp> {
  const fake = await startFakeHttpMcp({ tools: [{ name: "read_notes" }], ...options });
  closing.push(() => fake.close());
  return fake;
}
/** The engine's side, with nothing but what it was given. */
async function engine(name = "mail", bearer = BEARER): Promise<RemoteMcpClient> {
  const client = new RemoteMcpClient(urlOf(await gateway.mount(bearer === BO ? configured : serversOf(), () => bearer), name));
  clients.push(client);
  await client.initialize("engine", soon());
  return client;
}
const call = (client: RemoteMcpClient) => client.request("tools/call", { name: "read_notes", arguments: {} }, soon());

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-gateway-"));
  configured = {};
  own = new Set(["mail", "notes", "docs"]);
  children = [];
  closing = [];
  told = [];
  working = new Set();
  ahead = 0;
  server = createServer(async (req, res) => {
    const bot = { [`Bearer ${BEARER}`]: "ada", [`Bearer ${BO}`]: "bo" }[req.headers.authorization ?? ""];
    if (!bot) return json(res, 401, { error: "unauthorized" });
    try {
      await gateway.route({
        req, res, json, path: new URL(req.url ?? "/", "http://localhost").pathname, method: req.method ?? "GET",
        sender: { id: bot } as BotRecord, threadId: "thread", requireActive: () => undefined,
        readBody: () => readBody(req), readText: (limit, arrived) => readText(req, limit, arrived),
      });
    } catch (error) { answerFailure(res, error, () => undefined); }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  signIn = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), onChange: (name) => gateway.signInChanged(name) });
  gateway = createConnectionGateway({
    origin, signIn, serversOf: (botId) => (botId === "ada" ? serversOf() : configured), server: (name) => configured[name], onChange: (name) => told.push(name),
    working: ({ threadId }) => working.has(threadId),
    openingMs: { first: 1_500, again: 400, noted: 200 },
    log: { db: () => logged, keepDays: () => 180 },
    helpers: { lookMs: 500, now: () => Date.now() + ahead, spawn: (url) => { const child = forkConnectionChild(url); children.push(child); return child; } },
  });
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await gateway.stop();
  signIn.dispose();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  for (const close of closing) await close();
  await removeTempDir(dir);
  expect(children.filter((child) => child.exitCode === null && child.signalCode === null)).toEqual([]);
});

describe("what an engine is given", () => {
  it("is Hattera's address and the conversation's bearer, and nothing of the app's", async () => {
    configured = { mail: { type: "sse", url: "https://mail.example.test/tenant-7/mcp", headers: { "X-Key": KEY } }, notes: NOTES };
    let asked = 0;
    const given = await gateway.mount(serversOf(), () => { asked += 1; return BEARER; });
    expect(Object.keys(given)).toEqual(["mail", "notes"]);
    expect(given.mail).toMatchObject({ type: "http", url: `${origin}/api/internal/connections/mail`, headers: { Authorization: `Bearer ${BEARER}` } });
    expect(given.notes).toMatchObject({ type: "http", url: `${origin}/api/internal/connections/notes`, headers: { Authorization: `Bearer ${BEARER}` } });
    expect(JSON.stringify(given)).not.toMatch(/example\.test|tenant-7|fixture-key|notes\.mjs|for-the-command/);
    expect(asked).toBe(1);
  });

  it("is known by what it is now, whoever's bearer goes with it, and only while the bot has it", async () => {
    configured = { mail: { type: "http", url: "https://a.example.test/mcp", headers: {} }, notes: NOTES };
    const now = (name: string) => gateway.identity(name, "ada");
    const first = await gateway.mount(serversOf(), () => "one");
    expect(connectionIdentity((await gateway.mount(serversOf(), () => "after-a-stop")).mail!)).toBe(now("mail"));
    expect([connectionIdentity(first.mail!), connectionIdentity(first.notes!)]).toEqual([now("mail"), now("notes")]);
    gateway.signInChanged("mail");
    expect(now("mail")).not.toBe(connectionIdentity(first.mail!));
    own.delete("mail");
    expect([now("mail"), now("nothing")]).toEqual([undefined, undefined]);
  });

  it("asks for no bearer when there is no connection", async () => {
    expect(await gateway.mount(serversOf(), () => { throw new Error("asked"); })).toEqual({});
  });

  it("stays the same from turn to turn, and differs once the app behind the name is another", async () => {
    configured = { mail: { type: "http", url: "https://a.example.test/mcp", headers: {} }, docs: { type: "http", url: "https://d.example.test/mcp", headers: {} } };
    const first = await mount();
    expect(await mount()).toEqual(first);
    const edited = async (change: () => void) => {
      const before = await mount();
      change();
      const after = await mount();
      expect(after.docs).toEqual(first.docs);
      expect(urlOf(after, "mail").url).toBe(urlOf(before, "mail").url);
      return urlOf(after, "mail").headers[EDITION_HEADER] !== urlOf(before, "mail").headers[EDITION_HEADER];
    };
    expect(await edited(() => { configured.mail = { type: "http", url: "https://b.example.test/mcp", headers: {} }; })).toBe(true);
    expect(await edited(() => { gateway.recheck(); })).toBe(false);
    // Switched off and on again, or not allowed for a while.
    expect(await edited(() => { const { mail } = configured; delete configured.mail; gateway.recheck(); configured.mail = mail!; })).toBe(true);
    expect(await edited(() => { gateway.signInChanged("mail"); })).toBe(true);
  });
});

describe("a bot's connections whose tools are too many together", () => {
  const ada = { botId: "ada", threadId: "thread" };
  const http = (url: string, headers: Record<string, string> = {}): McpServerSpec => ({ type: "http", url, headers });
  const tools = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => ({ name: `${prefix}_${at}`, description: "x".repeat(600), inputSchema: { type: "object" } }));
  const marked = (given: Record<string, McpServerSpec>) => Object.entries(given).filter(([, server]) => "url" in server && server.headers[SEARCHED_HEADER]).map(([name]) => name);
  const lists = (from: FakeHttpMcp) => from.toolsLists;
  /** What a turn's engine is given once the connections are open. */
  const opened = async () => {
    const given = await mount();
    await gateway.open(ada, Object.keys(configured), given);
    return given;
  };

  it("are marked to be searched, in every turn alike, after they were counted once", async () => {
    const [mail, notes, docs] = [await app({ tools: tools("mail", 30) }), await app({ tools: tools("notes", 30) }), await app({ tools: tools("docs", 5) })];
    configured = { mail: http(mail.url), notes: http(notes.url), docs: http(docs.url) };
    const given = await opened();
    const first = await gateway.listed(ada, given);
    // The small one stays listed.
    expect(marked(first)).toEqual(["notes"]);
    expect(Object.keys(first)).toEqual(Object.keys(given));
    expect(connectionIdentity(first.notes!)).toBe(gateway.identity("notes", "ada"));
    expect(await gateway.listed({ ...ada, threadId: "another" }, given)).toEqual(first);
    expect([lists(mail), lists(notes), lists(docs)]).toEqual([1, 1, 1]);
    // Its settings changed, so it may be another app.
    configured.docs = http(docs.url, { "X-Changed": "yes" });
    await gateway.listed(ada, await opened());
    expect([lists(mail), lists(docs)]).toEqual([1, 2]);
  });

  it("are counted by the tools this bot may use", async () => {
    const [mail, notes] = [await app({ tools: tools("mail", 30) }), await app({ tools: tools("notes", 30) })];
    configured = { mail: http(mail.url), notes: http(notes.url) };
    const given = await opened();
    expect(marked(await gateway.listed(ada, given))).toEqual(["notes"]);
    expect(marked(await gateway.listed(ada, given, (server, name) => server === "mail" || name === "notes_1"))).toEqual([]);
    // What Hattera itself shows this bot takes from the same limit.
    expect(marked(await gateway.listed(ada, given, () => true, { tools: 30, chars: 30_000 }))).toEqual(["mail", "notes"]);
  });

  it("do not hold the turn for one that does not say its tools", async () => {
    const mail = await app({ tools: tools("mail", 45) });
    const silent = createServer(() => { /* never answers */ });
    await new Promise<void>((ready) => silent.listen(0, "127.0.0.1", ready));
    closing.push(() => new Promise<void>((done) => { silent.closeAllConnections(); silent.close(() => done()); }));
    configured = { mail: http(mail.url), docs: http(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`) };
    const given = await opened();
    const before = Date.now();
    expect(marked(await gateway.listed(ada, given))).toEqual(["mail"]);
    expect(Date.now() - before).toBeLessThan(1_300);
  });
});

describe("the apps a turn goes on without", () => {
  const ada = { botId: "ada", threadId: "thread" };
  const http = (url: string): McpServerSpec => ({ type: "http", url, headers: {} });

  it("are named once in a conversation, and again after a change", async () => {
    const [mail, strict] = [await app(), await app({ requireHeader: { name: "x-key", value: KEY } })];
    configured = { mail: http(mail.url), docs: http(strict.url), notes: { command: join(dir, "is-not-there"), args: [], env: {} } };
    const wanted = ["mail", "docs", "notes", "waits-for-a-sign-in"];
    const open = async (caller = ada) => gateway.open(caller, wanted, await mount());
    const missing = [{ name: "docs", why: "sign-in" }, { name: "notes", why: "unreachable" }, { name: "waits-for-a-sign-in", why: "sign-in" }];
    expect(await open()).toEqual({ missing, news: missing });
    expect(await open()).toEqual({ missing, news: [] });
    expect((await open({ ...ada, threadId: "another" })).news).toEqual(missing);
    // What a person changed did not help, or did.
    configured.docs = { ...http(strict.url), headers: { "X-Key": "wrong" } } as McpServerSpec;
    expect((await open()).news).toEqual([missing[0]]);
    configured.docs = { ...http(strict.url), headers: { "X-Key": KEY } } as McpServerSpec;
    expect(await open()).toEqual({ missing: missing.slice(1), news: [] });
    // It worked in between.
    await strict.close();
    gateway.signInChanged("docs");
    expect((await open()).news).toEqual([{ name: "docs", why: "unreachable" }]);
  });

  /** An app that answers after `state.after`, or never, and refuses to list its
   * tools with the error `state.refuses`. */
  async function slowApp(after: number | undefined) {
    const state = { after, asked: 0, refuses: undefined as number | undefined };
    const slow = createServer((req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      void readBody(req).then((frame: { id?: number; method?: string }) => {
        if (frame.id === undefined) return void res.writeHead(202).end();
        state.asked += 1;
        const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } };
        const answer = frame.method === "tools/list" && state.refuses ? { error: { code: state.refuses, message: "No list" } } : { result };
        if (state.after !== undefined) setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...answer })), state.after);
      });
    });
    await new Promise<void>((ready) => slow.listen(0, "127.0.0.1", ready));
    closing.push(() => new Promise<void>((done) => { slow.closeAllConnections(); slow.close(() => done()); }));
    configured = { mail: http(`http://127.0.0.1:${(slow.address() as AddressInfo).port}`) };
    return state;
  }
  let chats = 0;
  /** A new conversation's turn: what it goes without, and after how long. */
  async function turn(waits?: (names: string[]) => void) {
    const before = Date.now();
    const { missing, news } = await gateway.open({ ...ada, threadId: `chat-${++chats}` }, Object.keys(configured), await mount(), { waits });
    return { missing: missing.length, news: news.length, ms: Date.now() - before };
  }

  it("does not hold a turn that is stopped", async () => {
    const slow = await slowApp(undefined);
    const stopped = gateway.open(ada, ["mail"], await mount());
    await expect.poll(() => slow.asked).toBe(1);
    gateway.endPrograms("thread");
    // Nobody is told of what a stopped turn did not wait for.
    expect(await stopped).toEqual({ missing: [{ name: "mail", why: "unreachable" }], news: [] });
    // Nor does it say anything of the app.
    expect((await turn()).ms).toBeGreaterThan(1_400);
  });

  it("does not hold any conversation's turn as long as the first one, until it was opened or changed", async () => {
    const slow = await slowApp(undefined);
    const first = await turn();
    expect([first.missing, first.news]).toEqual([1, 1]);
    expect(first.ms).toBeGreaterThan(1_400);
    // Everybody is told in their own conversation.
    const second = await turn();
    expect([second.missing, second.news]).toEqual([1, 1]);
    expect(second.ms).toBeLessThan(1_200);
    slow.after = 0;
    expect((await turn()).missing).toBe(0);
    slow.after = undefined;
    expect((await turn()).ms).toBeGreaterThan(1_400);
    expect((await turn()).ms).toBeLessThan(1_200);
    configured.mail = { ...configured.mail, headers: { "X-Changed": "yes" } } as McpServerSpec;
    expect((await turn()).ms).toBeGreaterThan(1_400);
  }, 30_000);

  it("counts one that opened after the turn had stopped waiting for it", async () => {
    const slow = await slowApp(undefined);
    await turn();
    slow.after = 700;
    expect((await turn()).missing).toBe(1);
    // It takes no less now, and there is time for it again.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect((await turn()).missing).toBe(0);
  }, 30_000);

  it("are also those that open and do not list their tools: told when the engine asks, once, and to the bot from its next turn on", async () => {
    const mail = await slowApp(0);
    const said: MissingApp[] = [];
    const open = async () => gateway.open(ada, ["mail"], await mount(), { unlisted: (app) => said.push(app) });
    const list = async () => (await engine()).request("tools/list", {}, soon());
    const none = { missing: [], news: [] };
    expect(await open()).toEqual(none);
    await list();
    // It knows no such request: an app without tools.
    mail.refuses = -32601;
    await expect(list()).rejects.toThrow();
    expect([said, await open()]).toEqual([[], none]);
    mail.refuses = -32000;
    for (let time = 0; time < 2; time += 1) await expect(list()).rejects.toThrow();
    expect(said).toEqual([{ name: "mail", why: "tools" }]);
    expect(await open()).toEqual({ missing: said, news: [] });
    expect(await open()).toEqual({ missing: said, news: [] });
    // It is asked again in each turn, and is there once it answers.
    mail.refuses = undefined;
    expect(await open()).toEqual(none);
    mail.refuses = -32000;
    await expect(list()).rejects.toThrow();
    expect(said).toHaveLength(2);
    // It did open: no turn waits less for it.
    await open();
    mail.after = undefined;
    expect((await turn()).ms).toBeGreaterThan(1_400);
  }, 30_000);

  it("are not those whose tools the engine no longer waited for", async () => {
    const mail = await slowApp(0);
    const said: MissingApp[] = [];
    await gateway.open(ada, ["mail"], await mount(), { unlisted: (app) => said.push(app) });
    const client = await engine();
    mail.after = undefined;
    const asked = mail.asked;
    const stop = new AbortController();
    const listing = client.request("tools/list", {}, stop.signal).catch(() => undefined);
    await expect.poll(() => mail.asked).toBeGreaterThan(asked);
    stop.abort();
    await listing;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(said).toEqual([]);
  });

  it("are named while a turn waits for them, when that takes a while", async () => {
    const slow = await slowApp(0);
    const quick = await app();
    configured.docs = http(quick.url);
    // With both helpers running, so that only the app is slow.
    await turn();
    const said: string[][] = [];
    slow.after = 700;
    expect((await turn((names) => said.push(names))).missing).toBe(0);
    expect(said).toEqual([["mail"]]);
    slow.after = 0;
    await turn((names) => said.push(names));
    expect(said).toHaveLength(1);
  });

  it("are opened in the session the engine gets", async () => {
    const mail = await app();
    configured = { mail: http(mail.url) };
    expect(await gateway.open(ada, ["mail"], await mount())).toEqual({ missing: [], news: [] });
    const client = await engine();
    await call(client);
    expect(mail.initializes).toHaveLength(1);
  });
});

describe("a call", () => {
  it("reaches the app with the app's own headers, and stops with the connection", async () => {
    const mail = await app({ requireHeader: { name: "x-key", value: KEY } });
    configured = { mail: { type: "http", url: mail.url, headers: { "X-Key": KEY } } };
    const client = await engine();
    expect(JSON.stringify(await call(client))).toContain("recorded");
    expect(mail.calls).toHaveLength(1);
    expect(JSON.stringify(mail.seenHeaders)).not.toContain(BEARER);

    own.delete("mail");
    await expect(call(client)).rejects.toThrow(/does not have this app any more/);
    own.add("mail");
    expect(JSON.stringify(await call(client))).toContain("recorded");
    delete configured.mail;
    gateway.recheck();
    await expect(call(client)).rejects.toThrow(/does not have this app any more/);
    expect(mail.calls).toHaveLength(2);
  });

  it("goes to the app that is configured now, also when nobody told of the change", async () => {
    const [mail, other] = [await app(), await app()];
    configured = { mail: { type: "http", url: mail.url, headers: {} } };
    await call(await engine());
    configured = { mail: { type: "http", url: other.url, headers: {} } };
    await call(await engine());
    expect([mail.calls.length, other.calls.length]).toEqual([1, 1]);
  });

  it("under way when its connection is removed ends, and says that it may have been carried out", async () => {
    const mail = await app({ callDelayMs: 1_500 });
    configured = { mail: { type: "http", url: mail.url, headers: {} } };
    const client = await engine();
    const ends = expect(call(client)).rejects.toThrow(/may or may not have been carried out/);
    await expect.poll(() => mail.delayedCalls).toBe(1);
    delete configured.mail;
    gateway.recheck();
    await ends;
  });
});

describe("an app that is changed during a turn", () => {
  const to = (fake: FakeHttpMcp): Record<string, McpServerSpec> => ({ mail: { type: "http", url: fake.url, headers: {} } });

  it.each([["told", () => gateway.recheck()], ["not told", () => undefined]])("is not called by what was given for the one before (%s)", async (_how, tell) => {
    const [before, after] = [await app(), await app()];
    configured = to(before);
    const client = await engine();
    await call(client);
    configured = to(after);
    tell();
    await expect(call(client)).rejects.toThrow(/This app was changed, so nothing was performed\. It can be used again in the next turn\./);
    await expect(client.request("tools/list", undefined, soon())).rejects.toThrow(/This app was changed/);
    expect([before.calls.length, after.calls.length]).toEqual([1, 0]);
    expect(after.seenHeaders).toEqual([]);
    // The next turn is given the one that is there now.
    await call(await engine());
    expect(after.calls).toHaveLength(1);
  });

  it("is not called without its edition either", async () => {
    const mail = await app();
    configured = to(mail);
    const { url, headers: { [EDITION_HEADER]: _left, ...headers } } = urlOf(await mount(), "mail");
    const client = new RemoteMcpClient({ type: "http", url, headers });
    clients.push(client);
    await expect(client.initialize("engine", soon())).rejects.toThrow(/This app was changed/);
    expect(mail.seenHeaders).toEqual([]);
  });

  it("while an engine is being given it, is given as it was before, and not called so", async () => {
    const mail = await app();
    configured = to(mail);
    const giving = mount();
    gateway.signInChanged("mail");
    const client = new RemoteMcpClient(urlOf(await giving, "mail"));
    clients.push(client);
    await expect(client.initialize("engine", soon())).rejects.toThrow(/This app was changed/);
  });

  it("is said to have changed each time, whether it is reached by address or is a program", async () => {
    configured = { ...to(await app()), notes: NOTES, docs: { type: "http", url: "https://d.example.test/mcp", headers: {} } };
    await mount();
    expect(told).toEqual([]);
    for (const change of [
      () => { configured.mail = { type: "http", url: "https://b.example.test/mcp", headers: {} }; },
      () => { configured.mail = { type: "http", url: "https://c.example.test/mcp", headers: {} }; },
      () => { delete configured.mail; },
      () => undefined,
      () => { configured.notes = { ...NOTES, args: ["other.mjs"] } as McpServerSpec; },
    ]) { change(); gateway.recheck(); }
    expect(told).toEqual(["mail", "mail", "mail", "notes"]);
  });
});

describe("an app that is taken from a bot", () => {
  it("ends the call that bot has under way, and no other bot's", async () => {
    const mail = await app({ callDelayMs: 1_500 });
    configured = { mail: { type: "http", url: mail.url, headers: {} } };
    const [hers, his] = [await engine(), await engine("mail", BO)];
    const ends = expect(call(hers)).rejects.toThrow(/may or may not have been carried out/);
    const goesOn = call(his);
    await expect.poll(() => mail.delayedCalls).toBe(2);
    // Another change of the bot, which has the app still, ends nothing.
    gateway.recheckBot("ada");
    own.delete("mail");
    gateway.recheckBot("ada");
    await ends;
    expect(JSON.stringify(await goesOn)).toContain("recorded");
    expect(told).toEqual([]);
  });
});

describe("an app that is a program", () => {
  /** Writes down where it runs, waits for a word, and answers with a count or a
   * large text. */
  const PROGRAM = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const note = (what) => appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, ...what }) + "\\n");
note({ folder: process.cwd(), key: process.env.NOTES_KEY, display: process.env.DISPLAY, email: process.env.GIT_CONFIG_VALUE_1 });
let count = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  if (method === "initialize") say({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
  if (method === "tools/list") say({ tools: [{ name: "list_notes" }, { name: "add" }] });
  if (method !== "tools/call") return;
  note({ called: params.name });
  if (params.name !== "wait") say({ content: [{ type: "text", text: params.name === "large" ? "row ".repeat(10000) : "count " + ++count }] });
});
`;
  type Noted = { pid: number; folder?: string; key?: string; display?: string; email?: string; called?: string };
  const log = () => join(dir, "notes.log");
  const noted = () => (existsSync(log()) ? readFileSync(log(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Noted) : []);
  const starts = () => noted().filter((entry) => entry.folder);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const running = () => starts().filter(({ pid }) => alive(pid)).length;
  const use = (client: RemoteMcpClient, name: string) => client.request("tools/call", { name, arguments: {} }, soon());
  const program = (key = KEY): McpServerSpec => ({ command: process.execPath, args: [join(dir, "notes.mjs"), log()], env: { NOTES_KEY: key } });
  const folder = (name: string) => { mkdirSync(join(dir, name), { recursive: true }); return realpathSync(join(dir, name)); };
  const ada = { botId: "ada", threadId: "thread" };
  beforeEach(() => {
    writeFileSync(join(dir, "notes.mjs"), PROGRAM);
    configured = { notes: program() };
  });

  it("is reached like any other, runs in the folder of the turn, and keeps its state for the next one", async () => {
    gateway.worksIn(ada, folder("project"), false);
    const client = await engine("notes");
    expect(JSON.stringify(await use(client, "add"))).toContain("count 1");
    // The engine is started anew for the next turn, in the same folder.
    gateway.worksIn(ada, folder("project"), false);
    expect(JSON.stringify(await use(await engine("notes"), "add"))).toContain("count 2");
    expect(starts()).toMatchObject([{ folder: folder("project"), key: KEY }]);
    gateway.worksIn(ada, folder("other"), false);
    expect(JSON.stringify(await use(client, "add"))).toContain("count 1");
    expect(starts().map((entry) => entry.folder)).toEqual([folder("project"), folder("other")]);
  });

  it("has the desktop session in a turn of the person's own, not in a confined one or before any turn", async () => {
    const before = process.env.DISPLAY;
    process.env.DISPLAY = ":7";
    try {
      const client = await engine("notes");
      await use(client, "add");
      for (const confined of [false, true]) {
        gateway.worksIn(ada, folder("project"), confined);
        await use(client, "add");
      }
      expect(starts().map((entry) => entry.display)).toEqual([undefined, ":7", undefined]);
    } finally {
      if (before === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = before;
    }
  });

  it("commits as whom a process in that work copy commits, and gets nothing of it elsewhere", async () => {
    const copy = folder("copy");
    setCliWorkspaceEnv((cwd, env) => (cwd === copy ? { ...env, GIT_CONFIG_VALUE_1: "owner@example.test" } : env));
    try {
      const client = await engine("notes");
      for (const place of [copy, folder("project")]) {
        gateway.worksIn(ada, place, false);
        await use(client, "add");
      }
      // The first was started by the engine's handshake, before any turn.
      expect(starts().map((entry) => entry.email)).toEqual([undefined, "owner@example.test", undefined]);
    } finally { setCliWorkspaceEnv(null); }
  });

  it("runs for a look of Hattera's own only as long as that takes, and a bot's own goes on", async () => {
    const client = await engine("notes");
    await use(client, "add");
    const look = () => gateway.look("notes", "list_notes", soon(), async (ask) => { await ask({}); return ask({}); });
    expect(await look()).toContain("count 2");
    await expect.poll(running).toBe(1);
    // Two at once share one, which ends after the later of them.
    await Promise.all([look(), look()]);
    await expect.poll(running).toBe(1);
    expect(starts()).toHaveLength(3);
    expect(JSON.stringify(await use(client, "add"))).toContain("count 2");
    expect((await gateway.toolsOf("notes", soon())).map(({ name }) => name)).toEqual(["list_notes"]);
    await expect.poll(running).toBe(1);
  });

  it("is ended before the folder it works in is deleted", async () => {
    gateway.worksIn(ada, folder("project"), false);
    await use(await engine("notes"), "add");
    expect(gateway.isProgram(starts()[0]!.pid)).toBe(true);
    expect(await gateway.endProgramsIn(folder("project"))).toEqual({ ended: 1, left: 0 });
    expect(running()).toBe(0);
  });

  it("cuts a large answer for the engine that asks for it", async () => {
    const given = urlOf(await mount(), "notes");
    const ask = async (headers: Record<string, string>) => {
      const client = new RemoteMcpClient({ ...given, headers: { ...given.headers, ...headers } });
      clients.push(client);
      await client.initialize("engine", soon());
      return JSON.stringify(await use(client, "large")).length;
    };
    expect(await ask({ [BUDGET_HEADER]: "2000" })).toBeLessThan(4_000);
    for (const headers of [{}, { [BUDGET_HEADER]: "0" }, { [BUDGET_HEADER]: "a lot" }] as Record<string, string>[]) expect(await ask(headers)).toBeGreaterThan(40_000);
  });

  it("ends with its calls when its command is edited or it is taken from the bot, and that turn cannot call it again", async () => {
    const [hers, his] = [await engine("notes"), await engine("notes", BO)];
    await use(his, "add");
    let ends = expect(use(hers, "wait")).rejects.toThrow(/may or may not have been carried out/);
    await expect.poll(() => noted().filter((entry) => entry.called === "wait")).toHaveLength(1);
    own.delete("notes");
    gateway.recheckBot("ada");
    await ends;
    await expect.poll(running).toBe(1);
    await expect(use(hers, "add")).rejects.toThrow(/does not have this app any more/);
    ends = expect(use(his, "wait")).rejects.toThrow(/may or may not have been carried out/);
    await expect.poll(() => noted().filter((entry) => entry.called === "wait")).toHaveLength(2);
    configured.notes = program("another-key");
    gateway.recheck();
    await ends;
    await expect.poll(running).toBe(0);
    await expect(use(his, "add")).rejects.toThrow(/This app was changed/);
    expect(told).toEqual(["notes"]);
    expect(starts().map((entry) => entry.key)).toEqual([KEY, KEY]);
  });

  it("is kept through a long turn, and ends when nothing was asked of it for a while after", async () => {
    await use(await engine("notes"), "add");
    working.add("thread");
    ahead = 20 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(running()).toBe(1);
    working.clear();
    ahead = 40 * 60_000;
    await expect.poll(running, { timeout: 5_000 }).toBe(0);
  });

  it("ends when its conversation is stopped, and an app reached by address goes on", async () => {
    const mail = await app({ callDelayMs: 1_000 });
    configured.mail = { type: "http", url: mail.url, headers: {} };
    const [notes, letters] = [await engine("notes"), await engine("mail")];
    await use(notes, "add");
    const goesOn = call(letters);
    await expect.poll(() => mail.delayedCalls).toBe(1);
    gateway.endPrograms("another-thread");
    expect(JSON.stringify(await use(notes, "add"))).toContain("count 2");
    gateway.endPrograms("thread");
    await expect.poll(running).toBe(0);
    expect(JSON.stringify(await goesOn)).toContain("recorded");
    expect(JSON.stringify(await use(notes, "add"))).toContain("count 1");
  });
});

describe("a look of Hattera's own", () => {
  const READS = { name: "list_notes", annotations: { readOnlyHint: true, destructiveHint: false } };
  const look = (name: string, tool = "list_notes", times = 1) => gateway.look(name, tool, soon(), async (ask) => {
    const answers: string[] = [];
    for (let at = 0; at < times; at += 1) answers.push(await ask({ page: at + 1 }));
    return answers;
  });
  const wiki = async (tools = [READS] as { name: string; [key: string]: unknown }[], options: FakeHttpMcpOptions = {}) => {
    const fake = await app({ tools, ...options });
    configured = { docs: { type: "http", url: fake.url, headers: { "X-Key": KEY } } };
    return fake;
  };

  it("calls a tool that only reads, page by page, and gives the answer as it came", async () => {
    const docs = await wiki([READS], { callResult: (params) => ({ content: [], structuredContent: params }) });
    expect((await look("docs", "list_notes", 2)).map((answer) => JSON.parse(answer).structuredContent.arguments)).toEqual([{ page: 1 }, { page: 2 }]);
    expect(docs.calls).toHaveLength(2);
    expect(docs.toolsLists).toBe(1);
  });

  it("lists only the tools it may call", async () => {
    await wiki([READS, { name: "delete_note" }, { name: "send_note", annotations: { readOnlyHint: true } }, { name: "list_drafts", annotations: { readOnlyHint: false } }, { name: "frobnicate" }]);
    expect((await gateway.toolsOf("docs", soon())).map(({ name }) => name)).toEqual(["list_notes"]);
  });

  it.each([
    ["one that writes", "delete_note"],
    ["one that nobody can tell anything of", "frobnicate"],
    ["one that says itself that it writes", "list_drafts"],
    ["one that also deletes by its own words", "list_and_purge"],
    ["one that is not there", "list_other"],
  ])("does not call %s", async (_, tool) => {
    const docs = await wiki([READS, { name: "delete_note", annotations: { readOnlyHint: true } }, { name: "frobnicate", annotations: { readOnlyHint: true } },
      { name: "list_drafts", annotations: { readOnlyHint: false } }, { name: "list_and_purge", annotations: { readOnlyHint: true, destructiveHint: true } }]);
    await expect(look("docs", tool)).rejects.toMatchObject({ name: "NotLooked", why: "gone" });
    expect(docs.calls).toEqual([]);
  });

  it("goes by what the tool says now, not by what it said at the last look", async () => {
    const docs = await wiki();
    await look("docs");
    docs.setTools([{ ...READS, annotations: { readOnlyHint: false } }]);
    await expect(look("docs")).rejects.toMatchObject({ why: "gone" });
    expect(docs.calls).toHaveLength(1);
  });

  it("does not call an app that is switched off or removed, before the look or in the middle of it", async () => {
    const docs = await wiki();
    const { docs: on } = configured;
    configured = {};
    await expect(look("docs")).rejects.toMatchObject({ why: "gone" });
    await expect(gateway.toolsOf("docs", soon())).rejects.toMatchObject({ why: "gone" });
    expect(docs.initializes).toEqual([]);
    configured = { docs: on! };
    await expect(gateway.look("docs", "list_notes", soon(), async (ask) => {
      await ask({});
      configured = {};
      return ask({});
    })).rejects.toMatchObject({ why: "gone" });
    expect(docs.calls).toHaveLength(1);
  });

  it("is logged when it brought something or failed, and as no bot's", async () => {
    const hdb = openHdb({ dataDir: dir, appVersion: "9.9.9" });
    closing.push(async () => hdb.close());
    logged = hdb.db;
    closing.push(async () => { logged = null; });
    let fails = false;
    const docs = await wiki([READS], { callError: () => (fails ? { code: -32000, message: "no" } : undefined), callResult: (params) => ((params as { arguments: { page?: number } }).arguments.page === 2 ? failed : { content: [] }) });
    const failed = { isError: true, content: [{ type: "text", text: "no" }] };
    const rows = () => hdb.db.prepare("SELECT bot_id, thread_id, connection, name, outcome FROM connection_calls ORDER BY id").all();
    await look("docs");
    expect(rows()).toEqual([]);
    await gateway.look("docs", "list_notes", soon(), async (ask, brought) => { await ask({}); brought(); });
    fails = true;
    await expect(look("docs")).rejects.toThrow();
    fails = false;
    await look("docs", "list_notes", 2);
    expect(docs.calls).toHaveLength(5);
    const row = { bot_id: "hattera", thread_id: "routines", connection: "docs", name: "list_notes" };
    expect(rows()).toEqual([{ ...row, outcome: "ok" }, { ...row, outcome: "rpc" }, { ...row, outcome: "tool-error" }]);
  });

  it("does not take a tool for one that only reads when it runs others by their name", () => {
    const at = (url: string) => ({ type: "http" as const, url, headers: {} });
    const marked = { annotations: { readOnlyHint: true } };
    expect(onlyReads("wiki", at("https://mcp.atlassian.com/v2/mcp"), { name: "executeRead", ...marked })).toBe(false);
    expect(onlyReads("code", at("https://api.githubcopilot.com/mcp"), { name: "list_pull_requests", ...marked })).toBe(true);
    // On a reviewed list the list decides, not the name.
    expect(onlyReads("code", at("https://api.githubcopilot.com/mcp"), { name: "list_everything", ...marked })).toBe(false);
  });

  it("feeds the routines that start from an app: one listing and one call for all of them, and the reason when it fails", async () => {
    const time = Date.now() - 60_000, item = (id: string, minutes: number) => ({ id, made: new Date(time - minutes * 60_000).toISOString() });
    let notes: unknown = [item("b", 1), item("a", 2)], refusal: { code: number; message: string } | undefined;
    const docs = await wiki([READS], { callResult: () => ({ content: [], structuredContent: { notes } }), callError: () => refusal });
    const source = new LookingSource({ look: gateway.look, servers: () => configured, rows: [{
      host: new URL(docs.url).host, app: "wiki", appName: "Wiki", start: "written", words: "a note is written", settings: [], tool: "list_notes", fixed: { sort: "made" },
      kind: "newest", next: { page: "page" }, size: 100, items: ["notes"], name: [["id"]], called: "{id}", time: ["made"], fields: [],
    }] });
    const [offer] = await source.starts();
    expect([offer?.connection, docs.initializes]).toEqual(["connection:docs", []]);
    const watch = { routineId: "r", key: "k", start: { kind: "app" as const, id: "s", app: "wiki", connection: "connection:docs", start: "written" } };
    const { events, bookmark } = await source.begin(watch, soon());
    expect(events.map(({ key }) => key)).toEqual(["b", "a"]);
    notes = [item("c", 0), item("b", 1), item("a", 2)];
    const before = { calls: docs.calls.length, lists: docs.toolsLists };
    const looks = await Promise.all([1, 2, 3].map(() => source.catchUp(watch, bookmark, soon())));
    expect(looks.map(({ events: found }) => found.map(({ key }) => key))).toEqual(Array(3).fill(["c", "b", "a"]));
    expect([docs.calls.length - before.calls, docs.toolsLists - before.lists]).toEqual([1, 1]);
    refusal = { code: -32000, message: "no" };
    await expect(source.begin(watch, soon())).rejects.toMatchObject({ why: "error" });
    configured = {};
    await expect(source.begin(watch, soon())).rejects.toMatchObject({ why: "gone" });
  });

  it("does not go on with another app that got the name in the middle of it", async () => {
    const docs = await wiki(), other = await app({ tools: [READS] });
    await expect(gateway.look("docs", "list_notes", soon(), async (ask) => {
      await ask({});
      configured = { docs: { type: "http", url: other.url, headers: {} } };
      return ask({});
    })).rejects.toMatchObject({ name: "ConnectionCallError" });
    expect([docs.calls.length, other.calls.length]).toEqual([1, 0]);
  });

  it("uses no bot's session, and needs no bot that has the app", async () => {
    const docs = await wiki();
    await engine("docs");
    own.clear();
    await look("docs");
    expect(docs.initializes).toHaveLength(2);
    gateway.recheckBot("ada");
    await look("docs");
    expect(docs.initializes).toHaveLength(2);
  });

  it("says that the sign-in has ended, whoever finds it out", async () => {
    const oauth = await startFakeOAuth({ rejectRefresh: true });
    closing.push(() => oauth.close());
    let refused: string | undefined;
    const docs = await wiki([READS], { acceptBearer: (header) => header !== refused && oauth.isValid(header), wwwAuthenticate: oauth.challenge });
    const started = await signIn.start("docs", docs.url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    await expect.poll(() => signIn.status("docs", started.flowId)?.phase).toBe("succeeded");
    await look("docs");
    refused = `Bearer ${await signIn.accessToken("docs", docs.url)}`;
    await expect(look("docs")).rejects.toMatchObject({ why: "signed-out" });
    await expect(look("docs")).rejects.toMatchObject({ why: "signed-out" });
    expect(docs.calls).toHaveLength(1);
  });

  it("says so too when a key that was typed in is refused", async () => {
    await wiki([READS], { requireHeader: { name: "x-key", value: "another" } });
    await expect(look("docs")).rejects.toMatchObject({ why: "signed-out" });
  });

  it("passes on what an app says of too many requests", async () => {
    const busy = createServer((req, res) => {
      void readBody(req).then((body) => {
        const { id, method } = body as { id?: number; method?: string };
        if (method === "tools/call") return res.writeHead(429, { "retry-after": "90" }).end();
        if (id === undefined) return res.writeHead(202).end();
        json(res, 200, { jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "busy", version: "1" } } : { tools: [READS] } });
      });
    });
    await new Promise<void>((ready) => busy.listen(0, "127.0.0.1", ready));
    closing.push(() => new Promise((done) => { busy.closeAllConnections(); busy.close(done); }));
    configured = { docs: { type: "http", url: `http://127.0.0.1:${(busy.address() as AddressInfo).port}/mcp`, headers: {} } };
    await expect(look("docs")).rejects.toMatchObject({ name: "ConnectionCallError", kind: "unavailable", status: 429, retryAfterMs: 90_000 });
  });
});

describe("a sign-in", () => {
  let oauth: FakeOAuth;
  let docs: FakeHttpMcp;
  /** A token the app no longer takes, though it looks valid. */
  let refused: string | undefined;

  async function signedIn(options: FakeOAuthOptions = {}): Promise<void> {
    oauth = await startFakeOAuth(options);
    closing.push(() => oauth.close());
    docs = await app({ acceptBearer: (header) => header !== refused && oauth.isValid(header), wwwAuthenticate: oauth.challenge });
    configured = { docs: { type: "http", url: docs.url, headers: { Authorization: "Bearer typed-by-hand" } } };
    const started = await signIn.start("docs", docs.url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    await expect.poll(() => signIn.status("docs", started.flowId)?.phase).toBe("succeeded");
  }
  const refuseTheToken = async () => { refused = `Bearer ${await signIn.accessToken("docs", docs.url)}`; };
  beforeEach(() => { refused = undefined; });

  it("stays here, and is renewed when the app refuses it, for a call that is made once", async () => {
    await signedIn();
    const client = await engine("docs");
    await call(client);
    await refuseTheToken();
    const [a, b] = await Promise.all([call(client), call(client)]);
    expect(JSON.stringify([a, b])).toContain("recorded");
    expect(docs.calls).toHaveLength(3);
    expect(oauth.counts.refresh).toBe(1);
    expect(JSON.stringify(await mount())).not.toMatch(/at_|typed-by-hand/);
  });

  it("that is over for good leaves the app out until somebody signs in", async () => {
    await signedIn({ rejectRefresh: true });
    const client = await engine("docs");
    await refuseTheToken();
    await expect(call(client)).rejects.toThrow(/sign/i);
    expect(signIn.authState("docs", docs.url)).toBe("needs-sign-in");
    expect(await mount()).toEqual({});
  });

  it("that cannot be renewed just now is said so, and is not given up", async () => {
    await signedIn({ refreshStatus: 503 });
    const client = await engine("docs");
    await refuseTheToken();
    await expect(call(client)).rejects.toThrow(/could not be renewed just now/);
    expect(signIn.authState("docs", docs.url)).toBe("signed-in");
    refused = undefined;
    expect(JSON.stringify(await call(client))).toContain("recorded");
  });

  it("stops being used at once when somebody signs out", async () => {
    await signedIn();
    const client = await engine("docs");
    await call(client);
    await signIn.signOut("docs", docs.url);
    await expect(call(client)).rejects.toThrow();
    expect(docs.calls).toHaveLength(1);
  });
});

describe("a bearer whose turn is over", () => {
  const path = "/api/internal/connections/mail";
  it("is told to come back, on this path only", () => {
    expect(betweenTurns(path, `Bearer ${BEARER}`, ["other", BEARER])).toBe(true);
    expect(betweenTurns("/api/internal/ask-bot", `Bearer ${BEARER}`, [BEARER])).toBe(false);
  });
  it("is unknown once no conversation holds it", () => {
    for (const header of [undefined, "", "Bearer ", BEARER, `Bearer ${BEARER}x`, [`Bearer ${BEARER}`]]) expect(betweenTurns(path, header, [BEARER])).toBe(false);
    expect(betweenTurns(path, `Bearer ${BEARER}`, [])).toBe(false);
  });
});
