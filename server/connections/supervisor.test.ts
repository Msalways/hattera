// The app gateway's helpers against real child processes and small apps on
// loopback. No Hattera server, engine or model is started.
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { probeConnectionHelper } from "../../scripts/testing/packaged-connection-helper.mjs";
import type { RemoteMcpSpec } from "../contracts.ts";
import { SERVER_ROOT, SPAWNED_PROXIES } from "../proxy-paths.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeHttpMcpOptions } from "../testing/fake-http-mcp-server.ts";
import { SHORT_LIMITS } from "../testing/short-limits.ts";
import { makeTestTls, TEST_TLS_HOST } from "../testing/test-tls.ts";
import type { ToConnectionChild } from "./protocol.ts";
import { createConnectionHelpers, forkConnectionChild, type ConnectionHelpersOptions } from "./supervisor.ts";
import { ConnectionCallError, type ConnectionCaller, type ConnectionSession } from "./types.ts";

const KEY = "fixture-key-0123456789";
const FRESH = "fresh-fixture-key-9876543210";
const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
const ATLAS: ConnectionCaller = { botId: "atlas", threadId: "thread-1" };
const NOVA: ConnectionCaller = { botId: "nova", threadId: "thread-1" };
const live = () => new AbortController().signal;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, holds: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !holds();) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await sleep(10);
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
const children: ChildProcess[] = [];
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch((error: unknown) => failures.push(error));
  const left = children.splice(0).filter((child) => !exited(child));
  for (const child of left) { child.kill("SIGKILL"); await once(child, "exit"); }
  expect(failures).toEqual([]);
  expect(left.map((child) => child.pid)).toEqual([]);
});

/** Helpers over a set of connections, and every process they start. */
function gateway(specs: Record<string, RemoteMcpSpec | undefined>, options: Partial<ConnectionHelpersOptions> = {}) {
  const started: ChildProcess[] = [];
  const asked: [string, RemoteMcpSpec | undefined][] = [];
  const spawn = options.spawn ?? forkConnectionChild;
  const helpers = createConnectionHelpers({
    settings: async (connection, refused) => { asked.push([connection, refused]); return specs[connection]; },
    backoffMs: [20, 20, 20],
    ...options,
    spawn: (url) => {
      const child = spawn(url);
      started.push(child);
      children.push(child);
      return child;
    },
  });
  cleanups.push(() => helpers.stop());
  return { helpers, started, asked, specs };
}

async function fakeApp(options: FakeHttpMcpOptions = {}): Promise<FakeHttpMcp & { spec: RemoteMcpSpec }> {
  const app = await startFakeHttpMcp({ tools: [{ name: "read" }], ...options });
  cleanups.push(() => app.close());
  return Object.assign(app, { spec: { type: options.transport ?? "http", url: app.url, headers: bearer(KEY) } as RemoteMcpSpec });
}

/** A helper whose deadlines, and fetch's own, come soon (short-limits.ts). */
const hurried = (env: Record<string, string> = {}) => fork(SPAWNED_PROXIES.connection, [], {
  execArgv: ["--experimental-strip-types", "--no-warnings", "--import", SHORT_LIMITS], env: { ...process.env, ...env }, serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"],
});

type Frame = { id?: number; method: string; params?: { name?: string; requestId?: number; _meta?: { progressToken?: unknown } } };
interface Seen extends Frame { raw: string; session: string | undefined; authorization: string | undefined }
/** An app that gives every handshake a session of its own, and answers
 * everything else as the test says. */
async function app(answer: (seen: Seen, res: ServerResponse, req: IncomingMessage) => void, more: {
  /** Answers a GET, for the stream of the app's own messages; without it there is none. */
  stream?: (res: ServerResponse, req: IncomingMessage) => void;
  /** Settles when a handshake may be answered. */
  handshake?: () => Promise<void>;
  capabilities?: object;
  /** It knows no sessions. */
  stateless?: boolean;
} = {}) {
  const seen: Seen[] = [];
  const ended: (string | undefined)[] = [];
  let sessions = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const session = req.headers["mcp-session-id"] as string | undefined;
      if (req.method === "DELETE") { ended.push(session); return res.writeHead(204).end(); }
      if (req.method === "GET") return more.stream ? more.stream(res, req) : res.writeHead(405).end();
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const at: Seen = { ...JSON.parse(raw) as Frame, raw, session, authorization: req.headers.authorization };
      seen.push(at);
      if (at.method === "initialize") {
        sessions += 1;
        if (!more.stateless) res.setHeader("mcp-session-id", `session-${sessions}`);
        const name = `opened ${sessions}`;
        await more.handshake?.();
        return reply(res, at, { protocolVersion: "2025-06-18", capabilities: more.capabilities ?? { tools: {} }, serverInfo: { name, version: "1" } });
      }
      if (at.id === undefined) return res.writeHead(202).end();
      answer(at, res, req);
    })().catch(() => res.destroy());
  });
  await listen(server);
  cleanups.push(() => shut(server));
  const { port } = server.address() as AddressInfo;
  return {
    seen, ended, port,
    count: (method: string) => seen.filter((frame) => frame.method === method).length,
    spec: { type: "http", url: `http://127.0.0.1:${port}/apps/fixture-tenant-path-segment/mcp`, headers: bearer(KEY) } as RemoteMcpSpec,
  };
}
const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const shut = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
const reply = (res: ServerResponse, frame: Frame, result: unknown) => {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
};
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

