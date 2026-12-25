import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkRequestListeners, findListeners } from "./check-request-listeners.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = [];
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const HOLD = 'import { holdConnections, holdRequests, holdUpgrades } from "../shared/request-listener.mjs";\n';
const HTTP = 'import http, { createServer } from "node:http";\n';
const rules = (text) => findListeners("server/x.ts", text).map((hit) => hit.rule);

describe("listeners", () => {
  it("fails a server whose handler is not held, however the server is made", () => {
    for (const text of [
      "createServer((req, res) => res.end());",
      "createServer(handler);",
      "createServer({ keepAlive: true }, handler);",
      "http.createServer(handler);",
      "new http.Server(handler);",
      "const held = wrap(handler); createServer(held);",
      "function start({ createServer = http.createServer }) { createServer(handler); }",
    ]) expect(rules(HTTP + HOLD + text), text).toEqual(["server handler"]);
    expect(rules('import { createServer as make } from "node:https";\nmake(handler);')).toEqual(["server handler"]);
    expect(rules('import { createServer as net } from "node:net";\nnet(handler);')).toEqual(["server handler"]);
    for (const text of [
      "const http_1 = require('http');\n(0, http_1.createServer)(handler);",
      "const { createServer: make } = require('node:http');\nmake(handler);",
      "const { createServer } = await import('node:http');\ncreateServer(handler);",
      'import http2 from "node:http2";\nconst make = http2.createSecureServer;\nmake({ key }, handler);',
      'import * as net from "node:net";\nconst { createServer: open } = net;\nopen(handler);',
      'import { createSocket } from "node:dgram";\ncreateSocket("udp4", onPacket);',
      'import { WebSocketServer } from "ws";\nnew WebSocketServer({ port: 0 });',
    ]) expect(rules(text), text).toEqual(["server handler"]);
    expect(rules('import { createSocket } from "node:dgram";\nimport { WebSocketServer } from "ws";\ncreateSocket("udp4"); createSocket({ type: "udp4" }); new WebSocketServer({ noServer: true });')).toEqual([]);
  });

  it("passes a held one, and a server with no handler", () => {
    for (const text of [
      "createServer(holdRequests(handler, log));",
      "createServer({ keepAlive: true }, holdRequests(handler, log));",
      "const held = holdRequests(handler, log); createServer(held);",
      "createServer();",
      "createServer({ keepAlive: true });",
    ]) expect(rules(HTTP + HOLD + text), text).toEqual([]);
    expect(rules(`${HOLD}import { createServer as net } from "node:net";\nnet(holdConnections(open, log));`)).toEqual([]);
  });

  it("follows call, apply and bind", () => {
    for (const text of [
      "createServer.call(null, handler);",
      "createServer.apply(null, [handler]);",
      "createServer.apply(null, everything);",
      "http.createServer.bind(http, handler)();",
    ]) expect(rules(HTTP + HOLD + text), text).toContain("server handler");
    expect(rules(`${HTTP}${HOLD}createServer.call(null, holdRequests(handler, log)); createServer.apply(null, [holdRequests(handler, log)]);`)).toEqual([]);
    expect(rules(`${HTTP}const server = createServer();\nserver.on.call(server, "request", handler);`)).toEqual(["request listener"]);
  });

  it("follows a `let`, and node:events' own on and once", () => {
    expect(rules(`${HTTP}let make = createServer;\nmake(handler);`)).toEqual(["server handler"]);
    expect(rules(`${HTTP}let make;\nmake = http.createServer;\nmake(handler);`)).toEqual(["server handler"]);
    expect(rules(`${HTTP}${HOLD}let make = createServer;\nmake(holdRequests(handler, log));`)).toEqual([]);
    const events = 'import { on, once } from "node:events";\n';
    expect(rules(`${events}on(server, "request", handler);`)).toEqual(["request listener"]);
    expect(rules(`${events}for await (const [req, res] of on(server, "request")) answer(req, res);`)).toEqual(["request listener"]);
    expect(rules(`import events from "node:events";\nevents.once(server, "upgrade");`)).toEqual(["upgrade listener"]);
    expect(rules(`${events}await once(server, "listening");`)).toEqual([]);
  });

  it("fails a wrapper whose log drops the error", () => {
    for (const log of ["() => {}", "(_error) => {}", "function () {}", "() => console.error('failed')", "drop", "quiet"]) {
      const text = `${HTTP}${HOLD}function drop() {}\nconst quiet = () => {};\ncreateServer(holdRequests(handler, ${log}));`;
      expect(findListeners("server/x.ts", text).map((hit) => hit.message), log).toEqual([expect.stringContaining("drops the error")]);
    }
    for (const log of ["(error) => console.error(error)", "log", "logFailure('a request')", "keep"]) {
      expect(rules(`${HTTP}${HOLD}function keep(error) { console.error(error); }\ncreateServer(holdRequests(handler, ${log}));`), log).toEqual([]);
    }
  });

  it("accepts only the shared wrapper, and the right one", () => {
    expect(rules(`${HTTP}function holdRequests(handle) { return handle; }\ncreateServer(holdRequests(handler));`)).toEqual(["server handler"]);
    expect(rules(`${HTTP}import { holdRequests } from "./mine.ts";\ncreateServer(holdRequests(handler));`)).toEqual(["server handler"]);
    expect(rules(`${HTTP}${HOLD}createServer(holdUpgrades(handler, log));`)).toEqual(["server handler"]);
  });

  it("fails request and upgrade listeners that are not held, not a client's own upgrade", () => {
    expect(rules(`${HOLD}server.on("request", handler);\nserver.on("upgrade", handler);\nserver?.on("upgrade", proxy.upgrade);`)).toEqual(["request listener", "upgrade listener", "upgrade listener"]);
    expect(rules(`${HOLD}server.on("request", holdRequests(handler, log));\nserver.on("upgrade", holdUpgrades(handler, log));`)).toEqual([]);
    const client = `${HOLD}import { holdUpgradeAnswer } from "../shared/request-listener.mjs";\nimport { request as httpRequest } from "node:http";\nconst upstream = httpRequest(target);\n`;
    expect(rules(`${client}upstream.once("upgrade", holdUpgradeAnswer(socket, onAnswer, log));`)).toEqual([]);
    expect(rules(`${client}upstream.once("upgrade", onAnswer);`)).toEqual(["upgrade listener"]);
    expect(rules(`${client}server.once("upgrade", holdUpgradeAnswer(socket, onAnswer, log));`)).toEqual(["upgrade listener"]);
  });

  it("fails every other event a client can cause, however it is named", () => {
    const http = `${HTTP}const server = createServer();\n`;
    for (const [text, rule] of [
      ['server["on"]("request", handler);', "request listener"],
      ['const EVENT = "request"; server.on(EVENT, handler);', "request listener"],
      ['server.addListener("checkContinue", handler);', "checkContinue listener"],
      ['server.on("checkExpectation", handler);', "checkExpectation listener"],
      ['server.on("connect", handler);', "connect listener"],
      ['server.on("connection", handler);', "connection listener"],
      ['server.on("secureConnection", handler);', "secureConnection listener"],
    ]) expect(rules(http + text), text).toEqual([rule]);
    expect(rules('import http2 from "node:http2";\nhttp2.createServer().on("stream", handler);')).toEqual(["stream listener"]);
    expect(rules('import { createSocket } from "node:dgram";\nsocket.on("message", (packet) => read(packet));')).toEqual(["message listener"]);
    expect(rules('import { WebSocketServer } from "ws";\nsocket.on("message", (data) => read(data));')).toEqual(["message listener"]);
    // Names other emitters use too.
    expect(rules(`${HTTP}const socket = connect(port);\nsocket.on("connect", ready);\nworker.on("message", read);\nchild.stdout.on("stream", read);`)).toEqual([]);
  });
});

