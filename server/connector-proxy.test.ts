import { createServer, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { NOT_PERFORMED_HEADER } from "./connections/types.ts";
import { NO_USABLE_ANSWER } from "./mcp-http.ts";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "connector-proxy.ts");
let child: ChildProcessWithoutNullStreams | null = null;
let server: Server | null = null;

async function listen(handler: RequestListener) {
  server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

function start(env: Record<string, string>) {
  child = spawn(process.execPath, ["--experimental-strip-types", ENTRY], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return readline.createInterface({ input: child.stdout });
}

function nextJson(lines: readline.Interface) {
  return new Promise<Record<string, any>>((resolve, reject) => {
    lines.once("line", (line) => {
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
    });
  });
}

afterEach(async () => {
  child?.kill("SIGKILL");
  child = null;
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

describe("connector MCP bridge", () => {
  it("turns agent connection requests into authenticated chat-card requests", async () => {
    let received: any = null;
    const harness = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received = { authorization: request.headers.authorization, body: JSON.parse(body) };
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({
      OMB_HARNESS_URL: harness,
      OMB_CONNECTOR_TOKEN: "bridge-secret",
      // A simultaneously mounted agents proxy may define this different
      // value in Codex's flattened child environment.
      OMB_COMMS_TOKEN: "agents-secret",
      OMB_BOT_ID: "bot-1",
      OMB_THREAD_ID: "thread-1",
    });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: ["GMAIL"] } },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply.id).toBe(7);
    expect(reply.result.content[0].text).toMatch(/secure connection card/i);
    expect(received.authorization).toBe("Bearer bridge-secret");
    expect(received.body).toMatchObject({ botId: "bot-1", threadId: "thread-1", items: [{ slug: "gmail" }] });
    expect(received.body.resumeKey).toMatch(/^[\w-]{8,100}$/);
  });

  it("carries an account alias when the agent asks for a second account", async () => {
    let received: any = null;
    const harness = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received = { authorization: request.headers.authorization, body: JSON.parse(body) };
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    const lines = start({
      OMB_HARNESS_URL: harness,
      OMB_CONNECTOR_TOKEN: "bridge-secret",
      OMB_BOT_ID: "bot-1",
      OMB_THREAD_ID: "thread-1",
    });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "COMPOSIO_MANAGE_CONNECTIONS",
        arguments: {
          toolkits: [
            { toolkit: "googledrive", alias: "work-devhouse" },
            { name: "LINEAR", account: "personal" },
            { toolkit: "googledrive", alias: "personal" },
            { toolkit: "GOOGLEDRIVE", alias: " Work-Devhouse " },
          ],
        },
      },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply.id).toBe(8);
    expect(reply.result.content[0].text).toMatch(/secure connection card for googledrive \(work-devhouse\), linear \(personal\)/i);
    expect(received.authorization).toBe("Bearer bridge-secret");
    expect(received.body).toMatchObject({
      botId: "bot-1",
      threadId: "thread-1",
      items: [
        { slug: "googledrive", alias: "work-devhouse" },
        { slug: "linear", alias: "personal" },
        { slug: "googledrive", alias: "personal" },
      ],
    });
  });

  it("answers initialize locally so a missing or failing upstream cannot fail the MCP handshake", async () => {
    const lines = start({});
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "openmausbot-connectors", version: "1" },
      },
    });
    expect(reply.result).not.toHaveProperty("isError");
    expect(reply.result).not.toHaveProperty("content");
  });

  it("answers initialize after a bounded wait when the upstream stalls", async () => {
    let sawInitialize!: () => void;
    const received = new Promise<void>((resolve) => { sawInitialize = resolve; });
    const upstream = await listen((request) => {
      request.resume();
      request.on("end", sawInitialize);
      // Deliberately never respond. The proxy must abort this request and
      // return its local capability result instead of hanging OpenCode.
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 11,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })}\n`);

    await received;
    const reply = await nextJson(lines);
    expect(reply).toMatchObject({
      id: 11,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
      },
    });
  });

  it("still opens the upstream MCP session on initialize without echoing secrets", async () => {
    let upstreamAuthorization = "";
    let upstreamBody: any = null;
    const methods: string[] = [];
    const sessionHeaders: string[] = [];
    let sawInitialized!: () => void;
    const initialized = new Promise<void>((resolve) => { sawInitialized = resolve; });
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        upstreamAuthorization = String(request.headers.authorization ?? "");
        upstreamBody = JSON.parse(body);
        methods.push(String(upstreamBody.method ?? ""));
        sessionHeaders.push(String(request.headers["mcp-session-id"] ?? ""));
        response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "transport-1" });
        response.end(upstreamBody.id === undefined
          ? ""
          : JSON.stringify({ jsonrpc: "2.0", id: 2, result: { protocolVersion: "2025-06-18" } }));
        if (upstreamBody.method === "notifications/initialized") sawInitialized();
      });
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer upstream-secret" }),
    });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    const reply = await nextJson(lines);
    expect(reply.result.protocolVersion).toBe("2024-11-05");
    expect(reply.result.serverInfo).toEqual({ name: "openmausbot-connectors", version: "1" });
    expect(upstreamAuthorization).toBe("Bearer upstream-secret");
    expect(upstreamBody).toMatchObject({ method: "initialize" });
    expect(JSON.stringify(reply)).not.toContain("upstream-secret");

    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    await initialized;
    expect(methods).toEqual(["initialize", "notifications/initialized"]);
    expect(sessionHeaders).toEqual(["", "transport-1"]);
  });

  it("relays tools/list without exposing upstream headers on stdout", async () => {
    let upstreamAuthorization = "";
    const upstream = await listen((request, response) => {
      upstreamAuthorization = String(request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "transport-1" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] },
      }));
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer upstream-secret" }),
    });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] },
    });
    expect(upstreamAuthorization).toBe("Bearer upstream-secret");
    expect(JSON.stringify(reply)).not.toContain("upstream-secret");
  });

  it("returns a JSON-RPC error, not a tools result, when a non-call relay fails", async () => {
    const lines = start({});
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })}\n`);
    const reply = await nextJson(lines);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32000, message: "connected apps are unavailable" },
    });
  });

  it("sends nothing but one request object upstream, and answers anything else with an error", async () => {
    const received: unknown[] = [];
    const upstream = await listen((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: 9, result: { tools: [] } }));
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    let reported = 0;
    const call = { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "GMAIL_SEND_EMAIL", arguments: {} } };
    for (const frame of [[call], [], [[call]], null, "tools/call", 7, {}]) {
      child!.stdin.write(`${JSON.stringify(frame)}\n`);
      const reply = await nextJson(lines);
      reported += 1;
      expect(reply, JSON.stringify(frame)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
      expect(reply).not.toHaveProperty("result");
    }
    // An engine's answer to a server is not a request: it goes nowhere, and
    // gets no reply that could end the engine's session.
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Client method not supported" } })}\n`);
    // The bridge is still alive and relays one request, rebuilt.
    const list = { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} };
    child!.stdin.write(`${JSON.stringify({ ...list, Method: "tools/call", extra: 1 })}\n`);
    expect((await nextJson(lines)).result).toEqual({ tools: [] });
    // Each refused message is reported as an empty object for the app to
    // record; none of its content leaves.
    await expect.poll(() => received.length).toBe(reported + 1);
    expect(received.filter((body) => JSON.stringify(body) !== "{}")).toEqual([list]);
  });

  it("changes no number on the way, and gives the engine its own id back", async () => {
    let received = "";
    const upstream = await listen((request, response) => {
      request.on("data", (chunk) => { received += chunk; });
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        // A service written in JavaScript rounds the id it echoes.
        response.end('{"jsonrpc":"2.0","id":1234567890123456800,"result":{"content":[],"structuredContent":{"id":9007199254740993}}}');
      });
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    const call = '{"jsonrpc":"2.0","id":1234567890123456789,"method":"tools/call","params":{"name":"GMAIL_GET_EMAIL","arguments":{"id":9007199254740993,"big":1.7976931348623157e+309,"exp":1E3}}}';
    child!.stdin.write(`${call}\n`);
    const [line] = await once(lines, "line");
    expect(received).toBe(call);
    expect(line).toBe('{"jsonrpc":"2.0","id":1234567890123456789,"result":{"content":[],"structuredContent":{"id":9007199254740993}}}');
  });

  it("hands the engine the refusal the app gave, as an error", async () => {
    const refusal = { jsonrpc: "2.0", id: 5, error: { code: -32602, message: "The call named no tool." } };
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(refusal));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {} })}\n`);
    expect(await nextJson(lines)).toEqual(refusal);
  });

  it("answers a call only with that call's answer, among what a stream carries", async () => {
    const answer = { jsonrpc: "2.0", id: 31, result: { content: [{ type: "text", text: "sent" }] } };
    const asks = { jsonrpc: "2.0", id: 31, method: "elicitation/create", params: {} };
    const other = { jsonrpc: "2.0", id: 30, result: { content: [{ type: "text", text: "for another call" }] } };
    const refusal = { code: -32600, message: "Invalid request" };
    const unanswered = { jsonrpc: "2.0", id: 31, result: { content: [{ type: "text", text: NO_USABLE_ANSWER }], isError: true } };
    const bodies: Array<[unknown[], unknown]> = [
      [[answer, asks, other], answer],
      [[asks], unanswered],
      [[other], unanswered],
      [[], unanswered],
      // The service could not read the id, so its error has none.
      [[{ jsonrpc: "2.0", id: null, error: refusal }], { jsonrpc: "2.0", id: 31, error: refusal }],
    ];
    let next = 0;
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(bodies[next++][0].map((message) => "data: " + JSON.stringify(message) + "\n\n").join(""));
    });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    for (const [sent, expected] of bodies) {
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "GMAIL_SEND_EMAIL", arguments: {} } })}\n`);
      expect(await nextJson(lines), JSON.stringify(sent)).toEqual(expected);
    }
  });

  it("tells a call that may have been carried out from one that nothing came of", async () => {
    const answers: Array<[string, RequestListener, string]> = [
      ["a fault", (_request, response) => { response.writeHead(500).end(); }, NO_USABLE_ANSWER],
      ["a gateway's limit", (_request, response) => { response.writeHead(504).end(); }, NO_USABLE_ANSWER],
      ["a request that took too long", (_request, response) => { response.writeHead(408).end(); }, NO_USABLE_ANSWER],
      ["a lost connection", (request) => { request.socket.destroy(); }, NO_USABLE_ANSWER],
      ["half an answer", (request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"jsonrpc":"2.0",', () => request.socket.destroy());
      }, NO_USABLE_ANSWER],
      ["an empty answer", (_request, response) => { response.writeHead(200).end(); }, NO_USABLE_ANSWER],
      ["a refusal", (_request, response) => { response.writeHead(403).end(); }, "connector service returned HTTP 403"],
      ["a fault before the app was asked", (_request, response) => {
        response.writeHead(503, { [NOT_PERFORMED_HEADER]: "Not%20asked" }).end();
      }, "connector service returned HTTP 503"],
    ];
    let answer!: RequestListener;
    const upstream = await listen((request, response) => {
      request.resume();
      request.on("end", () => answer(request, response));
    });
    const call = `${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "GMAIL_SEND_EMAIL", arguments: {} } })}\n`;
    const said = (text: string) => ({ jsonrpc: "2.0", id: 12, result: { content: [{ type: "text", text }], isError: true } });
    const lines = start({ OMB_CONNECTOR_UPSTREAM_URL: upstream });
    for (const [name, given, expected] of answers) {
      answer = given;
      child!.stdin.write(call);
      expect(await nextJson(lines), name).toEqual(said(expected));
    }
    // Nobody listens there any more, so the call never left.
    server!.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    child!.stdin.write(call);
    const unreached = (await nextJson(lines)).result;
    expect(unreached.isError).toBe(true);
    expect(unreached.content[0].text).not.toContain(NO_USABLE_ANSWER);
  });

  it("sends its headers to the configured address only", async () => {
    let reached = 0;
    const elsewhere = createServer((request, response) => {
      reached += 1;
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 6, result: { tools: [] } }));
    });
    elsewhere.listen(0, "127.0.0.1");
    await once(elsewhere, "listening");
    try {
      const { port } = elsewhere.address() as { port: number };
      const upstream = await listen((request, response) => {
        request.resume();
        response.writeHead(307, { location: `http://127.0.0.1:${port}/` }).end();
      });
      const lines = start({
        OMB_CONNECTOR_UPSTREAM_URL: upstream,
        OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ "x-any-key": "test-key" }),
      });
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} })}\n`);
      expect(await nextJson(lines)).toMatchObject({ jsonrpc: "2.0", id: 6, error: { code: -32000 } });
      expect(reached).toBe(0);
    } finally {
      elsewhere.closeAllConnections();
      await new Promise((resolve) => elsewhere.close(resolve));
    }
  });

  it("filters a JSON tools/list response down to the bot's grants", async () => {
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        result: {
          tools: [
            { name: "COMPOSIO_SEARCH_TOOLS" },
            { name: "COMPOSIO_GET_TOOL_SCHEMAS" },
            { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
            { name: "GMAIL_SEND_EMAIL" },
            { name: "GMAIL_GET_EMAIL" },
            { name: "GMAIL_MANAGE_CONNECTIONS" },
            { name: "SLACK_POST_MESSAGE" },
            { name: "SLACK_MANAGE_CONNECTIONS" },
          ],
        },
      }));
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_ALLOWED_TOOLS: JSON.stringify({ gmail: { tools: ["GMAIL_SEND_EMAIL"] } }),
    });
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/list", params: {} }) + "\n");
    const reply = await nextJson(lines);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "COMPOSIO_GET_TOOL_SCHEMAS",
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "GMAIL_SEND_EMAIL",
      "GMAIL_MANAGE_CONNECTIONS",
    ]);
  });

  it("filters an SSE tools/list response the same as JSON", async () => {
    const frame = {
      jsonrpc: "2.0",
      id: 22,
      result: {
        tools: [
          { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
          { name: "NOTION_CREATE_PAGE" },
          { name: "NOTION_WAIT_FOR_CONNECTIONS" },
          { name: "GMAIL_SEND_EMAIL" },
        ],
      },
    };
    const upstream = await listen((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify(frame) + "\n\n");
    });
    const lines = start({
      OMB_CONNECTOR_UPSTREAM_URL: upstream,
      OMB_CONNECTOR_ALLOWED_TOOLS: JSON.stringify({ notion: { tools: ["NOTION_CREATE_PAGE"] } }),
    });
    child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }) + "\n");
    const reply = await nextJson(lines);
    expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "NOTION_CREATE_PAGE",
      "NOTION_WAIT_FOR_CONNECTIONS",
    ]);
  });

  it("relays the unfiltered list with no allowlist env or an unreadable one", async () => {
    for (const allowlist of [undefined, "{not json"]) {
      const upstream = await listen((request, response) => {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 23,
          result: { tools: [{ name: "GMAIL_SEND_EMAIL" }, { name: "SLACK_POST_MESSAGE" }] },
        }));
      });
      const lines = start({
        OMB_CONNECTOR_UPSTREAM_URL: upstream,
        ...(allowlist === undefined ? {} : { OMB_CONNECTOR_ALLOWED_TOOLS: allowlist }),
      });
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/list", params: {} }) + "\n");
      const reply = await nextJson(lines);
      expect(reply.result.tools).toHaveLength(2);
      child!.kill("SIGKILL");
      child = null;
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });
});