const call = (session: ConnectionSession, name = "read", signal = live()) => session.request("tools/call", JSON.stringify({ name, arguments: {} }), signal);
/** How a call failed, with nothing of the settings in it. */
async function failureOf(attempt: Promise<unknown>, ...secrets: string[]): Promise<ConnectionCallError> {
  const error = await attempt.then(() => { throw new Error("the call did not fail"); }, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(ConnectionCallError);
  const said = JSON.stringify([(error as Error).message, (error as Error).stack, error]);
  for (const secret of [KEY, FRESH, "127.0.0.1", "fixture-tenant-path-segment", ...secrets]) expect(said).not.toContain(secret);
  return error as ConnectionCallError;
}

describe("a call through a connection's helper", () => {
  it.each(["http", "sse"] as const)("opens the app's session with Hattera's own handshake over %s and passes calls on", async (transport) => {
    const notes = await fakeApp({ transport, strictInitialize: "jsonrpc-error", requireHeader: { name: "Authorization", value: `Bearer ${KEY}` } });
    const { helpers, started } = gateway({ notes: notes.spec });
    const session = await helpers.session("notes", ATLAS);
    expect(started).toHaveLength(0);
    const engine = JSON.stringify({ protocolVersion: "2025-06-18", capabilities: { elicitation: { schemaValidation: true } }, clientInfo: { name: "engine", version: "9" } });
    expect(JSON.parse(await session.request("initialize", engine, live()))).toMatchObject({ serverInfo: { name: "fake-http-mcp" } });
    await session.notify("notifications/initialized", undefined);
    await session.notify("notifications/cancelled", '{"requestId":1}');
    expect(JSON.parse(await session.request("tools/list", undefined, live()))).toEqual({ tools: [{ name: "read" }] });
    expect(JSON.parse(await call(session))).toEqual(text("remote execution recorded"));
    // An engine that starts again in the conversation joins the same session.
    await session.request("initialize", engine, live());
    expect(notes.initializes).toEqual([{ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Hattera", version: "1" } }]);
    expect(started).toHaveLength(1);
    expect(helpers.state("notes")).toBe("running");
    // Neither the address nor the key is on the command line.
    expect(started[0]!.spawnargs.join(" ")).not.toMatch(new RegExp(`${KEY}|${notes.url}`));
  });

  it.each(["json", "event-stream"] as const)("carries calls and answers over 1 MB, with every number as written, as %s", async (kind) => {
    const big = "x".repeat(3_000_000);
    const numbers = '"id":9007199254740993,"big":1.7976931348623157e+309,"exp":1E3,"price":10.00';
    const files = await app((seen, res) => {
      const frame = `{"jsonrpc":"2.0","id":${seen.id},"result":{"structuredContent":{${numbers}},"content":[{"type":"text","text":"${big}\u2028"}]}}`;
      res.writeHead(200, { "content-type": kind === "json" ? "application/json" : "text/event-stream" });
      res.end(kind === "json" ? frame : `data: ${frame}\n\n`);
    });
    const { helpers } = gateway({ files: files.spec });
    const params = `{"name":"write","arguments":{${numbers},"body":"${big}"}}`;
    const result = await (await helpers.session("files", ATLAS)).request("tools/call", params, live());
    expect(files.seen.at(-1)!.raw.endsWith(`"params":${params}}`)).toBe(true);
    // One line, whatever the app's text holds.
    expect(result === `{"structuredContent":{${numbers}},"content":[{"type":"text","text":"${big}\\u2028"}]}`).toBe(true);
  });

  it("hands progress to the conversation that waits for it, before the answer, until it stops listening", async () => {
    const reports = await app((seen, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const progress of ["1", "12345678901234567890"]) {
        res.write(`data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${JSON.stringify(seen.params?._meta?.progressToken)},"progress":${progress}}}\n\n`);
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: seen.id, result: text("done") })}\n\n`);
    });
    const { helpers } = gateway({ reports: reports.spec });
    const atlas = await helpers.session("reports", ATLAS);
    const nova = await helpers.session("reports", NOVA);
    const heard: string[] = [];
    const others: string[] = [];
    const stop = atlas.onNotification((line) => heard.push(line));
    nova.onNotification((line) => others.push(line));
    await atlas.request("tools/call", '{"name":"build","_meta":{"progressToken":"t-1"}}', live()).then(() => heard.push("answered"));
    expect(heard).toEqual([
      '{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t-1","progress":1}}',
      '{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t-1","progress":12345678901234567890}}',
      "answered",
    ]);
    expect(reports.seen.at(-1)!.raw).toContain('"_meta":{"progressToken":"t-1"}');
    heard.length = 0;
    await atlas.request("tools/call", '{"name":"build","_meta":{"progressToken":9007199254740993}}', live());
    expect(reports.seen.at(-1)!.raw).toContain('"_meta":{"progressToken":9007199254740993}');
    stop();
    await call(atlas, "build");
    expect(heard).toHaveLength(2);
    expect(others).toEqual([]);
  });

  it("gives every bot in every conversation a session of its own", async () => {
    const mail = await app((seen, res) => reply(res, seen, text(seen.session!)));
    const { helpers, started } = gateway({ mail: mail.spec });
    const callers = [ATLAS, NOVA, { botId: "atlas", threadId: "thread-2" }, { botId: "atlas\",\"thread-1", threadId: "" }];
    const sessions = await Promise.all(callers.map((caller) => helpers.session("mail", caller)));
    const used = await Promise.all(sessions.map((session) => call(session)));
    expect(new Set(used).size).toBe(callers.length);
    expect(await helpers.session("mail", { ...ATLAS })).toBe(sessions[0]);
    expect(started).toHaveLength(1);
    // Closing one ends that one with the app, and a later call opens another.
    await sessions[0]!.close();
    await until("the app was told", () => mail.ended.length === 1);
    expect(used[0]).toContain(mail.ended[0]!);
    expect(await call(sessions[1]!)).toBe(used[1]);
    const reopened = await helpers.session("mail", ATLAS);
    expect(reopened).not.toBe(sessions[0]);
    const answer = await call(reopened);
    expect(used).not.toContain(answer);
    // The closed one no longer speaks for the conversation.
    await sessions[0]!.close();
    expect(await call(reopened)).toBe(answer);
  });

  it("cancels a call at once and tells the app, and never sends one cancelled before its helper was up", async () => {
    const slow = await app(() => {});
    const { helpers } = gateway({ slow: slow.spec });
    const session = await helpers.session("slow", ATLAS);
    const early = new AbortController();
    const never = call(session, "early", early.signal);
    await sleep(5);
    early.abort();
    expect(await failureOf(never)).toMatchObject({ kind: "cancelled", code: -32800 });
    const controller = new AbortController();
    const held = call(session, "held", controller.signal);
    await until("the call arrived", () => slow.count("tools/call") === 1);
    controller.abort();
    expect(await failureOf(held)).toMatchObject({ kind: "cancelled-after-sending", code: -32800, message: expect.stringContaining("check before making it again") });
    await until("the app was told", () => slow.count("notifications/cancelled") === 1);
    const sent = slow.seen.find((frame) => frame.method === "tools/call")!;
    expect(sent.params?.name).toBe("held");
    expect(slow.seen.at(-1)!.params?.requestId).toBe(sent.id);
  });
});

describe("the moment a call goes out", () => {
  it("is when its caller is asked, after the app's session was opened", async () => {
    let open = () => {};
    const handshake = new Promise<void>((resolve) => { open = resolve; });
    const mail = await app((seen, res) => reply(res, seen, text("done")), { handshake: () => handshake });
    const { helpers } = gateway({ mail: mail.spec });
    const session = await helpers.session("mail", ATLAS);
    let allowed = true;
    const [send, notice] = ["request" as const, "notify" as const].map((kind) => (kind === "request"
      ? session.request("tools/call", '{"name":"send"}', live(), () => allowed)
      : session.notify("notifications/roots/list_changed", undefined, () => allowed))) as [Promise<string>, Promise<void>];
    const given = new AbortController();
    const givenUp = call(session, "given up", given.signal);
    const kept = call(session, "kept");
    const lost = Promise.all([send, notice, givenUp].map((one) => failureOf(one)));
    await until("the handshake arrived", () => mail.count("initialize") === 1);
    // The turn ends while the app still takes its time over the handshake.
    allowed = false;
    given.abort();
    open();
    for (const failed of await lost) expect(failed).toMatchObject({ kind: "cancelled", message: expect.stringContaining("never sent") });
    expect(await kept).toContain("done");
    // The app hears nothing of them, not even that they were cancelled.
    expect(mail.seen.map((frame) => frame.params?.name ?? frame.method)).toEqual(["initialize", "notifications/initialized", "kept"]);
  });

  it("comes again before a call is sent a second time", async () => {
    let refuse = 404;
    const mail = await app((_seen, res) => res.writeHead(refuse).end());
    const { helpers } = gateway({ mail: mail.spec }, { settings: async (_name, refused) => (refused ? { ...mail.spec, headers: bearer(FRESH) } : mail.spec) });
    for (refuse of [404, 401]) {
      let asked = 0;
      const before = mail.count("resources/read");
      const session = await helpers.session("mail", { botId: `bot-${refuse}`, threadId: "t" });
      // It is asked when the call is handed over as well, so by what arrived.
      const lost = session.request("resources/read", '{"uri":"a"}', live(), () => { asked += 1; return mail.count("resources/read") === before; });
      expect(await failureOf(lost)).toMatchObject({ kind: "cancelled-after-sending" });
      expect(mail.count("resources/read")).toBe(before + 1);
      expect(asked).toBeGreaterThan(1);
    }
  });

  it("has not come when a helper crashes over the handshake, so the next helper makes the call, once", async () => {
    let opened = 0;
    const mail = await app((seen, res) => reply(res, seen, text("done")), { handshake: () => ((opened += 1) === 1 ? new Promise(() => {}) : Promise.resolve()) });
    const { helpers, started } = gateway({ mail: mail.spec });
    const made = call(await helpers.session("mail", ATLAS));
    await until("the handshake arrived", () => opened === 1);
    started[0]!.kill("SIGKILL");
    expect(await made).toContain("done");
    expect(started).toHaveLength(2);
    expect(mail.count("tools/call")).toBe(1);
  });
});

describe("how long a call may take", () => {
  it("settles a cancelled call that still waits for settings or for a fresh sign-in", async () => {
    const mail = await fakeApp({ acceptBearer: () => false });
    for (const stalled of ["settings", "sign-in"]) {
      let waiting = false;
      const { helpers } = gateway({}, {
        settings: (_connection, refused) => {
          if (stalled === "sign-in" && !refused) return Promise.resolve(mail.spec);
          waiting = true;
          return new Promise(() => {});
        },
      });
      const controller = new AbortController();
      const lost = failureOf(call(await helpers.session("mail", ATLAS), "read", controller.signal));
      await until(`it waits for ${stalled}`, () => waiting);
      controller.abort();
      expect(await lost).toMatchObject({ kind: "cancelled", code: -32800 });
    }
  });

  it("is 30 seconds for the handshake and for anything but a tool call, which has no limit", async () => {
    const spawn = () => hurried();
    const silent = createServer(() => {});
    await listen(silent);
    cleanups.push(() => shut(silent));
    const mail = await app((seen, res) => { if (seen.method === "tools/call") setTimeout(() => reply(res, seen, text("slow")), 1_800); });
    const { helpers } = gateway({ mail: mail.spec, silent: { type: "http", url: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/`, headers: {} } }, { spawn });
    const session = await helpers.session("mail", ATLAS);
    const slow = call(session);
    expect(await failureOf(session.request("tools/list", undefined, live()))).toMatchObject({ message: expect.stringContaining("none in 30 seconds") });
    expect(await slow).toContain("slow");
    expect(await failureOf(call(await helpers.session("silent", ATLAS)))).toMatchObject({ kind: "unavailable" });
  });
});