describe("request targets", () => {
  it("fails one parsed by hand", () => {
    for (const text of [
      'new URL(req.url ?? "/", "http://localhost");',
      "new URL(request.url!, base);",
      "new URL(`${incoming.url}`, base);",
      'const raw = req.url ?? "/"; new URL(raw, base);',
      "URL.parse(req.url, base);",
      "function read(req) { const { url } = req; return new URL(url, base); }",
      "const { url } = req; new URL(`http://localhost${url}`);",
      "const { url: target } = req; new URL('http://localhost' + target);",
      "let raw; raw = req.url; new URL(raw);",
      "new URL('http://localhost' + req.url.slice(1));",
      "new globalThis.URL(req.url, base);",
      "new URL('http://x' + req['url']);",
      "const raw = request['url']; new URL(raw);",
      "const Address = URL; new Address(req.url, base);",
      'import { URL as Address } from "node:url";\nnew Address(req.url, base);',
      'import url from "node:url";\nurl.parse(req.url);',
      `import type { IncomingMessage } from "node:http";\nnew URL(whatever, base);`,
    ]) expect(rules(text), text).toEqual(["target parse"]);
  });

  // companion/src/viewer-relay.ts as it was at 7263cd17, lines 214 to 220 and
  // 226 to 229: the parse any device on the network could reach unpaired. The
  // variable is called neither `req` nor `url`.
  it("fails the original viewer relay", () => {
    const original = `import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
class CompanionViewerRelay {
  #target(rawUrl: string | undefined, device: ViewerDevice | null): { session: ViewerSession; target: URL } | null {
    const incoming = new URL(rawUrl ?? "/", "http://companion.invalid");
    const suffix = match[2] || "/";
    const target = new URL(\`\${suffix}\${incoming.search}\`, session.origin);
    return { session, target };
  }

  isViewerPath(rawUrl: string | undefined): boolean {
    const pathname = new URL(rawUrl ?? "/", "http://companion.invalid").pathname;
    return pathname.startsWith("/vps-viewer/");
  }
}`;
    expect(findListeners("companion/src/viewer-relay.ts", original).map((hit) => `${hit.line} ${hit.rule}`)).toEqual(["4 target parse", "6 target parse", "11 target parse"]);
  });

  it("leaves other addresses alone, and code in comments and strings", () => {
    expect(rules('new URL(config.url); new URL(response.url); new URL("./x.ts", import.meta.url);\n// new URL(req.url)\nconst text = "new URL(req.url)";')).toEqual([]);
  });
});

