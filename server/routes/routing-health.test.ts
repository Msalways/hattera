// GET /api/routing/health (phase 1 follow-up "spine store errors fall back
// quietly"): the owner reads the spine's health through the route table,
// over the real spine with a table of hattera.db hidden to fail its hooks.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import { spineHealth } from "../routing/spine-health.ts";
import { noteRunTokens, startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import type { SpineHealthResponse } from "../../shared/routing.ts";
import { createRoutingHealthRoutes } from "./routing-health.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  stopRoutingSpine();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(spineOn: boolean, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth): Promise<string> {
  const routes = [createRoutingHealthRoutes({
    health: () => (spineOn ? spineHealth() : null),
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const get = async (base: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/api/routing/health`, { headers });
  return { status: res.status, body: await res.json() as SpineHealthResponse & { error?: string } };
};

describe("GET /api/routing/health", () => {
  it("is admin-scoped at the auth gate", () => {
    expect(requiredScope("GET", "/api/routing/health")).toBe("admin");
  });

  it("says ok, then failing with the last failure, then recovered once the operation works again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-health-route-")), appVersion: "9.9.9" });
    const base = await serve(true);
    expect((await get(base)).body).toMatchObject({ status: "ok", failures: 0, lastMessage: null, failingOperations: [] });

    spine.hdb.db.exec("ALTER TABLE runs RENAME TO runs_hidden");
    noteRunTokens("thread-1", "bot-1", 10, 2);
    noteRunTokens("thread-1", "bot-1", 10, 2);
    const failing = (await get(base)).body;
    expect(failing).toMatchObject({ status: "failing", failures: 2, lastOperation: "run-tokens", lastKind: "may", failingOperations: ["run-tokens"], recoveredAt: null });
    expect(failing.lastMessage).toContain("could not count the tokens of thread thread-1");
    expect(failing.lastMessage).toContain("runs");
    expect(failing.firstFailureAt).toBeLessThanOrEqual(failing.lastFailureAt!);

    spine.hdb.db.exec("ALTER TABLE runs_hidden RENAME TO runs");
    noteRunTokens("thread-1", "bot-1", 10, 2);
    const recovered = (await get(base)).body;
    expect(recovered).toMatchObject({ status: "recovered", failures: 2, failingOperations: [], lastOperation: "run-tokens" });
    expect(recovered.recoveredAt).toBeGreaterThanOrEqual(recovered.lastFailureAt!);
  });

  it("is the owner's: a bot's turn capability and a session without the admin scope are refused with 403", async () => {
    startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-health-route-")), appVersion: "9.9.9" });
    const owner = await serve(true);
    expect((await get(owner, { authorization: "Bearer bot-capability" })).status).toBe(403);
    const client = await serve(true, { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await get(client)).status).toBe(403);
  });

  it("answers 409 while the spine is off, and passes other paths and methods on", async () => {
    const base = await serve(false);
    expect((await get(base)).status).toBe(409);
    expect((await fetch(`${base}/api/routing/health`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/routing/health/extra`)).status).toBe(404);
  });
});
