// The permission-check routes (model facts, rule 5): read by anyone signed in,
// changed only by the administrator, refused while the spine is off, and a
// check of an engine that cannot run says why instead of recording an error.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { EnforcementCheckRefused, type EnforcementChecks } from "../routing/enforcement-checks.ts";
import type { EngineEnforcementView } from "../../shared/routing.ts";
import { createRoutingEnforcementRoutes } from "./routing-enforcement.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const view: EngineEnforcementView = {
  instanceId: "one", driverKind: "kind-x", displayName: "One", engineVersion: "1", ready: true, checking: false,
  probe: null, owner: null, perCallEnforcement: null, source: null,
};

function fakeChecks(calls: string[]): EnforcementChecks {
  return {
    fact: () => null,
    sweep: async () => {},
    noted: () => {},
    idle: async () => {},
    view: async () => ({ automatic: true, engines: [view] }),
    views: () => [view],
    async check(instanceId) {
      calls.push(`check ${instanceId}`);
      if (instanceId === "off") throw new EnforcementCheckRefused("off cannot run a turn now");
      return instanceId === "one" ? { ...view, probe: { result: "pass", detail: "held", checkedAt: 1 }, perCallEnforcement: true, source: "probed" } : null;
    },
    async setOwner(instanceId, enforces) {
      calls.push(`owner ${instanceId} ${enforces}`);
      return instanceId === "one" ? view : null;
    },
  };
}

async function serve(checks: EnforcementChecks | null, scopes: string[] = ["admin"]): Promise<string> {
  const routes = [createRoutingEnforcementRoutes({ checks: () => checks })];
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

const call = async (base: string, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};

describe("permission check routes", () => {
  it("lists, checks and records the owner's word", async () => {
    const calls: string[] = [];
    const base = await serve(fakeChecks(calls));
    expect(await call(base, "GET", "/api/routing/enforcement")).toEqual({ status: 200, body: { automatic: true, engines: [view] } });
    expect((await call(base, "POST", "/api/routing/enforcement/one/check")).body.engine.perCallEnforcement).toBe(true);
    expect((await call(base, "PUT", "/api/routing/enforcement/one/override", { enforces: true })).status).toBe(200);
    expect((await call(base, "PUT", "/api/routing/enforcement/one/override", { enforces: null })).status).toBe(200);
    expect(calls).toEqual(["check one", "owner one true", "owner one null"]);
  });

  it("refuses a bad body, an unknown engine, an engine that cannot run, a non-administrator, and everything while the spine is off", async () => {
    const calls: string[] = [];
    const base = await serve(fakeChecks(calls));
    expect((await call(base, "PUT", "/api/routing/enforcement/one/override", { enforces: "yes" })).status).toBe(400);
    expect((await call(base, "PUT", "/api/routing/enforcement/one/override", { enforces: true, extra: 1 })).status).toBe(400);
    expect((await call(base, "POST", "/api/routing/enforcement/missing/check")).status).toBe(404);
    expect(await call(base, "POST", "/api/routing/enforcement/off/check")).toEqual({ status: 409, body: { error: "off cannot run a turn now" } });
    const reader = await serve(fakeChecks(calls), []);
    expect((await call(reader, "GET", "/api/routing/enforcement")).status).toBe(200);
    expect((await call(reader, "POST", "/api/routing/enforcement/one/check")).status).toBe(403);
    expect((await call(reader, "PUT", "/api/routing/enforcement/one/override", { enforces: true })).status).toBe(403);
    const off = await serve(null);
    expect((await call(off, "GET", "/api/routing/enforcement")).status).toBe(409);
  });
});