// The code this check exists for, as it was: 7263cd17, and b5ca9663 for mDNS.
describe("the original listeners", () => {
  const found = (file, text) => findListeners(file, text).map((hit) => `${hit.line} ${hit.rule}`);

  it("fails each of them", () => {
    expect(found("companion/src/index.ts", `import { createServer } from "node:http";
const companion = createServer(proxy);
companion.on("upgrade", proxy.upgrade);
const managedOrigin = PRIVATE_ORIGIN ? createServer(proxy) : null;
managedOrigin?.on("upgrade", proxy.upgrade);`)).toEqual(["2 server handler", "3 upgrade listener", "4 server handler", "5 upgrade listener"]);
    expect(found("companion/src/control.ts", `import { createServer, type Server, type ServerResponse } from "node:http";
export function createControlServer(options: ControlOptions): Server {
  return createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  });
}`)).toEqual(["3 server handler", "4 target parse"]);
    expect(found("companion/src/mdns.ts", `import { createSocket } from "node:dgram";
    socket.on("message", (buf, remote) => this.handle(buf, remote.address, remote.port));`)).toEqual(["2 message listener"]);
    expect(found("server/webhook-ingress.ts", `import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
    const url = new URL(req.url ?? "/", "http://localhost");
  const server = createServer(createWebhookIngressHandler(manager, options.claimRequest));`)).toEqual(["3 server handler", "2 target parse"]);
    expect(found("server/fleet-agent.ts", `import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
    const url = new URL(req.url ?? "/", "http://fleet");
  const server = createServer((req, res) => {
    void handle(req, res);
  });`)).toEqual(["3 server handler", "2 target parse"]);
    expect(found("server/runtime.ts", `import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
const server = createServer(handleRequest);`)).toEqual(["2 server handler"]);
    expect(found("server/mcp-oauth.ts", `import { createServer, type Server } from "node:http";
      server.on("request", (request, response) => void this.callback(flow, request, response));`)).toEqual(["2 request listener"]);
    expect(found("server/drivers/claude.ts", `import { createServer as createNetServer } from "node:net";
  const connectionHandler = (conn: import("node:net").Socket) => {};
    const attempt = createNetServer(connectionHandler);`)).toEqual(["3 server handler"]);
  });
});

describe("the tree", () => {
  function fixture(files) {
    const dir = mkdtempSync(join(tmpdir(), "request-listeners-"));
    fixtures.push(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  }
  const bad = `${HTTP}createServer(handler);\n`;

  it("reads every shipped folder, and names the file and line", () => {
    const dir = fixture({ "server/a.ts": bad, "companion/src/b.ts": bad, "electron/c.mjs": bad, "enterprise/server/d.ts": bad, "shared/e.mjs": bad,
      "server/a.test.ts": bad, "server/testing/fake.ts": bad, "companion/test/fixtures/f.ts": bad });
    const result = checkRequestListeners({ root: dir, exceptions: [] });
    expect(result.violations.map((hit) => `${hit.file}:${hit.line}`)).toEqual(["server/a.ts:2", "companion/src/b.ts:2", "electron/c.mjs:2", "enterprise/server/d.ts:2", "shared/e.mjs:2"]);
  });

  it("lets a listed line through, with a reason, and no other", () => {
    const dir = fixture({ "server/a.ts": bad });
    const entry = { file: "server/a.ts", rule: "server handler", line: "createServer(handler);", why: "a reason" };
    expect(checkRequestListeners({ root: dir, exceptions: [entry] }).ok).toBe(true);
    // Another one in the same file, or the same one twice, is not let through in its place.
    expect(checkRequestListeners({ root: dir, exceptions: [{ ...entry, line: "createServer(other);" }] })).toMatchObject({ ok: false, violations: [{ text: "createServer(handler);" }] });
    expect(checkRequestListeners({ root: fixture({ "server/a.ts": `${bad}createServer(handler);\n` }), exceptions: [entry] }).violations).toHaveLength(1);
    expect(checkRequestListeners({ root: dir, exceptions: [{ ...entry, why: " " }] }).messages.join()).toContain("needs a reason");
    expect(checkRequestListeners({ root: fixture({}), exceptions: [entry] }).messages.join()).toContain("no longer found");
  });

  it("runs as a command and exits 0 on today's tree", () => {
    const run = spawnSync(process.execPath, [join(root, "scripts/check-request-listeners.mjs")], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Not checked: callbacks that run after a handler returned");
  });
});
