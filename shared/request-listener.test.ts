import { createServer as createHttpServer, request, type Server } from "node:http";
import { connect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callHandler, sendTarget } from "../server/testing/raw-target.ts";
import { describeFailure, failureMessage, failureStatus, holdAnswer, holdCallback, holdConnections, holdDatagrams, holdRequests, holdUpgradeAnswer, holdUpgrades, joinSockets } from "./request-listener.mjs";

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

  it("answers first, and loses neither the answer nor the error to a log that throws", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await callHandler(holdRequests(() => { throw new Error("original"); }, () => { throw new Error("log is full"); }), "/")).toEqual(refused);
      const line = stderr.mock.calls.flat().join();
      expect(line).toContain("original");
      expect(line).toContain("log is full");
    } finally {
      stderr.mockRestore();
    }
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

it("holdDatagrams drops the packet it cannot handle and no other", () => {
  const read: string[] = [];
  const onPacket = holdDatagrams((packet: Buffer, remote: { port: number }) => {
    if (packet.length === 0) throw new Error("packet-detail");
    read.push(`${packet} from ${remote.port}`);
  }, log);
  onPacket(Buffer.alloc(0), { port: 1 });
  onPacket(Buffer.from("next"), { port: 2 });
  expect(read).toEqual(["next from 2"]);
  expect(logged).toEqual(["Error: packet-detail"]);
});

it("holdCallback passes a result on, and hands over a throw, a rejection and a failure of its own handler", async () => {
  const failed: string[] = [];
  const onFailure = (error: unknown) => { failed.push(String(error)); };
  expect(holdCallback((a: number, b: number) => a + b, onFailure)(1, 2)).toBe(3);
  expect(holdCallback(() => { throw new Error("thrown"); }, onFailure)()).toBeUndefined();
  await holdCallback(async () => { throw new Error("rejected"); }, onFailure)();
  expect(failed).toEqual(["Error: thrown", "Error: rejected"]);
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => holdCallback(() => { throw new Error("first"); }, () => { throw new Error("second"); })()).not.toThrow();
    expect(stderr.mock.calls.flat().join()).toMatch(/first[\s\S]*second/);
  } finally {
    stderr.mockRestore();
  }
});

it("holdUpgradeAnswer ends both sides when the answer to an upgrade cannot be used", () => {
  const ended: string[] = [];
  const side = (name: string) => ({ destroy: () => { ended.push(name); } }) as never;
  holdUpgradeAnswer(side("client"), () => { throw new Error("answer-detail"); }, log)({} as never, side("upstream"), Buffer.alloc(0));
  expect(ended).toEqual(["upstream", "client"]);
  expect(logged).toEqual(["Error: answer-detail"]);
});

