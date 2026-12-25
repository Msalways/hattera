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

  it("lets a listed site through, with a reason and the right count only", () => {
    const dir = fixture({ "server/a.ts": bad });
    const entry = { file: "server/a.ts", rule: "server handler", count: 1, why: "a reason" };
    expect(checkRequestListeners({ root: dir, exceptions: [entry] }).ok).toBe(true);
    expect(checkRequestListeners({ root: dir, exceptions: [{ ...entry, count: 2 }] }).messages.join()).toContain("2 listed, 1 found");
    expect(checkRequestListeners({ root: dir, exceptions: [{ ...entry, why: " " }] }).messages.join()).toContain("needs a reason");
    expect(checkRequestListeners({ root: fixture({}), exceptions: [entry] }).messages.join()).toContain("1 listed, 0 found");
  });

  it("runs as a command and exits 0 on today's tree", () => {
    const run = spawnSync(process.execPath, [join(root, "scripts/check-request-listeners.mjs")], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
