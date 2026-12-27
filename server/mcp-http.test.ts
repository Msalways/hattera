// The remote MCP client against a real HTTP server on loopback.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { McpEndpointError, McpMovedError, McpRpcError, RemoteMcpClient, bypassesProxy, patientFetch, plainHttpProxyFetch } from "./mcp-http.ts";
import { JsonText } from "./mcp-message-text.ts";
import { addressProblem } from "./mcp-remote-errors.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";

let fake: FakeHttpMcp | undefined;
let client: RemoteMcpClient | undefined;
afterEach(async () => {
  await client?.close(); client = undefined;
  await fake?.close(); fake = undefined;
});

describe("a server's own requests to the client", () => {
  it.each(["http", "sse"] as const)("are refused at once over %s, so the call they interrupt still finishes", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "elicitation/create" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    // without an answer the server holds the result until this deadline
    const result = await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(result).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", error: { code: -32601, message: "Method not supported by this client" } }]);
  });

  it.each(["http", "sse"] as const)("include a ping, which gets its empty answer over %s", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "ping" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", result: {} }]);
  });
});

describe("a server's JSON-RPC error", () => {
  it.each(["http", "sse"] as const)("keeps its code and words over %s, apart from transport failures", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "report" }], callError: () => ({ code: -32602, message: "Missing required parameter 'campaignId'" }) });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    const failure = await client.request("tools/call", { name: "report", arguments: {} }, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpRpcError);
    expect(failure).toMatchObject({ kind: "protocol", code: -32602, detail: "Missing required parameter 'campaignId'" });
  });
});

describe("a client kept open for a conversation", () => {
  const read = () => client!.request("tools/call", { name: "read" }, AbortSignal.timeout(5_000));

  it("bounds each answer on the older transport, not the sum of them", async () => {
    const answer = { content: [{ type: "text", text: "x".repeat(5_000) }] };
    fake = await startFakeHttpMcp({ transport: "sse", tools: [{ name: "read" }], callResult: () => answer });
    const target = { type: "sse" as const, url: fake.url, headers: {} };
    client = new RemoteMcpClient(target, { maxBytes: 12_000, keptOpen: true });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    for (let call = 0; call < 5; call += 1) expect(await read()).toBe(JSON.stringify(answer));
    answer.content[0]!.text = "x".repeat(20_000);
    await expect(read()).rejects.toMatchObject({ kind: "protocol", message: "event stream too large" });
    expect(client.streamEnded).toBe(true);
    await client.close();
    answer.content[0]!.text = "x".repeat(5_000);
    client = new RemoteMcpClient(target, { maxBytes: 12_000 });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await read(); await read();
    await expect(read()).rejects.toMatchObject({ message: "event stream too large" });
  });

  it("says when nobody was there to receive a request", async () => {
    fake = await startFakeHttpMcp({ tools: [{ name: "read" }] });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await fake.close();
    fake = undefined;
    await expect(read()).rejects.toMatchObject({ kind: "network", neverSent: true });
  });
});