describe("large calls and answers", () => {
  const MB = 1024 * 1024;
  const list = (item: string, bytes = 30 * MB) => `[${Array(Math.floor(bytes / (item.length + 1))).fill(item).join(",")}]`;

  it("pass as text whatever is in them, and a call that cannot be read is never sent", async () => {
    const files = await app((seen, res) => reply(res, seen, text(String(seen.raw.length))));
    const { helpers, started } = gateway({ files: files.spec });
    const session = await helpers.session("files", ATLAS);
    const other = await helpers.session("files", NOVA);
    const params = (content: string) => `{"name":"write","arguments":{"content":${content}}}`;
    for (const content of [list("1.0"), list("[[],[1.0]]"), list(`${Array(9).fill("{}").join(",")},1.5`)]) {
      const large = session.request("tools/call", params(content), live());
      expect(await call(other)).toContain("content");
      expect(Number(/\d{8}/.exec(await large)?.[0])).toBeGreaterThan(params(content).length);
    }
    const before = files.seen.length;
    const deep = "[".repeat(15 * MB) + "]".repeat(15 * MB);
    for (const content of [deep, "[1.0", '{"a":[}]}']) {
      expect(await failureOf(session.request("tools/call", params(content), live()))).toMatchObject({ kind: "rpc", code: -32602, message: expect.stringContaining("nothing was sent") });
    }
    expect(files.seen).toHaveLength(before);
    expect(await call(other)).toContain("content");
    expect(started).toHaveLength(1);
  }, 60_000);

  it.each(["json", "event-stream"] as const)("of several bots at once leave the helper running for the others, as %s", async (kind) => {
    const body = list(`${Array(9).fill("{}").join(",")},1.5`);
    const files = await app((seen, res) => {
      if (seen.params?.name !== "large") return reply(res, seen, text("small"));
      const frame = `{"jsonrpc":"2.0","id":${seen.id},"result":{"content":${body}}}`;
      res.writeHead(200, { "content-type": kind === "json" ? "application/json" : "text/event-stream" }).end(kind === "json" ? frame : `data: ${frame}\n\n`);
    });
    const { helpers, started } = gateway({ files: files.spec });
    const bots = await Promise.all(Array.from({ length: 6 }, (_, bot) => helpers.session("files", { botId: `bot-${bot}`, threadId: "t" })));
    const large = Promise.allSettled(bots.map((session) => call(session, "large")));
    const small = await helpers.session("files", NOVA);
    for (let more = 0; more < 5; more += 1) expect(await call(small)).toContain("small");
    for (const one of await large) {
      if (one.status === "fulfilled") expect(one.value.length).toBeGreaterThan(29 * MB);
      else expect(one.reason).toMatchObject({ kind: "outcome-unknown", message: expect.stringContaining("too many large answers at once") });
    }
    // What was refused for want of room is not refused later.
    expect((await call(bots[0]!, "large")).length).toBeGreaterThan(29 * MB);
    expect(started).toHaveLength(1);
  }, 60_000);
});

