// The main server's listeners (runtime.ts makes both with createMainListener):
// the loopback one, and the tunnel's on a socket path.
import { mkdtempSync } from "node:fs";
import type { RequestOptions, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INVALID_REQUEST_TARGET, readRequestTarget } from "../shared/request-target.mjs";
import { json } from "./harness/http.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { callHandler, sendTarget, UNPARSABLE_TARGETS } from "./testing/raw-target.ts";
import { createMainListener, holdUpgradeRequest } from "./upgrade-routes.ts";

const upgrade = { connection: "Upgrade", upgrade: "websocket" };
let server: Server | null = null;
let dir: string | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
  if (dir) await removeTempDir(dir);
  server = dir = null;
});

async function boot(kind: string): Promise<RequestOptions> {
  const listener = createMainListener(async (req, res) => {
    const url = readRequestTarget(req.url);
    if (!url) return json(res, 400, INVALID_REQUEST_TARGET);
    if (url.pathname === "/fails") throw new Error("handler-detail");
    return json(res, 200, { path: url.pathname });
  }, [{
    claims: (path) => { if (path === "/claims-fails") throw new Error("claims-detail"); return path === "/accept-fails"; },
    accept: () => { throw new Error("accept-detail"); },
  }]);
  server = listener;
  if (kind === "tunnel") {
    dir = mkdtempSync(join(tmpdir(), "omb-tunnel-"));
    const socketPath = join(dir, "t.sock");
    await new Promise<void>((resolve) => listener.listen(socketPath, () => resolve()));
    return { socketPath };
  }
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", () => resolve()));
  return { host: "127.0.0.1", port: (listener.address() as { port: number }).port };
}

// A socket path in a temp folder is not something Windows can listen on.
describe.each(process.platform === "win32" ? ["loopback"] : ["loopback", "tunnel"])("the %s listener", (kind) => {
  it("refuses a target that does not parse, as a request and as an upgrade, and keeps serving", async () => {
    const to = await boot(kind);
    for (const target of UNPARSABLE_TARGETS) {
      expect(await sendTarget(to, target), target).toEqual({ status: 400, body: '{"error":"invalid request URL"}' });
      expect(await sendTarget({ ...to, headers: upgrade }, target), target).toEqual({ status: 400, body: "" });
    }
    expect((await sendTarget({ ...to, headers: upgrade }, "/unclaimed")).status).toBe(404);
    expect((await sendTarget(to, "/ok")).status).toBe(200);
  });

  it("ends one request or upgrade that fails, logs why, and keeps serving", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const to = await boot(kind);
    expect(await sendTarget(to, "/fails")).toEqual({ status: 500, body: '{"error":"internal error"}' });
    for (const target of ["/claims-fails", "/accept-fails"]) {
      await expect(sendTarget({ ...to, headers: upgrade }, target), target).rejects.toThrow("socket hang up");
    }
    expect((await sendTarget(to, "/ok")).status).toBe(200);
    expect(logged.mock.calls.flat().map((line) => String(line).split("\n")[0])).toEqual([
      "[http] a request failed: GET /fails: Error: handler-detail",
      "[http] an upgrade failed: GET /claims-fails: Error: claims-detail",
      "[http] an upgrade failed: GET /accept-fails: Error: accept-detail",
    ]);
  });
});

it("logs an upgrade whose route handler fails instead of dropping the reason", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await callHandler(holdUpgradeRequest(async () => { throw new Error("route-detail"); }), "/")).status).toBe(500);
  expect(logged.mock.calls.flat().join()).toContain("[http] an upgrade failed: GET /: Error: route-detail");
});
