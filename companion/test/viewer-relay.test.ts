import { createServer, type Server } from "node:http";
import { createConnection, createServer as createNetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProxyHandler, createProxyServer } from "../src/proxy.ts";
import { CompanionViewerRelay } from "../src/viewer-relay.ts";
import { callHandler, sendTarget, UNPARSABLE_TARGETS } from "../../server/testing/raw-target.ts";

const servers: Server[] = [];
const sockets: Duplex[] = [];

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  })));
});

describe("VPS companion viewer relay", () => {
  it("rewrites only a generated loopback noVNC URL and keeps its password in the fragment", () => {
    const relay = new CompanionViewerRelay();
    const rewritten = relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join",
      { joinUrl: "http://127.0.0.1:45678/vnc.html#autoconnect=true&password=viewer-secret" },
      "device-1",
    ) as { joinUrl: string };
    expect(rewritten.joinUrl).toMatch(/^\/vps-viewer\/[A-Za-z0-9_-]{32}\/vnc\.html#/);
    expect(rewritten.joinUrl).toContain("password=viewer-secret");
    expect(rewritten.joinUrl).toContain("path=vps-viewer%2F");
    expect(rewritten.joinUrl).not.toContain("127.0.0.1");

    expect(relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join",
      { joinUrl: "http://203.0.113.8:6901/vnc.html#password=stolen" },
      "device-1",
    )).toEqual({ joinUrl: "http://203.0.113.8:6901/vnc.html#password=stolen" });

    expect(relay.rewriteJoinResponse(
      "/api/bots/bot-1/local-computer/run",
      { joinUrl: "http://127.0.0.1:45679/vnc.html#password=vm-secret" },
      "device-1",
    )).toEqual({ joinUrl: "http://127.0.0.1:45679/vnc.html#password=vm-secret" });
  });

  it("binds a Local VM viewer to its control lease and closes it once that lease lets go", async () => {
    const vmJoin = { joinUrl: "http://127.0.0.1:45679/vnc.html#password=vm-secret" };
    // No lease, or nothing to check it with: never handed out.
    expect(() => new CompanionViewerRelay().rewriteJoinResponse(
      "/api/bots/bot-1/local-computer/join", vmJoin, "device-1", "phone-lease-0123456789",
    )).toThrow(/control lease/);
    let owned = true;
    const asked: string[] = [];
    const relay = new CompanionViewerRelay({
      checkIntervalMs: 10,
      checkControl: async (deviceId, botId, lease) => {
        asked.push(`${deviceId}/${botId}/${lease}`);
        return owned;
      },
    });
    expect(() => relay.rewriteJoinResponse("/api/bots/bot-1/local-computer/join", vmJoin, "device-1", null)).toThrow();
    expect(() => relay.rewriteJoinResponse("/api/bots/bot-1/local-computer/join", vmJoin, "device-1", "short")).toThrow();

    const vm = relay.rewriteJoinResponse(
      "/api/bots/bot-1/local-computer/join", vmJoin, "device-1", "phone-lease-0123456789",
    ) as { joinUrl: string };
    expect(vm.joinUrl).toMatch(/^\/vps-viewer\/[A-Za-z0-9_-]{32}\/vnc\.html#/);
    expect(vm.joinUrl).not.toContain("127.0.0.1");
    const viewerPath = vm.joinUrl.split("#")[0];
    const device = { id: "device-1", cloudDesktopAccess: true };
    const status = (path: string) => new Promise<number>((resolve) => {
      const res = {
        writeHead: (code: number) => { resolve(code); return res; },
        end: () => undefined,
        once: () => res,
        destroy: () => undefined,
        headersSent: false,
      };
      relay.handleHttp({ url: path, method: "POST", headers: {} } as never, res as never, device);
    });
    // POST is refused by method, but only after the session is found (404 otherwise).
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(asked[0]).toBe("device-1/bot-1/phone-lease-0123456789");
    expect(relay.isViewerPath(viewerPath)).toBe(true);

    owned = false;
    await new Promise((resolve) => setTimeout(resolve, 40));
    // The session is gone: even a well-formed request for it is not found.
    expect(await status(viewerPath)).toBe(404);
  });

  it("pins HTTP and WebSocket traffic to the session, device, and loopback viewer", async () => {
    let upgradedPath = "";
    const viewer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`asset:${req.url}`);
    });
    viewer.on("upgrade", (req, socket) => {
      sockets.push(socket);
      upgradedPath = req.url ?? "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n"
          + "Upgrade: websocket\r\n"
          + "Connection: Upgrade\r\n"
          + "Sec-WebSocket-Accept: test\r\n\r\n"
          + "viewer-ready",
      );
    });
    servers.push(viewer);
    const viewerPort = await listen(viewer);

    const relay = new CompanionViewerRelay();
    const rewritten = relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join",
      { joinUrl: `http://127.0.0.1:${viewerPort}/vnc.html#password=viewer-secret` },
      "device-1",
    ) as { joinUrl: string };
    const sessionPath = rewritten.joinUrl.split("#")[0];
    const sessionId = sessionPath.split("/")[2];
    const device = { id: "device-1", cloudDesktopAccess: true };

    const sidecar = createServer((req, res) => relay.handleHttp(req, res, device));
    sidecar.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head, device));
    servers.push(sidecar);
    const sidecarPort = await listen(sidecar);

    const asset = await fetch(`http://127.0.0.1:${sidecarPort}${sessionPath}`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("asset:/vnc.html");

    const wrongDevice = createServer((req, res) =>
      relay.handleHttp(req, res, { id: "device-2", cloudDesktopAccess: true }));
    servers.push(wrongDevice);
    const wrongPort = await listen(wrongDevice);
    expect((await fetch(`http://127.0.0.1:${wrongPort}${sessionPath}`)).status).toBe(404);

    let clientSocket: Socket | null = null;
    const received = await new Promise<string>((resolve, reject) => {
      clientSocket = createConnection({ host: "127.0.0.1", port: sidecarPort });
      sockets.push(clientSocket);
      let text = "";
      clientSocket.setEncoding("utf8");
      clientSocket.once("connect", () => clientSocket?.write(
        `GET /vps-viewer/${sessionId}/websockify HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${sidecarPort}\r\n`
          + "Connection: Upgrade\r\n"
          + "Upgrade: websocket\r\n"
          + "Sec-WebSocket-Key: dGVzdA==\r\n"
          + "Sec-WebSocket-Version: 13\r\n\r\n",
      ));
      clientSocket.on("data", (chunk) => {
        text += chunk;
        if (text.includes("viewer-ready")) resolve(text);
      });
      clientSocket.once("error", reject);
      clientSocket.setTimeout(2_000, () => reject(new Error("viewer WebSocket timed out")));
    });
    expect(received).toContain("101 Switching Protocols");
    expect(received).toContain("viewer-ready");
    expect(upgradedPath).toBe("/websockify");

    const closed = new Promise<void>((resolve) => clientSocket?.once("close", () => resolve()));
    relay.closeDevice("device-1");
    await expect(Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("viewer WebSocket stayed open")), 2_000)),
    ])).resolves.toBeUndefined();
  });

  it("closes a viewer removed while its upstream WebSocket handshake is pending", async () => {
    let handshakeStarted: (() => void) | undefined;
    const handshake = new Promise<void>((resolve) => {
      handshakeStarted = resolve;
    });
    const viewer = createServer();
    viewer.on("upgrade", (_req, socket) => {
      sockets.push(socket);
      handshakeStarted?.();
      // Deliberately leave the handshake unanswered until the device is
      // removed. A late 101 must never resurrect this session.
    });
    servers.push(viewer);
    const viewerPort = await listen(viewer);

    const relay = new CompanionViewerRelay();
    const rewritten = relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join",
      { joinUrl: `http://127.0.0.1:${viewerPort}/vnc.html` },
      "device-1",
    ) as { joinUrl: string };
    const sessionId = rewritten.joinUrl.split("/")[2];
    const sidecar = createServer();
    sidecar.on("upgrade", (req, socket, head) => relay.handleUpgrade(
      req,
      socket,
      head,
      { id: "device-1", cloudDesktopAccess: true },
    ));
    servers.push(sidecar);
    const sidecarPort = await listen(sidecar);

    const client = createConnection({ host: "127.0.0.1", port: sidecarPort });
    sockets.push(client);
    let response = "";
    client.setEncoding("utf8");
    client.on("data", (chunk) => {
      response += chunk;
    });
    client.once("connect", () => client.write(
      `GET /vps-viewer/${sessionId}/websockify HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${sidecarPort}\r\n`
        + "Connection: Upgrade\r\n"
        + "Upgrade: websocket\r\n"
        + "Sec-WebSocket-Key: dGVzdA==\r\n"
        + "Sec-WebSocket-Version: 13\r\n\r\n",
    ));
    await handshake;
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    relay.closeDevice("device-1");
    await expect(Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("pending viewer stayed open")), 2_000)),
    ])).resolves.toBeUndefined();
    expect(response).not.toContain("101 Switching Protocols");
  });
});

