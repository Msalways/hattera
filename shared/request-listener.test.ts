import { createServer as createHttpServer, request, type Server } from "node:http";
import { connect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { callHandler, sendTarget } from "../server/testing/raw-target.ts";
import { holdAnswer, holdConnections, holdRequests, holdUpgrades, joinSockets } from "./request-listener.mjs";

const servers: (Server | NetServer)[] = [];
const sockets: Duplex[] = [];
const logged: string[] = [];
const log = (error: unknown) => { logged.push(String(error)); };

afterEach(async () => {
  logged.length = 0;
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close(() => resolve());
  })));
});

async function listen(server: Server | NetServer): Promise<{ host: string; port: number }> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { host: "127.0.0.1", port: (server.address() as { port: number }).port };
}
const closed = (socket: Duplex) => new Promise<void>((resolve) => { if (socket.destroyed) resolve(); else socket.once("close", () => resolve()); });

describe("holdRequests", () => {
  const refused = { status: 500, body: '{"error":"internal error"}' };

  it("answers a throw and a rejection with 500 without detail, and logs the error", async () => {
    expect(await callHandler(holdRequests(() => { throw new Error("thrown-detail"); }, log), "/")).toEqual(refused);
    expect(await callHandler(holdRequests(async () => { throw new Error("rejected-detail"); }, log), "/")).toEqual(refused);
    expect(logged).toEqual(["Error: thrown-detail", "Error: rejected-detail"]);
  });

  it("drops a response that has begun, leaves one that is complete, and keeps serving", async () => {
    const at = await listen(createHttpServer(holdRequests((req, res) => {
      if (req.url === "/ok") return res.end("ok");
      if (req.url === "/begun") res.write("half");
      else res.end("whole");
      throw new Error(req.url);
    }, log)));
    await expect(sendTarget(at, "/begun")).rejects.toThrow();
    expect(await sendTarget(at, "/complete")).toEqual({ status: 200, body: "whole" });
    expect(await sendTarget(at, "/ok")).toEqual({ status: 200, body: "ok" });
    expect(logged).toEqual(["Error: /begun", "Error: /complete"]);
  });
});

it("holdAnswer ends the waiting response when another server's answer cannot be used", async () => {
  const upstream = await listen(createHttpServer((_req, res) => res.end("answer")));
  const at = await listen(createHttpServer(holdRequests((_req, res) => {
    request(upstream, holdAnswer(res, () => { throw new Error("late"); }, log)).end();
  }, log)));
  expect(await sendTarget(at, "/")).toEqual({ status: 500, body: '{"error":"internal error"}' });
  expect(logged).toEqual(["Error: late"]);
});

describe("holdUpgrades", () => {
  const headers = { connection: "Upgrade", upgrade: "websocket" };

  it("ends only the connection whose upgrade fails", async () => {
    const server = createHttpServer((_req, res) => res.end("ok"));
    server.on("upgrade", holdUpgrades(async () => { throw new Error("upgrade-detail"); }, log));
    const at = await listen(server);
    await expect(sendTarget({ ...at, headers }, "/")).rejects.toThrow("socket hang up");
    expect((await sendTarget(at, "/")).status).toBe(200);
    expect(logged).toEqual(["Error: upgrade-detail"]);
  });

  it("outlives a client that resets the connection it upgraded", async () => {
    const server = createHttpServer((_req, res) => res.end("ok"));
    const taken = new Promise<Duplex>((resolve) => server.on("upgrade", holdUpgrades((_req, socket) => resolve(socket), log)));
    const at = await listen(server);
    const client = connect(at, () => client.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
    client.on("error", () => {});
    const socket = await taken;
    // Without a listener of its own this event would be an uncaught exception.
    expect(socket.listenerCount("error")).toBeGreaterThan(0);
    client.resetAndDestroy();
    await closed(socket);
    expect((await sendTarget(at, "/")).status).toBe(200);
  });
});

it("joinSockets ends both sides when either fails", async () => {
  for (const failing of [0, 1] as const) {
    const accepted: Socket[] = [];
    const at = await listen(createNetServer((socket) => { socket.on("error", () => {}); accepted.push(socket); }));
    const pair = [connect(at), connect(at)] as const;
    sockets.push(...pair);
    joinSockets(pair[0], pair[1]);
    await expect.poll(() => accepted.length).toBe(2);
    pair[failing].destroy(new Error("reset"));
    await Promise.all(pair.map(closed));
  }
});

it("holdConnections ends only the connection whose data cannot be handled", async () => {
  const read: string[] = [];
  const at = await listen(createNetServer(holdConnections((connection) => {
    connection.setEncoding("utf8");
    return (chunk) => {
      if (chunk === "bad") throw new Error("data-detail");
      read.push(chunk);
    };
  }, log)));
  const bad = connect(at, () => bad.write("bad"));
  sockets.push(bad);
  await closed(bad.resume());
  const good = connect(at, () => good.write("good"));
  sockets.push(good);
  await expect.poll(() => read).toEqual(["good"]);
  expect(logged).toEqual(["Error: data-detail"]);
});
