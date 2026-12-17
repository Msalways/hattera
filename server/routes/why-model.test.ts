// "Why this model" through the route table, on a real HTTP server; the
// stores are stand-ins (server/why-model.test.ts covers the view).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { WhyModelInput } from "../why-model.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhyModelRoutes, type WhyModelRouteDeps } from "./why-model.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const MEMBER = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

const found: WhyModelInput = {
  threadId: "t1", botId: "pepper", botModel: { instanceId: "engine-a", model: "model-a" }, run: null, thread: null,
  decision: () => null, sessionModel: "model-a", usage: undefined, cost: () => null,
};

function deps(overrides: Partial<WhyModelRouteDeps> = {}): WhyModelRouteDeps {
  return { input: vi.fn((threadId: string) => (threadId === "t1" ? found : null)), fromBot: () => false, cloudRefusal: () => null,
    letRoutingChoose: vi.fn((threadId: string) => (threadId === "t1" ? "released" as const : null)), ...overrides };
}

async function get(routeDeps: WhyModelRouteDeps, path: string, auth: RequestAuth = OWNER, method = "GET") {
  const routes = [createWhyModelRoutes(routeDeps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method });
  return { status: response.status, body: await response.json() as any };
}

describe("GET /api/threads/:threadId/why-model", () => {
  it("is the owner's, like the other routing reads", async () => {
    expect(requiredScope("GET", "/api/threads/t1/why-model")).toBe("admin");
    expect((await get(deps(), "/api/threads/t1/why-model", MEMBER)).status).toBe(403);
    expect((await get(deps({ fromBot: () => true }), "/api/threads/t1/why-model")).status).toBe(403);
    expect((await get(deps({ cloudRefusal: () => "Not yours." }), "/api/threads/t1/why-model")).body).toEqual({ error: "Not yours." });
  });

  it("answers the view for the thread, with the bot the query names", async () => {
    const routeDeps = deps();
    const reply = await get(routeDeps, "/api/threads/t1/why-model?bot=pepper");
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ threadId: "t1", botId: "pepper", source: "bot", requested: { instanceId: "engine-a", model: "model-a" }, actual: "model-a", differs: false, cost: null });
    expect(routeDeps.input).toHaveBeenCalledWith("t1", "pepper");
  });

  it("refuses an unknown conversation, a malformed bot and other methods; passes other paths on", async () => {
    expect((await get(deps(), "/api/threads/nope/why-model")).status).toBe(404);
    expect((await get(deps(), "/api/threads/t1/why-model?bot=..%2Fx")).status).toBe(400);
    expect((await get(deps(), "/api/threads/t1/why-model", OWNER, "POST")).status).toBe(405);
    expect((await get(deps(), "/api/threads/t1/messages")).body).toEqual({ from: "inline routes" });
  });
});

describe("DELETE /api/threads/:threadId/model-pin (UI-17, Let routing choose)", () => {
  it("is the owner's", async () => {
    expect(requiredScope("DELETE", "/api/threads/t1/model-pin")).toBe("admin");
    expect((await get(deps(), "/api/threads/t1/model-pin", MEMBER, "DELETE")).status).toBe(403);
    expect((await get(deps({ fromBot: () => true }), "/api/threads/t1/model-pin", OWNER, "DELETE")).status).toBe(403);
  });

  it("drops the pin, says when there was none, refuses where routing does not choose", async () => {
    const routeDeps = deps();
    expect(await get(routeDeps, "/api/threads/t1/model-pin?bot=pepper", OWNER, "DELETE")).toEqual({ status: 200, body: { released: true } });
    expect(routeDeps.letRoutingChoose).toHaveBeenCalledWith("t1", "pepper");
    expect((await get(deps({ letRoutingChoose: () => "not_pinned" }), "/api/threads/t1/model-pin", OWNER, "DELETE")).body).toEqual({ released: false });
    expect(await get(deps({ letRoutingChoose: () => "not_routed" }), "/api/threads/t1/model-pin", OWNER, "DELETE")).toMatchObject({ status: 409, body: { code: "not_routed" } });
    expect((await get(deps(), "/api/threads/nope/model-pin", OWNER, "DELETE")).status).toBe(404);
    expect((await get(deps(), "/api/threads/t1/model-pin", OWNER, "GET")).status).toBe(405);
  });
});