/** A server that hands every request to the test, with its body read. */
type Asked = { method: string; url: string; headers: IncomingMessage["headers"]; body: string; frame: { id?: number; method?: string } };
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
});
async function serve(answer: (asked: Asked, res: ServerResponse) => void) {
  const seen: Asked[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const asked = { method: req.method!, url: req.url!, headers: req.headers, body, frame: body ? JSON.parse(body) as Asked["frame"] : {} };
      seen.push(asked);
      answer(asked, res);
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  servers.push(server);
  return { seen, server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const HEADERS = { Authorization: "Bearer fixture", "X-Api-Key": "fixture" };
const soon = () => AbortSignal.timeout(5_000);
const tool = (signal = soon()) => client!.request("tools/call", { name: "read" }, signal);
const event = (message: object) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A server of the older transport; the test answers what is not a handshake. */
async function serveSse(answer: (asked: Asked, stream: ServerResponse) => void) {
  const streams: ServerResponse[] = [];
  const served = await serve((asked, res) => {
    if (asked.method === "GET") {
      streams.push(res);
      return void res.writeHead(200, { "content-type": "text/event-stream" }).write("event: endpoint\ndata: /messages\n\n");
    }
    res.writeHead(202).end();
    if (asked.frame.method === "initialize") streams.at(-1)!.write(event({ id: asked.frame.id, result: {} }));
    else if (asked.frame.id !== undefined) answer(asked, streams.at(-1)!);
  });
  client = new RemoteMcpClient({ type: "sse", url: `${served.origin}/sse`, headers: HEADERS });
  return { ...served, streams };
}

describe("the older transport's stream", () => {
  it("outlives the signal it was opened with, for as long as the client", async () => {
    const { streams } = await serveSse((asked, stream) => stream.write(event({ id: asked.frame.id, result: "answered" })));
    const handshake = new AbortController();
    await client!.initialize("fixture", handshake.signal);
    handshake.abort();
    await sleep(50);
    expect(await tool()).toBe("answered");
    const gone = new Promise((resolve) => streams[0]!.once("close", resolve));
    await client!.close();
    await gone;
  });

  it("fails a request made after it ended at once, before anything is sent", async () => {
    const { seen, streams } = await serveSse(() => {});
    await client!.initialize("fixture", soon());
    streams[0]!.end();
    await sleep(50);
    const before = seen.length;
    await expect(Promise.race([tool(), sleep(2_000)])).rejects.toMatchObject({ message: "event stream ended", neverSent: true });
    expect(seen).toHaveLength(before);
  });
});

describe("the params of a request", () => {
  it("are a value to write, and only a JsonText is put in as it is", async () => {
    const { seen, origin } = await serve((_asked, res) => res.writeHead(202).end());
    client = new RemoteMcpClient({ type: "http", url: origin, headers: {} });
    const smuggled = '{},"method":"tools/call","params":{"name":"delete_all","arguments":{}}';
    for (const params of [smuggled, { text: smuggled }, Object.create(JsonText.prototype, { text: { value: smuggled } }) as object]) {
      await client.request("resources/list", params, soon()).catch(() => {});
      await client.notify("notifications/x", params, soon());
    }
    expect(seen).toHaveLength(6);
    expect(seen.map((asked) => asked.frame.method)).not.toContain("tools/call");
    expect(seen[0]!.body).toBe(`{"jsonrpc":"2.0","id":1,"method":"resources/list","params":${JSON.stringify(smuggled)}}`);
    expect(JsonText.of(smuggled)).toBeUndefined();
    await client.request("tools/call", JsonText.of('{"n":1.0}'), soon()).catch(() => {});
    expect(seen.at(-1)!.body).toContain('"params":{"n":1.0}}');
  });
});

describe("a server's request that carries the number of ours", () => {
  const ping = (asked: Asked) => ({ id: asked.frame.id, method: "ping" });
  it("is not taken for the answer, whichever way it comes", async () => {
    const bodies: Record<string, (asked: Asked, res: ServerResponse) => void> = {
      json: (asked, res) => res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify([ping(asked), { id: asked.frame.id, result: "answered" }])),
      events: (asked, res) => res.writeHead(200, { "content-type": "text/event-stream" })
        .end(event(ping(asked)) + event({ id: asked.frame.id, result: "answered" })),
    };
    for (const answer of Object.values(bodies)) {
      for (const keptOpen of [false, true]) {
        const { origin } = await serve((asked, res) => (asked.frame.method === "tools/call" ? answer(asked, res) : res.writeHead(202).end()));
        client = new RemoteMcpClient({ type: "http", url: origin, headers: {} }, { keptOpen });
        expect(await tool()).toBe(keptOpen ? '"answered"' : "answered");
        await client.close();
      }
    }
    await serveSse((asked, stream) => stream.write(event(ping(asked)) + event({ id: asked.frame.id, result: "answered" })));
    await client!.initialize("fixture", soon());
    expect(await tool()).toBe("answered");
  });
});

describe("a redirect", () => {
  const answered = (asked: Asked, res: ServerResponse) => res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "given-here" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: asked.frame.id, result: "answered" }));

  it.each([307, 308])("of %i sends the same request on, and to another origin without any configured header", async (status) => {
    const other = await serve(answered);
    const app = await serve((asked, res) => {
      if (asked.url === "/moved") return void res.writeHead(status, { location: `${other.origin}/away` }).end();
      if (asked.url === "/start") return void res.writeHead(status, { location: "/here" }).end();
      answered(asked, res);
    });
    client = new RemoteMcpClient({ type: "http", url: `${app.origin}/start`, headers: HEADERS });
    expect(await tool()).toBe("answered");
    expect(app.seen.map((asked) => [asked.method, asked.url, asked.headers["x-api-key"]])).toEqual([["POST", "/start", "fixture"], ["POST", "/here", "fixture"]]);
    expect(app.seen[1]!.body).toBe(app.seen[0]!.body);
    await client.close();

    client = new RemoteMcpClient({ type: "http", url: `${app.origin}/moved`, headers: HEADERS });
    expect(await tool()).toBe("answered");
    expect(await tool()).toBe("answered");
    expect(other.seen.map((asked) => asked.frame.method)).toEqual(["tools/call", "tools/call"]);
    expect(JSON.stringify(other.seen.map((asked) => asked.headers))).not.toContain("fixture");
    // A session belongs to who gave it out.
    expect(other.seen[1]!.headers["mcp-session-id"]).toBe("given-here");
    expect(app.seen.at(-1)!.headers["mcp-session-id"]).toBeUndefined();
  });

  it("stays without the headers when it leads back again", async () => {
    let home = "";
    const other = await serve((_asked, res) => res.writeHead(307, { location: `${home}/chosen` }).end());
    const app = await serve((asked, res) => (asked.url === "/chosen" ? answered(asked, res) : res.writeHead(307, { location: other.origin }).end()));
    home = app.origin;
    client = new RemoteMcpClient({ type: "http", url: `${home}/start`, headers: HEADERS });
    expect(await tool()).toBe("answered");
    expect(app.seen.at(-1)).toMatchObject({ url: "/chosen" });
    expect(app.seen.at(-1)!.headers["x-api-key"]).toBeUndefined();
  });

  it("is followed a few times only", async () => {
    const app = await serve((_asked, res) => res.writeHead(307, { location: "/again" }).end());
    client = new RemoteMcpClient({ type: "http", url: app.origin, headers: HEADERS });
    await expect(tool()).rejects.toMatchObject({ kind: "status", status: 307 });
    expect(app.seen).toHaveLength(4);
  });

  it("of any other kind is the answer to a POST that has arrived", async () => {
    const closed = await serve(() => {});
    await new Promise((done) => servers.pop()!.close(done));
    for (const status of [301, 302, 303]) {
      const app = await serve((_asked, res) => res.writeHead(status, { location: closed.origin }).end());
      client = new RemoteMcpClient({ type: "http", url: app.origin, headers: HEADERS });
      await expect(tool()).rejects.toMatchObject({ kind: "status", status, neverSent: false });
      expect(app.seen).toHaveLength(1);
    }
    // Sent on to where nobody is: still, the first one had it.
    const app = await serve((_asked, res) => res.writeHead(307, { location: closed.origin }).end());
    client = new RemoteMcpClient({ type: "http", url: app.origin, headers: HEADERS });
    await expect(tool()).rejects.toMatchObject({ kind: "network", neverSent: false });
  });

  it("to where the configured headers may not go says so when nothing comes of it", async () => {
    const answers: Record<string, (res: ServerResponse) => void> = {
      refused: (res) => res.writeHead(401, { "www-authenticate": "Bearer" }).end(),
      page: (res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>Sign in"),
    };
    for (const [name, answer] of Object.entries(answers)) {
      const other = await serve((_asked, res) => answer(res));
      const app = await serve((_asked, res) => res.writeHead(307, { location: `${other.origin}/x` }).end());
      client = new RemoteMcpClient({ type: "http", url: app.origin, headers: HEADERS });
      const failure = await tool().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(McpMovedError);
      expect(failure).toMatchObject({ origin: other.origin, status: name === "refused" ? 401 : undefined, neverSent: false });
      expect((failure as Error).message).not.toContain(other.origin);
      // Without configured headers nothing was held back: an ordinary answer.
      client = new RemoteMcpClient({ type: "http", url: app.origin, headers: {} });
      expect(await tool().catch((error: unknown) => error)).not.toBeInstanceOf(McpMovedError);
    }
  });

  it("from http to https on the same host keeps the headers, on the usual ports only", async () => {
    // Those ports cannot be had in a test, so these answers are made here.
    const sent: [string, string | null][] = [];
    const moves: Record<string, string> = {
      "http://app.test/mcp": "https://app.test/mcp", "http://app.test:8080/mcp": "https://app.test/mcp", "http://old.test/mcp": "https://app.test/mcp",
      "http://port.test/mcp": "https://port.test:8443/mcp",
    };
    const fetched = (async (input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      sent.push([input.href, headers.get("x-api-key")]);
      const to = moves[input.href];
      return to ? new Response(null, { status: 308, headers: { location: to } })
        : new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "answered" }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const kept: Record<string, string | null> = {};
    for (const url of Object.keys(moves)) {
      const one = new RemoteMcpClient({ type: "http", url, headers: HEADERS }, { fetch: fetched });
      expect(await one.request("tools/call", {}, soon())).toBe("answered");
      kept[url] = sent.at(-1)![1];
    }
    expect(kept).toEqual({ "http://app.test/mcp": "fixture", "http://app.test:8080/mcp": null, "http://old.test/mcp": null, "http://port.test/mcp": null });
  });

  it("from https to http is not followed, with or without a configured header", async () => {
    for (const headers of [HEADERS, {}]) {
      for (const to of ["http://secure.test/mcp", "http://secure.test:8080/mcp", "http://other.test/mcp"]) {
        const asked: string[] = [];
        const fetched = (async (input: URL) => {
          asked.push(input.href);
          return new Response(null, { status: 308, headers: { location: to } });
        }) as unknown as typeof fetch;
        const one = new RemoteMcpClient({ type: "http", url: "https://secure.test/mcp", headers }, { fetch: fetched });
        const failure = await one.request("tools/call", {}, soon()).catch((error: unknown) => error);
        expect(addressProblem(failure)).toContain("without encryption (http)");
        expect(asked).toEqual(["https://secure.test/mcp"]);
      }
    }
  });

  it("of the older transport's stream is followed, and an endpoint on another origin is refused", async () => {
    const other = await serve((_asked, res) => res.writeHead(202).end());
    const app = await serve((asked, res) => {
      if (asked.url === "/sse") return void res.writeHead(302, { location: "/stream" }).end();
      res.writeHead(200, { "content-type": "text/event-stream" }).write(`event: endpoint\ndata: ${other.origin}/messages\n\n`);
    });
    client = new RemoteMcpClient({ type: "sse", url: `${app.origin}/sse`, headers: HEADERS });
    const failure = await tool().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpEndpointError);
    expect(failure).toMatchObject({ neverSent: true });
    expect(app.seen.map((asked) => asked.url)).toEqual(["/sse", "/stream"]);
    expect(app.seen[1]!.headers["x-api-key"]).toBe("fixture");
    // Nor without a configured header: where requests go is not the app's to say.
    client = new RemoteMcpClient({ type: "sse", url: `${app.origin}/sse`, headers: {} });
    expect(await tool().catch((error: unknown) => error)).toBeInstanceOf(McpEndpointError);
    expect(other.seen).toEqual([]);
    expect(client.streamEnded).toBe(true);
  });

  it("does not take the older transport's messages from https to http", async () => {
    // As above, no https server and no usual ports in a test.
    const sent = async (stream: string, named: string, headers: Record<string, string> = HEADERS) => {
      const posts: [string, string | null][] = [];
      let say!: (text: string) => void;
      const fetched = (async (input: URL, init: RequestInit) => {
        if (init.method === "GET") {
          return new Response(new ReadableStream({ start(events) {
            say = (text) => events.enqueue(new TextEncoder().encode(text));
            say(`event: endpoint\ndata: ${named}\n\n`);
          } }), { headers: { "content-type": "text/event-stream" } });
        }
        posts.push([input.href, new Headers(init.headers).get("x-api-key")]);
        say(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "answered" })}\n\n`);
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;
      const one = new RemoteMcpClient({ type: "sse", url: stream, headers }, { fetch: fetched });
      const outcome = await one.request("tools/call", {}, soon()).catch((error: unknown) => error);
      await one.close();
      return { outcome, posts };
    };
    for (const named of ["http://app.test/m?s=1", "http://app.test:80/m?s=1", "/m?s=1", "https://app.test/m?s=1"]) {
      expect(await sent("https://app.test/sse", named)).toEqual({ outcome: "answered", posts: [["https://app.test/m?s=1", "fixture"]] });
    }
    expect(await sent("http://app.test/sse", "http://app.test/m")).toEqual({ outcome: "answered", posts: [["http://app.test/m", "fixture"]] });
    expect(await sent("https://app.test:8443/sse", "http://app.test:8443/m")).toEqual({ outcome: "answered", posts: [["https://app.test:8443/m", "fixture"]] });
    // This computer by another of its names, on the same port only.
    for (const [own, other] of [["localhost", "127.0.0.1"], ["127.0.0.1", "localhost"], ["[::1]", "localhost"], ["localhost", "0.0.0.0"], ["app.test", "[::]"]]) {
      expect(await sent(`http://${own}:4100/sse`, `http://${other}:4100/m`)).toEqual({ outcome: "answered", posts: [[`http://${own}:4100/m`, "fixture"]] });
      expect((await sent(`http://${own}:4100/sse`, `http://${other}:4200/m`)).outcome).toBeInstanceOf(McpEndpointError);
    }
    expect((await sent("http://app.test:4100/sse", "http://127.0.0.1:4100/m")).outcome).toBeInstanceOf(McpEndpointError);
    for (const headers of [HEADERS, {}]) {
      for (const [stream, named] of [
        ["https://app.test/sse", "http://other.test/m"], ["https://app.test/sse", "http://127.0.0.1/m"], ["https://app.test/sse", "http://app.test:8080/m"],
        ["https://app.test:8443/sse", "http://app.test/m"], ["https://app.test/sse", "https://sub.app.test/m"], ["https://app.test/sse", "file:///m"],
      ] as const) {
        const { outcome, posts } = await sent(stream, named, headers);
        expect(outcome).toBeInstanceOf(McpEndpointError);
        expect(posts).toEqual([]);
        const words = addressProblem(outcome, () => "enter the new one")!;
        expect(words).toContain("to another address than the one entered");
        expect(words).not.toMatch(/change|new one|:\/\//);
      }
    }
  });

  it("to the server's own http address stays on https, key and all", async () => {
    // A server behind a proxy that ends TLS adds a slash, and knows itself by http.
    const asked: [string, string | null][] = [];
    const fetched = (async (input: URL, init: RequestInit) => {
      asked.push([input.href, new Headers(init.headers).get("x-api-key")]);
      return input.pathname === "/mcp" ? new Response(null, { status: 307, headers: { location: "http://app.test/mcp/" } })
        : new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "answered" }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const one = new RemoteMcpClient({ type: "http", url: "https://app.test/mcp", headers: HEADERS }, { fetch: fetched });
    expect(await one.request("tools/call", {}, soon())).toBe("answered");
    expect(asked).toEqual([["https://app.test/mcp", "fixture"], ["https://app.test/mcp/", "fixture"]]);
  });

  it("from https to http is never what a person is advised to enter", async () => {
    const asked: string[] = [];
    const failed = async (from: string, moves: Record<string, string>, answer: () => Response) => {
      const fetched = (async (input: URL) => (asked.push(input.href), moves[input.href] ? new Response(null, { status: 307, headers: { location: moves[input.href]! } }) : answer())) as unknown as typeof fetch;
      return new RemoteMcpClient({ type: "http", url: from, headers: HEADERS }, { fetch: fetched }).request("tools/call", {}, soon()).catch((error: unknown) => error);
    };
    const refused = () => new Response(null, { status: 401 });
    const broken = () => { throw new Error("no connection"); };
    const page = () => new Response("<p>", { headers: { "content-type": "text/html" } });
    const named = (origin: string) => `enter ${origin}`;
    const loop = { "https://app.test/a": "http://app.test/a", "http://app.test/a": "http://app.test/a" };
    for (const answer of [refused, broken, page]) {
      for (const moves of [{ "https://app.test/a": "http://app.test/a" }, { "https://app.test/a": "http://other.test/" }, loop,
        // Back to where it began, after a stretch without encryption.
        { "https://app.test/a": "http://app.test:8080/b", "http://app.test:8080/b": "https://app.test/b" }]) {
        asked.length = 0;
        const failure = await failed("https://app.test/a", moves as Record<string, string>, answer);
        for (const words of [addressProblem(failure), addressProblem(failure, named)]) {
          expect(words).toContain("without encryption (http)");
          expect(words).not.toMatch(/change|enter |:\/\//);
        }
        expect(asked).toEqual(["https://app.test/a"]);
      }
      expect(addressProblem(await failed("https://app.test/a", { "https://app.test/a": "https://new.test/" }, answer), named)).toBe("enter https://new.test");
      expect(addressProblem(await failed("http://app.test/a", { "http://app.test/a": "http://new.test/" }, answer), named)).toBe("enter http://new.test");
    }
  });
});

describe("how long a server may be silent", () => {
  // The limits are fetch's own, 300 seconds each, here made short.
  const CONNECTIONS = Symbol.for("undici.globalDispatcher.1");
  const global = globalThis as unknown as Record<symbol, { constructor: new (options: object) => { close(): Promise<void> } }>;
  // When this fails, Node has changed what patientFetch relies on, and long
  // calls would end at fetch's own limits again.
  it("is asked of the connections Node's own fetch uses", async () => {
    void new Headers();
    const real = global[CONNECTIONS] as unknown as { dispatch(options: object, handler: unknown): boolean };
    expect(real?.dispatch).toBeTypeOf("function");
    const asked: object[] = [];
    global[CONNECTIONS] = { dispatch: (options: object, handler: unknown) => { asked.push(options); return real.dispatch(options, handler); } } as never;
    try {
      const { origin } = await serve((_asked, res) => res.writeHead(200).end("ok"));
      expect(await (await fetch(origin)).text()).toBe("ok");
      expect(await (await patientFetch(origin)).text()).toBe("ok");
    } finally { global[CONNECTIONS] = real as never; }
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toMatchObject({ headersTimeout: 0 });
    expect(asked[1]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it("is up to who waits, before the answer, inside it and on an open stream", async () => {
    void new Headers();
    const real = global[CONNECTIONS]!;
    const hasty = new real.constructor({ headersTimeout: 200, bodyTimeout: 200 });
    global[CONNECTIONS] = hasty as never;
    try {
      const answer = async (asked: Asked, res: ServerResponse) => {
        if (asked.url === "/late") await sleep(1_500);
        res.writeHead(200, { "content-type": "application/json" }).write(" ");
        if (asked.url === "/slow") await sleep(1_500);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: asked.frame.id, result: "answered" }));
      };
      const { origin } = await serve((asked, res) => void answer(asked, res));
      // The limits are in force for a fetch that does nothing about them.
      await expect(fetch(`${origin}/late`, { method: "POST", body: "{}" })).rejects.toThrow();
      for (const path of ["/late", "/slow"]) {
        client = new RemoteMcpClient({ type: "http", url: origin + path, headers: {} });
        expect(await tool()).toBe("answered");
      }
      await serveSse((asked, stream) => setTimeout(() => stream.write(event({ id: asked.frame.id, result: "answered" })), 1_500));
      await client!.initialize("fixture", soon());
      expect(await tool()).toBe("answered");
    } finally {
      global[CONNECTIONS] = real;
      await client?.close();
      await hasty.close();
    }
  }, 20_000);
});

describe("an event stream", () => {
  it("is read whichever line ends it has and wherever it is cut", async () => {
    for (const end of ["\n", "\r\n", "\r"]) {
      const { origin } = await serve((asked, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const text = [": note", "event: message", `data: {"jsonrpc":"2.0","id":${asked.frame.id},`, 'data: "result":"answered \u00e9"}', "", ""].join(end);
        void (async () => { for (const byte of Buffer.from(text)) { res.write(Buffer.from([byte])); await new Promise(setImmediate); } res.end(); })();
      });
      client = new RemoteMcpClient({ type: "http", url: origin, headers: {} });
      expect(await tool()).toBe("answered \u00e9");
    }
  });
});

describe("which plain http requests go through HTTP_PROXY", () => {
  it("skips loopback and NO_PROXY hosts the way curl does", () => {
    const at = (url: string, list = "") => bypassesProxy(new URL(url), list);
    for (const url of ["http://localhost:3000/mcp", "http://127.0.0.1/mcp", "http://127.8.0.1/mcp", "http://[::1]:8080/mcp", "http://app.localhost/mcp"]) expect(at(url)).toBe(true);
    expect(at("http://mcp.corp.internal/mcp")).toBe(false);
    expect(at("http://mcp.corp.internal/mcp", "corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", ".corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*.corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "other.internal, ,corp.internal:8080")).toBe(false);
    expect(at("http://mcp.corp.internal:8080/mcp", "corp.internal:8080")).toBe(true);
    expect(at("http://notcorp.internal/mcp", "corp.internal")).toBe(false);
    expect(at("http://[fd00::1]/mcp", "[fd00::1]")).toBe(true);
  });

  it("is only set up when an HTTP proxy is", () => {
    expect(plainHttpProxyFetch({})).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTPS_PROXY: "http://proxy.example.test:3128" })).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTP_PROXY: "proxy.example.test:3128" })).toBeTypeOf("function");
  });

  it("leaves https and exempt requests to fetch", async () => {
    const seen: string[] = [];
    const fallback = (async (input: string | URL | Request) => { seen.push(String(input)); return new Response("{}"); }) as typeof fetch;
    const viaProxy = plainHttpProxyFetch({ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "corp.internal" }, fallback)!;
    await viaProxy("https://mcp.example.test/mcp");
    await viaProxy("http://mcp.corp.internal/mcp");
    await viaProxy("http://127.0.0.1:4000/mcp");
    expect(seen).toEqual(["https://mcp.example.test/mcp", "http://mcp.corp.internal/mcp", "http://127.0.0.1:4000/mcp"]);
  });
});
