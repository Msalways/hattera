// Choosing which copy of an engine runs: the administrator only, a JSON body
// naming "app" or "own", and the instance's own CLI (never one from the request).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createEngineCopyRoutes } from "./engine-copy.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(calls: string[], scopes: string[] = ["admin"]): Promise<string> {
  const routes = [createEngineCopyRoutes({
    known: (id) => id === "codex" || id === "set",
    choose: (id, copy) => { calls.push(`${id} ${copy}`); return id === "codex"; },
    describe: async () => [{ instanceId: "codex" }],
  })];
  const auth = { kind: "loopback", scopes } as unknown as RequestAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = async (base: string, path: string, body: unknown) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};

describe("engine copy route", () => {
  it("records the administrator's choice and answers the engines as they are now", async () => {
    const calls: string[] = [];
    const base = await serve(calls);
    expect(await post(base, "/api/instances/codex/engine-copy", { copy: "own" })).toEqual({ status: 200, body: { instances: [{ instanceId: "codex" }] } });
    expect((await post(base, "/api/instances/codex/engine-copy", { copy: "elsewhere" })).status).toBe(400);
    expect((await post(base, "/api/instances/missing/engine-copy", { copy: "app" })).status).toBe(404);
    expect((await post(base, "/api/instances/set/engine-copy", { copy: "app" })).status).toBe(409);
    expect(calls).toEqual(["codex own", "set app"]);
  });

  it("refuses anyone but the administrator", async () => {
    const calls: string[] = [];
    const base = await serve(calls, ["chat"]);
    expect((await post(base, "/api/instances/codex/engine-copy", { copy: "app" })).status).toBe(403);
    expect(calls).toEqual([]);
  });
});