describe("what the app says by itself", () => {
  const notice = 'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';

  it("is heard while no call runs, again after the stream ended, and does not keep the helper", async () => {
    const streams: ServerResponse[] = [];
    const sessions: unknown[] = [];
    const wiki = await app((seen, res) => reply(res, seen, text("ok")), {
      stream: (res, req) => {
        streams.push(res);
        sessions.push(req.headers["mcp-session-id"]);
        res.writeHead(200, { "content-type": "text/event-stream" }).write(notice);
      },
    });
    const { helpers, started } = gateway({ wiki: wiki.spec }, { idleMs: 2_500, lookMs: 100 });
    const session = await helpers.session("wiki", ATLAS);
    const heard: string[] = [];
    session.onNotification((line) => heard.push(line));
    await call(session);
    await until("it was heard", () => heard.length === 1);
    streams[0]!.end();
    await until("it was heard again", () => heard.length === 2);
    expect(heard[1]).toBe('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
    expect(sessions).toEqual(["session-1", "session-1"]);
    const chatter = setInterval(() => streams[1]!.write(notice), 100);
    try { await until("it stopped", () => exited(started[0]!)); } finally { clearInterval(chatter); }
    expect(started[0]!.exitCode).toBe(0);
  }, 20_000);

  it("is asked for once where there is none, and again after a refused sign-in was replaced", async () => {
    let asked = 0;
    const plain = await app((seen, res) => reply(res, seen, text("ok")), { stream: (res) => { asked += 1; res.writeHead(405).end(); } });
    let accepted = KEY;
    const heard: string[] = [];
    const crm = await app((seen, res) => (seen.authorization === `Bearer ${accepted}` ? reply(res, seen, text("ok")) : res.writeHead(401).end()), {
      stream: (res, req) => {
        if (req.headers.authorization !== `Bearer ${FRESH}`) return void res.writeHead(401).end();
        res.writeHead(200, { "content-type": "text/event-stream" }).write(notice);
      },
    });
    const { helpers } = gateway({}, { settings: async (name, refused) => (name === "plain" ? plain.spec : refused ? { ...crm.spec, headers: bearer(FRESH) } : crm.spec) });
    const quiet = await helpers.session("plain", ATLAS);
    for (let more = 0; more < 3; more += 1) await call(quiet);
    expect(asked).toBe(1);
    const session = await helpers.session("crm", ATLAS);
    session.onNotification((line) => heard.push(line));
    await call(session);
    accepted = FRESH;
    await call(session);
    await until("it was heard", () => heard.length === 1);
  });

  it("says to the bot that an app at an address wanted to ask the person", async () => {
    const wiki = await fakeApp({ askOnCall: "elicitation/create" });
    const { helpers } = gateway({ wiki: wiki.spec });
    const { content } = JSON.parse(await call(await helpers.session("wiki", ATLAS), "read")) as { content: { text: string }[] };
    expect(content.map((part) => part.text)).toEqual(["remote execution recorded", expect.stringContaining("wanted to ask the person something")]);
  });

  it("offers only what reaches the engine through here", async () => {
    const wiki = await app(() => {}, { capabilities: { experimental: { x: {} }, tools: { listChanged: true }, tasks: { list: {} }, resources: { subscribe: true }, logging: {}, extensions: {} } });
    const { helpers } = gateway({ wiki: wiki.spec });
    const answer = JSON.parse(await (await helpers.session("wiki", ATLAS)).request("initialize", undefined, live())) as object;
    expect(answer).toEqual({
      protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true }, resources: { subscribe: true }, logging: {} }, serverInfo: { name: "opened 1", version: "1" },
    });
  });
});