describe("what a log is told", () => {
  it("names the request by method and path, with the stack, and never what opens it", () => {
    const secret = "aB3dE6gH9kaB3dE6gH9kaB3dE6gH9k";
    const line = describeFailure(new Error("broke"), { method: "POST", url: `/hooks/wh_1/${secret}?ticket=${secret}` });
    expect(line).toMatch(/^POST \/hooks\/wh_1\/\[hidden\]: Error: broke\n\s+at /);
    expect(line).not.toContain(secret);
    expect(describeFailure("text")).toBe("text");
  });

  it("never throws, whatever was thrown", async () => {
    const throwing = (key: string) => Object.defineProperty(new Error("hidden"), key, { get() { throw new Error("getter"); } });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const values: unknown[] = [Object.create(null), throwing("stack"), throwing("message"), throwing("status"), Symbol("sign"), undefined, null, 10n, revoked.proxy,
      { toString() { throw new Error("toString"); } }, Object.assign(new Error("odd"), { stack: Object.create(null) })];
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const value of values) {
        expect(typeof describeFailure(value, { method: "GET", url: "/x" })).toBe("string");
        expect(typeof failureMessage(value)).toBe("string");
        expect(failureStatus(value)).toBe(500);
        // Through the holder too, with a log that fails on it.
        const answer = await callHandler(holdRequests(() => { throw value; }, () => { throw value; }), "/");
        expect(answer).toEqual({ status: 500, body: '{"error":"internal error"}' });
        await holdCallback(async () => { throw value; }, () => { throw value; })();
      }
      expect(describeFailure(Symbol("sign"))).toBe("Symbol(sign)");
      expect(describeFailure(undefined)).toBe("undefined");
      stderr.mockImplementation(() => { throw new Error("stderr is gone"); });
      expect(await callHandler(holdRequests(() => { throw new Error("x"); }, () => { throw new Error("y"); }), "/")).toMatchObject({ status: 500 });
    } finally {
      stderr.mockRestore();
    }
  });

  it("shows the cause, the errors inside and what kind of error it is", () => {
    const cause = Object.assign(new Error("the disk is full"), { code: "ENOSPC", errno: -28, syscall: "write" });
    const wrapped = describeFailure(Object.assign(new Error("could not save", { cause }), { statusCode: 507 }));
    expect(wrapped).toMatch(/^Error: could not save\n\s+at /);
    expect(wrapped).toContain("{ statusCode: 507 }");
    expect(wrapped).toMatch(/\[cause\]: Error: the disk is full\n\s+at /);
    expect(wrapped).toContain("{ code: ENOSPC, errno: -28, syscall: write }");
    const several = describeFailure(new AggregateError([new Error("first of two"), new Error("second of two")], "all failed"));
    for (const said of ["all failed", "first of two", "second of two"]) expect(several).toContain(said);
    const renamed = new Error("before");
    void renamed.stack; // written when it is first read
    renamed.message = "after";
    expect(describeFailure(renamed)).toMatch(/^Error: after\nError: before\n/);
  });

  it("prints no other field of an error, and only the names of an object's", () => {
    const request = { password: "correct!horse9", headers: { cookie: "session=plainwords", "x-token": "tr0ub4dor" }, cookie: "id=plainwords" };
    const failure = Object.assign(new Error("refused", { cause: Object.assign(new Error("inner"), request) }), request, { config: request, code: "EAUTH" });
    for (const said of [describeFailure(failure), describeFailure(request), describeFailure({ error: request, message: "wrapped" }), describeFailure(new AggregateError([failure], "all"))]) {
      for (const secret of ["correct!horse9", "plainwords", "tr0ub4dor"]) expect(said).not.toContain(secret);
    }
    expect(describeFailure(failure)).toContain("{ code: EAUTH }");
    expect(describeFailure(request)).toBe("a thrown object with password, headers, cookie");
  });

  it("is bounded, ends on a loop, and masks a credential a message quotes", () => {
    const secret = `sk-${"aB3dE6gH9k".repeat(4)}`;
    expect(describeFailure(new Error(`refused ${secret} for https://user:${secret}@host.test`))).not.toContain("aB3dE6gH9k");
    // Also where the text is cut: every place the cut can fall in the URL.
    const word = "plainpassword";
    const url = `https://user:${word}@host.test/`;
    for (const [limit, said] of [[4_000, (text: string) => describeFailure(text)], [8_000, (text: string) => describeFailure(new Error(text))], [200, (text: string) => describeFailure({ message: "x", code: text })]] as const) {
      for (let at = limit - url.length - 20; at <= limit; at++) expect(said(`${"x".repeat(at - 1)} ${url}`), `${limit} ${at}`).not.toContain("plain");
    }
    const loop = new Error("loop");
    loop.cause = loop;
    expect(describeFailure(loop)).toContain("[cause]: [seen above]");
    const wide = new AggregateError(Array.from({ length: 500 }, (_, i) => new Error("x".repeat(5_000) + i)), "many");
    expect(describeFailure(wide).length).toBeLessThanOrEqual(12_000);
    let deep = new Error("0");
    for (let i = 1; i < 50; i++) deep = new Error(String(i), { cause: deep });
    expect(describeFailure(deep).match(/\[cause\]/g)).toHaveLength(5);
  });

  it("takes only a failure's own status", () => {
    for (const status of [400, 409, 503, 599]) expect(failureStatus({ status })).toBe(status);
    for (const status of [undefined, null, 0, 42, 200, 302, 600, 1000, 404.5, "404", Number.NaN]) expect(failureStatus({ status }), String(status)).toBe(500);
    for (const error of [undefined, null, "text"]) expect(failureStatus(error)).toBe(500);
  });
});