describe("no terminal through the companion (UI-08)", () => {
  it("answers a WebSocket upgrade to the terminal with a refusal, never a shell", () => {
    const relay = new CompanionViewerRelay();
    for (const device of [null, { id: "device-1", cloudDesktopAccess: false }, { id: "device-1", cloudDesktopAccess: true }]) {
      let written = "";
      const socket = { destroyed: false, end: (data: string) => { written = data; } } as unknown as Duplex;
      const req = { method: "GET", url: "/api/terminal/socket?ticket=abc", headers: { upgrade: "websocket", connection: "Upgrade" } };
      relay.handleUpgrade(req as never, socket, Buffer.alloc(0), device);
      // every device, even one trusted with a cloud desktop, is refused
      expect(written).toMatch(/^HTTP\/1\.1 (401|403|404) /);
      expect(written).not.toContain("101");
    }
  });
});

describe("a target that does not parse, on the device port", () => {
  const refused = { status: 400, body: '{"error":"invalid request URL"}' };
  const phone = { id: "device-1", cloudDesktopAccess: true, browserControlAccess: false };
  const upgradeHeaders = { connection: "Upgrade", upgrade: "websocket" };

  it("gets one plain 400 with or without a paired device, and the port keeps serving", async () => {
    const proxy = createProxyHandler({
      harnessPort: 1, // never dialled: every request here is answered by the sidecar
      authenticate: (token) => (token === "paired" ? phone : null),
      redeem: () => ({ error: "not in this test" }),
      serverName: () => "Fixture",
    });
    const sidecar = createProxyServer(proxy);
    servers.push(sidecar);
    const to = { host: "127.0.0.1", port: await listen(sidecar) };
    for (const target of UNPARSABLE_TARGETS) {
      for (const headers of [{}, { authorization: "Bearer paired" }] as Array<Record<string, string>>) {
        expect(await callHandler(proxy, target, headers), target).toEqual(refused);
        expect(await sendTarget({ ...to, headers }, target), target).toEqual(refused);
        expect(await sendTarget({ ...to, headers: { ...headers, ...upgradeHeaders } }, target), target).toEqual(refused);
      }
    }
    expect((await sendTarget({ ...to, headers: { authorization: "Bearer paired" } }, "/api/companion/endpoints")).status).toBe(200);
  });

  it("reaches the viewer with a path that would not parse, or would name a host, on its own", async () => {
    const asked: Array<string | undefined> = [];
    const viewer = createServer((req, res) => { asked.push(req.url); res.end("viewer"); });
    servers.push(viewer);
    const relay = new CompanionViewerRelay();
    const { joinUrl } = relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join", { joinUrl: `http://127.0.0.1:${await listen(viewer)}/vnc.html#password=x` }, "device-1",
    ) as { joinUrl: string };
    const sidecar = createServer((req, res) => relay.handleHttp(req, res, phone));
    servers.push(sidecar);
    const to = { host: "127.0.0.1", port: await listen(sidecar) };
    for (const suffix of ["//[", "//host.test/x?y=1"]) {
      expect(await sendTarget(to, `${joinUrl.split("/vnc.html")[0]}${suffix}`)).toEqual({ status: 200, body: "viewer" });
    }
    expect(asked).toEqual(["//[", "//host.test/x?y=1"]);
  });
});