describe("what a failed call says", () => {
  it("relays the app's own error without the key or the address", async () => {
    const strict = await app((seen, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: seen.id, error: { code: -32602, message: `"to" is missing (${seen.authorization} at http://127.0.0.1:${strict.port}/apps/fixture-tenant-path-segment/mcp, 127.0.0.1:${strict.port})` },
    })));
    const { helpers } = gateway({ strict: strict.spec });
    const error = await failureOf(call(await helpers.session("strict", ATLAS)));
    expect(error).toMatchObject({ kind: "rpc", code: -32602 });
    expect(error.message).toContain('"to" is missing');
  });

  it("tells a call the app refused from one whose outcome nobody knows", async () => {
    const answers: Record<string, (seen: Seen, res: ServerResponse) => void> = {
      forbidden: (_seen, res) => res.writeHead(403).end("no"),
      timeout: (_seen, res) => res.writeHead(408).end(),
      broken: (_seen, res) => res.writeHead(500).end(),
      dropped: (_seen, res) => res.destroy(),
      cut: (seen, res) => { res.writeHead(200, { "content-type": "application/json", "content-length": "1000" }).write(`{"id":${seen.id}`); setTimeout(() => res.destroy(), 20); },
      strange: (_seen, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>"),
      moved: (_seen, res) => res.writeHead(303, { location: "/elsewhere" }).end(),
    };
    const shop = await app((seen, res) => answers[seen.params!.name!]!(seen, res));
    const { helpers } = gateway({ shop: shop.spec, closed: { type: "http", url: "http://127.0.0.1:9/mcp", headers: bearer(KEY) } });
    const session = await helpers.session("shop", ATLAS);
    const kinds: Record<string, string> = {};
    for (const name of Object.keys(answers)) kinds[name] = (await failureOf(call(session, name))).kind;
    expect(kinds).toEqual({ forbidden: "unavailable", timeout: "outcome-unknown", broken: "outcome-unknown", dropped: "outcome-unknown", cut: "outcome-unknown", strange: "outcome-unknown", moved: "outcome-unknown" });
    expect(shop.count("tools/call")).toBe(Object.keys(answers).length);
    expect(await failureOf(call(await helpers.session("closed", ATLAS)))).toMatchObject({ kind: "unavailable", message: expect.stringContaining("nothing was sent") });
  });

  it("says that the app sent it on to where the key does not go, and names no address", async () => {
    const elsewhere = await app((_seen, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>"));
    let moved = false;
    const shop = await app((_seen, res) => res.writeHead(301, { location: elsewhere.spec.url }).end());
    const old = createServer((req, res) => {
      if (req.method === "GET") return void res.writeHead(200, { "content-type": "text/event-stream" }).write(`event: endpoint\ndata: ${elsewhere.spec.url}\n\n`);
      moved = true;
      res.writeHead(202).end();
    });
    await listen(old);
    cleanups.push(() => shut(old));
    const { helpers } = gateway({ shop: shop.spec, old: { type: "sse", url: `http://127.0.0.1:${(old.address() as AddressInfo).port}/`, headers: bearer(KEY) } });
    const told = { message: expect.stringContaining("sent the request on to another address, and Hattera did not send the key there") };
    const address = new RegExp(String.raw`127\.0\.0\.1|https?:`);
    const failed = async (name: string) => {
      const failure = await failureOf(call(await helpers.session(name, ATLAS)));
      expect(failure.message).not.toMatch(address);
      return failure;
    };
    // The call had arrived before it was sent on.
    const sent = await failed("shop");
    expect(sent).toMatchObject({ kind: "outcome-unknown", ...told });
    expect(sent.message).toContain("check before making it again");
    // Refused before anything was sent.
    const named = await failed("old");
    expect(named).toMatchObject({ kind: "unavailable", message: expect.stringContaining("wants its messages sent to another address than the one entered for it") });
    expect(named.message).not.toContain("change");
    expect(moved).toBe(false);
    expect(elsewhere.seen).toEqual([]);
  });

  // By the protocol it says 404. Some say 400.
  it.each([404, 400])("opens a new session when the app does not know the old one, and sends the call again, once (%s)", async (status) => {
    const alive = new Set(["session-1", "session-2", "session-4"]);
    const wiki = await app((seen, res) => (alive.has(seen.session!) ? reply(res, seen, text(seen.session!)) : res.writeHead(status).end()));
    const { helpers } = gateway({ wiki: wiki.spec });
    const session = await helpers.session("wiki", ATLAS);
    const calls = () => wiki.seen.filter((frame) => frame.method === "tools/call").map((frame) => frame.session);
    expect(await call(session)).toContain("session-1");
    alive.delete("session-1");
    expect(await call(session)).toContain("session-2");
    expect(calls()).toEqual(["session-1", "session-1", "session-2"]);
    // The next session is refused as well: the call was not taken, and the
    // bot is told so. The one after it answers.
    alive.delete("session-2");
    expect(await failureOf(call(session))).toMatchObject({ kind: "unavailable", message: `The app refused the request (HTTP ${status}).` });
    expect(calls().slice(3)).toEqual(["session-2", "session-3"]);
    // Once for each call, not again for its second try.
    expect(wiki.count("ping")).toBe(status === 400 ? 2 : 0);
    expect(await call(session)).toContain("session-4");
  });

  it.each([
    ["answers", (seen: Seen, res: ServerResponse) => reply(res, seen, {})],
    ["breaks at", (_: Seen, res: ServerResponse) => res.writeHead(500).end()],
    ["never answers", () => {}],
  ])("takes a 400 as the app's answer to the call when it %s a ping in that session", async (_, ping) => {
    const wiki = await app((seen, res) => (seen.method === "ping" ? ping(seen, res) : seen.method === "tools/list" ? reply(res, seen, { tools: [] }) : res.writeHead(400).end()));
    const { helpers } = gateway({ wiki: wiki.spec });
    const session = await helpers.session("wiki", ATLAS);
    expect(await failureOf(call(session))).toMatchObject({ kind: "unavailable", message: "The app refused the request (HTTP 400)." });
    expect([wiki.count("tools/call"), wiki.count("ping"), wiki.count("initialize")]).toEqual([1, 1, 1]);
    await session.request("tools/list", undefined, live());
    expect(wiki.seen.at(-1)!.session).toBe("session-1");
  }, 20_000);


  it("repeats only what reads when an app without sessions answers 404", async () => {
    let refused = 0;
    const wiki = await app((seen, res) => (++refused % 2 ? res.writeHead(404).end() : reply(res, seen, text("found"))), { stateless: true });
    const { helpers } = gateway({ wiki: wiki.spec });
    const session = await helpers.session("wiki", ATLAS);
    // It may have done something before it said so.
    expect(await failureOf(call(session))).toMatchObject({ kind: "outcome-unknown", message: expect.stringContaining("check before making it again") });
    expect(wiki.count("tools/call")).toBe(1);
    refused = 0;
    expect(await session.request("resources/read", '{"uri":"wiki://a"}', live())).toContain("found");
    expect(wiki.count("resources/read")).toBe(2);
  });

  it("leaves a session the app ended to the calls that still use it", async () => {
    let finish = () => {};
    const wiki = await app((seen, res) => {
      if (seen.method === "tools/call") finish = () => reply(res, seen, text("kept"));
      else if (seen.session === "session-1") res.writeHead(404).end();
      else reply(res, seen, { contents: [] });
    });
    const { helpers } = gateway({ wiki: wiki.spec });
    const session = await helpers.session("wiki", ATLAS);
    const slow = call(session);
    await until("the call arrived", () => wiki.count("tools/call") === 1);
    await session.request("resources/read", '{"uri":"wiki://a"}', live());
    await sleep(100);
    expect(wiki.ended).toEqual([]);
    finish();
    expect(await slow).toContain("kept");
    await until("it was closed", () => wiki.ended.length === 1);
    expect(wiki.ended).toEqual(["session-1"]);
  });

  it("goes on after the older transport's stream ended while nothing was asked", async () => {
    const events = new Set<ServerResponse>();
    let handshakes = 0;
    const server = createServer((req, res) => {
      if (req.method === "GET") {
        events.add(res);
        res.writeHead(200, { "content-type": "text/event-stream" }).write("event: endpoint\ndata: /messages\n\n");
        return;
      }
      let raw = "";
      req.on("data", (chunk) => { raw += String(chunk); });
      req.on("end", () => {
        res.writeHead(202).end();
        const frame = JSON.parse(raw) as Frame;
        if (frame.method === "initialize") handshakes += 1;
        if (frame.id !== undefined) for (const stream of events) stream.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: text(`stream ${handshakes}`) })}\n\n`);
      });
    });
    await listen(server);
    cleanups.push(() => shut(server));
    const { helpers } = gateway({ old: { type: "sse", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sse`, headers: {} } });
    const session = await helpers.session("old", ATLAS);
    expect(await call(session)).toContain("stream 1");
    for (const stream of events) stream.end();
    events.clear();
    await sleep(100);
    expect(await call(session)).toContain("stream 2");
  });
});

describe("a refused sign-in", () => {
  it("is refreshed once for all the calls refused with it, and they are sent again", async () => {
    let accepted = KEY;
    const crm = await app((seen, res) => (seen.authorization === `Bearer ${accepted}` ? reply(res, seen, text("found")) : res.writeHead(401).end()));
    const { helpers, asked, specs, started } = gateway({ crm: crm.spec }, {
      settings: async (connection, refused) => {
        asked.push([connection, refused]);
        if (refused) { await sleep(30); specs.crm = { ...crm.spec, headers: bearer(FRESH) }; }
        return specs[connection];
      },
    });
    const session = await helpers.session("crm", ATLAS);
    await call(session);
    accepted = FRESH;
    expect(await Promise.all([call(session), call(session), call(await helpers.session("crm", NOVA))])).toEqual(Array(3).fill(JSON.stringify(text("found"))));
    expect(asked.filter(([, refused]) => refused)).toEqual([["crm", crm.spec]]);
    expect(crm.count("tools/call")).toBe(1 + 3 + 3);
    expect(started).toHaveLength(1);
  });

  it("is reported when there is no fresh one, or the fresh one is refused too", async () => {
    const crm = await fakeApp({ acceptBearer: () => false });
    let next = 0;
    const { helpers, asked } = gateway({ same: crm.spec }, {
      settings: async (connection, refused) => {
        asked.push([connection, refused]);
        return connection === "same" ? crm.spec : { ...crm.spec, headers: bearer(refused ? `${FRESH}-${next += 1}` : KEY) };
      },
    });
    for (const connection of ["same", "renewed"]) {
      expect(await failureOf(call(await helpers.session(connection, ATLAS)))).toMatchObject({ kind: "credentials", message: expect.stringContaining("HTTP 401") });
      expect(asked.filter(([name, refused]) => name === connection && refused)).toHaveLength(1);
    }
    expect(crm.seenHeaders.map((headers) => headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`, `Bearer ${FRESH}-1`]);
  });
});

describe("a helper process", () => {
  it("that crashes ends its own calls as unknown, never repeats them, and leaves other apps alone", async () => {
    const release: (() => void)[] = [];
    const held = (seen: Seen, res: ServerResponse) => { if (seen.params?.name === "held") release.push(() => reply(res, seen, text("kept"))); else reply(res, seen, text("ok")); };
    const [mail, files] = [await app(held), await app(held)];
    const { helpers, started } = gateway({ mail: mail.spec, files: files.spec });
    const toFiles = call(await helpers.session("files", ATLAS), "held");
    await until("files has it", () => files.count("tools/call") === 1);
    const session = await helpers.session("mail", ATLAS);
    const toMail = [call(session, "held"), call(await helpers.session("mail", NOVA), "held")];
    await until("mail has both", () => mail.count("tools/call") === 2);
    started[1]!.kill("SIGKILL");
    for (const lost of toMail) expect(await failureOf(lost)).toMatchObject({ kind: "outcome-unknown" });
    expect(helpers.state("mail")).toBe("stopped");
    expect(await call(session)).toContain("ok");
    expect(mail.seen.filter((frame) => frame.params?.name === "held")).toHaveLength(2);
    release[0]!();
    expect(await toFiles).toContain("kept");
    expect(started).toHaveLength(3);
    expect(helpers.state("files")).toBe("running");
  });

  it("waits longer after each crash, and after three is tried again by itself after a while", async () => {
    let clock = 1_000;
    const mail = await app((seen, res) => { if (seen.params?.name === "quick") reply(res, seen, text("ok")); });
    const { helpers, started } = gateway({ mail: mail.spec }, { now: () => clock, backoffMs: [60, 300], lookMs: 1_000 });
    const session = await helpers.session("mail", ATLAS);
    const waits: number[] = [];
    for (let crash = 1; crash <= 3; crash += 1) {
      const from = Date.now();
      const lost = call(session);
      if (crash > 1) expect(helpers.state("mail")).toBe("stopped");
      await sleep(0);
      if (crash > 1) { expect(helpers.state("mail")).toBe("restarting"); clock += [60, 300][crash - 2]!; }
      await until("the call arrived", () => mail.count("tools/call") === crash);
      waits.push(Date.now() - from);
      started.at(-1)!.kill("SIGKILL");
      expect(await failureOf(lost)).toMatchObject({ kind: "outcome-unknown" });
    }
    expect(waits[1]).toBeGreaterThanOrEqual(55);
    expect(waits[2]).toBeGreaterThanOrEqual(295);
    expect(helpers.state("mail")).toBe("failed");
    /** One call that arrives, and the helper's end during it. */
    const crash = async () => {
      const arrived = mail.count("tools/call");
      const lost = call(session);
      await until("the call arrived", () => mail.count("tools/call") === arrived + 1);
      started.at(-1)!.kill("SIGKILL");
      expect(await failureOf(lost)).toMatchObject({ kind: "outcome-unknown" });
    };
    for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
      const before = started.length;
      expect(await failureOf(call(session))).toMatchObject({ kind: "unavailable", message: expect.stringContaining(`nothing was sent. It can be tried again in ${minutes === 1 ? "one minute" : `${minutes} minutes`}.`) });
      clock += minutes * 60_000 - 1;
      await failureOf(call(session));
      expect(started).toHaveLength(before);
      clock += 1;
      expect(helpers.state("mail")).toBe("stopped");
      await crash();
      expect(started).toHaveLength(before + 1);
      expect(helpers.state("mail")).toBe("failed");
    }
    // One that runs for ten minutes works again: its next crash is a first one.
    clock += 30 * 60_000;
    const arrived = mail.count("tools/call");
    const long = call(session);
    await until("the call arrived", () => mail.count("tools/call") === arrived + 1);
    clock += 10 * 60_000;
    started.at(-1)!.kill("SIGKILL");
    await failureOf(long);
    expect(helpers.state("mail")).toBe("stopped");
    clock += 60;
    await crash();
    clock += 300;
    await crash();
    expect(helpers.state("mail")).toBe("failed");
    // Nor is it held against one that stopped in between for being idle.
    clock += 60_000;
    await helpers.session("mail", NOVA).then((nova) => call(nova, "quick"));
    clock += 10 * 60_000;
    await until("it stopped", () => exited(started.at(-1)!));
    await crash();
    expect(helpers.state("mail")).toBe("stopped");
    await helpers.reset("mail");
    await crash();
    expect(helpers.state("mail")).toBe("stopped");
  }, 40_000);

  it("that crashes before it was handed a call costs that call nothing", async () => {
    const mail = await app((seen, res) => reply(res, seen, text("ok")));
    let starts = 0;
    const { helpers, started } = gateway({ mail: mail.spec }, {
      spawn: (url) => {
        const child = forkConnectionChild(url);
        if ((starts += 1) === 1) child.kill("SIGKILL");
        return child;
      },
    });
    expect(await call(await helpers.session("mail", ATLAS))).toContain("ok");
    expect(started).toHaveLength(2);
    expect(mail.count("tools/call")).toBe(1);
  });

  it("that cannot be started at all is a crash like another", async () => {
    const mail = await app(() => {});
    for (const spawn of [
      () => { throw new Error(`no process for ${KEY}`); },
      () => fork("unused", [], { execPath: join(tmpdir(), "no-such-program"), stdio: ["ignore", "ignore", "ignore", "ipc"] }),
    ]) {
      const helpers = createConnectionHelpers({ settings: async () => mail.spec, spawn, backoffMs: [1, 1] });
      cleanups.push(() => helpers.stop());
      expect(await failureOf(call(await helpers.session("mail", ATLAS)))).toMatchObject({ kind: "unavailable" });
      expect(helpers.state("mail")).toBe("failed");
    }
  });

  // A stopped process is the plainest one that no longer answers.
  it.skipIf(process.platform === "win32")("that stops answering is killed", async () => {
    const mail = await app(() => {});
    const { helpers, started } = gateway({ mail: mail.spec }, { lookMs: 300 });
    const lost = call(await helpers.session("mail", ATLAS));
    await until("the call arrived", () => mail.count("tools/call") === 1);
    // It answers for longer than it takes to give one up.
    await sleep(1_200);
    expect(exited(started[0]!)).toBe(false);
    started[0]!.kill("SIGSTOP");
    expect(await failureOf(lost)).toMatchObject({ kind: "outcome-unknown" });
    await until("it is gone", () => started[0]!.signalCode === "SIGKILL");
  });

  it("stops when idle, closes its sessions, and a later call starts another", async () => {
    const mail = await app((seen, res) => reply(res, seen, text(seen.session!)));
    const { helpers, started } = gateway({ mail: mail.spec }, { idleMs: 400, lookMs: 150 });
    const session = await helpers.session("mail", ATLAS);
    // Only listening does not keep it.
    session.onNotification(() => {});
    expect(await call(session)).toContain("session-1");
    await until("it stopped", () => exited(started[0]!));
    expect(await helpers.session("mail", ATLAS)).toBe(session);
    expect(started[0]!.exitCode).toBe(0);
    expect(mail.ended).toEqual(["session-1"]);
    expect(helpers.state("mail")).toBe("stopped");
    expect(await call(session)).toContain("session-2");
    expect(started).toHaveLength(2);
    expect(await session.request("initialize", undefined, live())).toContain("opened 2");
  });

  it("closes an idle conversation's session while another conversation is still waiting for its answer", async () => {
    const mail = await app((seen, res) => { if (seen.params?.name !== "held") reply(res, seen, text("ok")); });
    const { helpers, started } = gateway({ mail: mail.spec }, { idleMs: 400, lookMs: 150 });
    await call(await helpers.session("mail", NOVA));
    const controller = new AbortController();
    const held = call(await helpers.session("mail", ATLAS), "held", controller.signal);
    await until("the idle one was closed", () => mail.ended.length === 1);
    await sleep(500);
    expect(mail.ended).toEqual([mail.seen.find((frame) => frame.method === "tools/call")!.session]);
    expect(exited(started[0]!)).toBe(false);
    controller.abort();
    await failureOf(held);
  });

  it("ends when its address changes or the connection is removed, and its calls with it", async () => {
    const [first, second] = [await app(() => {}), await app((seen, res) => reply(res, seen, text("second")))];
    const { helpers, started, specs } = gateway({ mail: first.spec });
    const session = await helpers.session("mail", ATLAS);
    const lost = failureOf(call(session));
    await until("the call arrived", () => first.count("tools/call") === 1);
    specs.mail = second.spec;
    expect(await call(session)).toContain("second");
    expect(await lost).toMatchObject({ kind: "outcome-unknown" });
    await until("the first is gone", () => exited(started[0]!));
    specs.mail = undefined;
    expect(await failureOf(call(session))).toMatchObject({ kind: "unavailable" });
    await until("the second is gone", () => exited(started[1]!));
    // Told at once, without a call.
    specs.mail = second.spec;
    await call(session);
    await helpers.reset("mail");
    expect(exited(started[2]!)).toBe(true);
  });

  it("is gone when stop() settles, and none is started after it", async () => {
    const mail = await app(() => {});
    const { helpers, started } = gateway({ mail: mail.spec, files: mail.spec });
    const session = await helpers.session("mail", ATLAS);
    const lost = [call(session), call(await helpers.session("files", ATLAS))];
    const failures = Promise.all(lost.map((one) => failureOf(one)));
    await until("the calls arrived", () => mail.count("tools/call") === 2);
    await helpers.stop();
    expect((await failures).map((error) => error.kind)).toEqual(["outcome-unknown", "outcome-unknown"]);
    expect(started.map(exited)).toEqual([true, true]);
    expect(await failureOf(call(session))).toMatchObject({ kind: "unavailable" });
    expect(started).toHaveLength(2);
  });
});

describe("the helper program", () => {
  function start() {
    const child = fork(SPAWNED_PROXIES.connection, [], {
      execArgv: ["--experimental-strip-types", "--no-warnings"], serialization: "advanced", stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (chunk) => { output += String(chunk); });
    child.stderr!.on("data", (chunk) => { output += String(chunk); });
    const tell = (message: ToConnectionChild) => { child.send(message); };
    return { child, tell, output: () => output };
  }

  it("goes when Hattera does, with a stream to the app still open", async () => {
    const old = await fakeApp({ transport: "sse" });
    const { child, tell } = start();
    await once(child, "message");
    tell({ type: "settings", spec: old.spec });
    tell({ type: "request", id: 1, session: "s", method: "tools/list" });
    expect((await once(child, "message"))[0]).toEqual({ type: "leaving", id: 1 });
    tell({ type: "go", id: 1 });
    expect((await once(child, "message"))[0]).toMatchObject({ type: "result", id: 1 });
    child.disconnect();
    expect((await once(child, "exit"))[0]).toBe(0);
  });

  it("writes neither the address nor the key when it fails in a way nobody foresaw", async () => {
    const { child, tell, output } = start();
    await once(child, "message");
    tell({ type: "settings", spec: { type: "http", url: `not an address ${KEY}`, headers: bearer(KEY) } });
    expect((await once(child, "close"))[0]).toBe(1);
    expect(output()).toContain("A connection's helper stopped");
    expect(output()).toContain("child.ts");
    expect(output()).not.toMatch(new RegExp(`${KEY}|not an address`));
  });

  it("is one of the server's bundled programs, and runs without a source tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-connection-bundle-"));
    try {
      await build({ entryPoints: [join(SERVER_ROOT, "connections", "child.ts")], outdir: dir, bundle: true, platform: "node", target: "node20", format: "esm", logLevel: "silent" });
      expect(await probeConnectionHelper(join(dir, "child.js"), dir)).toEqual({ ok: true });
      // and the probe itself notices one that does not start
      expect(await probeConnectionHelper(join(dir, "missing.js"), dir)).toMatchObject({ error: "it did not start" });
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("the person's network settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-connection-tls-"));
  const tls = makeTestTls(dir);
  afterAll(() => removeTempDir(dir));
  const saved = { ...process.env };
  function network(settings: Record<string, string>) {
    for (const name of Object.keys(process.env)) if (/^(https?_proxy|no_proxy|node_use_env_proxy)$/i.test(name)) delete process.env[name];
    Object.assign(process.env, settings);
    cleanups.push(async () => { for (const name of [...Object.keys(settings), ...Object.keys(saved)]) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; });
  }

  it("send an http:// app through the person's proxy, and one on this computer past it", async () => {
    const mail = await app((seen, res) => reply(res, seen, text("through")));
    const forwarded: string[] = [];
    const proxy = createServer((req, res) => {
      forwarded.push(req.url!);
      let raw = "";
      req.on("data", (chunk) => { raw += String(chunk); });
      req.on("end", () => {
        void fetch(`http://127.0.0.1:${mail.port}/mcp`, { method: req.method, headers: { authorization: req.headers.authorization! }, ...(raw ? { body: raw } : {}) })
          .then(async (answer) => res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "text/plain" }).end(await answer.text()));
      });
    });
    await listen(proxy);
    cleanups.push(() => shut(proxy));
    network({ HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, NODE_USE_ENV_PROXY: "1" });
    const { helpers } = gateway({ away: { ...mail.spec, url: "http://mail.proxy-fixture.test/mcp" }, here: mail.spec });
    expect(await call(await helpers.session("away", ATLAS))).toContain("through");
    const through = forwarded.length;
    expect(new Set(forwarded)).toEqual(new Set(["http://mail.proxy-fixture.test/mcp"]));
    expect(await call(await helpers.session("here", ATLAS))).toContain("through");
    expect(forwarded).toHaveLength(through);
  });

  it.skipIf(!tls).each([false, true])("send an https:// app through the proxy's tunnel, and one on this computer past it (a call that is long silent: %s)", async (silent) => {
    const mail = await fakeApp({ tls, ...(silent ? { callDelayMs: 1_000 } : {}) });
    const port = Number(new URL(mail.url).port);
    const tunnels: string[] = [];
    const sockets = new Set<Socket>();
    const proxy = createServer((_req, res) => { res.writeHead(502).end(); });
    proxy.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      tunnels.push(req.url!);
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      for (const socket of [client, upstream]) { sockets.add(socket); socket.on("error", () => { client.destroy(); upstream.destroy(); }); }
    });
    await listen(proxy);
    cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await shut(proxy); });
    network({ HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, NODE_EXTRA_CA_CERTS: tls!.certPath });
    // As nodeProxyEnv has it for such an app.
    const spawn = () => hurried({ NODE_USE_ENV_PROXY: "1", NO_PROXY: "localhost,127.0.0.1,::1,[::1]" });
    const { helpers } = gateway({ away: { ...mail.spec, url: `https://${TEST_TLS_HOST}:${port}/mcp` }, here: mail.spec }, silent ? { spawn } : {});
    expect(await call(await helpers.session("away", ATLAS))).toContain("recorded");
    expect(new Set(tunnels)).toEqual(new Set([`${TEST_TLS_HOST}:${port}`]));
    const through = tunnels.length;
    expect(await call(await helpers.session("here", ATLAS))).toContain("recorded");
    expect(tunnels).toHaveLength(through);
  });
});