describe("a failure inside one device request", () => {
  const upgradeHeaders = { connection: "Upgrade", upgrade: "websocket" };

  it("ends that request or upgrade only, says nothing to the device, and is logged", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const proxy = createProxyHandler({
      harnessPort: 1,
      authenticate: (token) => { if (token === "breaks") throw new Error("registry-detail"); return null; },
      redeem: () => { throw new Error("redeem-detail"); },
      serverName: () => "Fixture",
    });
    const sidecar = createProxyServer(proxy);
    servers.push(sidecar);
    const to = { host: "127.0.0.1", port: await listen(sidecar) };
    const authorization = "Bearer breaks";
    const failed = { status: 500, body: '{"error":"internal error"}' };
    try {
      expect(await sendTarget({ ...to, headers: { authorization } }, "/api/bots")).toEqual(failed);
      expect(await sendTarget({ ...to, method: "POST" }, "/api/pair")).toEqual(failed);
      await expect(sendTarget({ ...to, headers: { authorization, ...upgradeHeaders } }, "/vps-viewer/x")).rejects.toThrow("socket hang up");
      expect((await sendTarget(to, "/api/bots")).status).toBe(401);
      const lines = logged.mock.calls.flat().join();
      expect(lines).toContain("registry-detail");
      expect(lines).toContain("redeem-detail");
    } finally {
      logged.mockRestore();
    }
  });

  it("outlives a viewer that answers with a status Node cannot send on", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const viewer = createNetServer((socket) => {
      sockets.push(socket);
      socket.once("data", () => socket.end("HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n"));
    });
    const viewerPort = await new Promise<number>((resolve) => viewer.listen(0, "127.0.0.1", () => resolve((viewer.address() as { port: number }).port)));
    const relay = new CompanionViewerRelay();
    const { joinUrl } = relay.rewriteJoinResponse(
      "/api/bots/bot-1/computer/join", { joinUrl: `http://127.0.0.1:${viewerPort}/vnc.html#password=x` }, "device-1",
    ) as { joinUrl: string };
    const sidecar = createServer((req, res) => relay.handleHttp(req, res, { id: "device-1", cloudDesktopAccess: true }));
    servers.push(sidecar);
    try {
      const answer = await sendTarget({ host: "127.0.0.1", port: await listen(sidecar) }, joinUrl.split("#")[0]);
      expect(answer).toEqual({ status: 500, body: '{"error":"internal error"}' });
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
      await new Promise<void>((resolve) => viewer.close(() => resolve()));
    }
  });
});
