// The price list routes: read by anyone signed in, refreshed only by the
// administrator, and refused where Hattera does not fetch the list by itself.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { PriceListRefreshOff, PriceListStatus } from "../../shared/routing.ts";
import { routingRoutes } from "../../shared/api/routing.ts";
import { createRoutingPriceListRoutes } from "./routing-price-list.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const before: PriceListStatus = { source: "bundled", updatedAt: 1_000, off: null, refreshing: false, lastSuccessAt: null, lastFailure: null, nextAt: 2_000 };
const after: PriceListStatus = { ...before, source: "hattera", updatedAt: 3_000, lastSuccessAt: 3_000 };

async function serve(off: PriceListRefreshOff | null, scopes: string[], calls: string[]): Promise<string> {
  let current = before;
  const refresher = {
    status: () => ({ ...current, off }),
    refreshNow: async () => {
      calls.push("refresh");
      if (off !== null) return { off };
      current = after;
      return { off: null };
    },
  };
  const routes = [createRoutingPriceListRoutes({ refresher })];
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

const call = async (base: string, method: string, path: string) => {
  const response = await fetch(`${base}${path}`, { method });
  return { status: response.status, body: await response.json() as any, cache: response.headers.get("cache-control") };
};

describe("price list routes", () => {
  it("reads the status and refreshes it now, in the contract's shape", async () => {
    const calls: string[] = [];
    const base = await serve(null, ["admin"], calls);
    const read = await call(base, "GET", "/api/routing/price-list");
    expect(read).toEqual({ status: 200, body: before, cache: "no-store" });
    expect(routingRoutes.priceList.response.parse(read.body)).toEqual(before);
    const refreshed = await call(base, "POST", "/api/routing/price-list/refresh");
    expect(refreshed.status).toBe(200);
    expect(routingRoutes.refreshPriceList.response.parse(refreshed.body)).toEqual(after);
    expect(calls).toEqual(["refresh"]);
  });

  it("lets anyone signed in read it, and only the administrator refresh it", async () => {
    const calls: string[] = [];
    const base = await serve(null, [], calls);
    expect((await call(base, "GET", "/api/routing/price-list")).status).toBe(200);
    expect((await call(base, "POST", "/api/routing/price-list/refresh")).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("refuses Refresh now where Hattera does not fetch the list, and says why", async () => {
    const calls: string[] = [];
    const base = await serve("organisation-managed", ["admin"], calls);
    const refused = await call(base, "POST", "/api/routing/price-list/refresh");
    expect(refused.status).toBe(409);
    expect(refused.body.off).toBe("organisation-managed");
    expect((await call(base, "GET", "/api/routing/price-list")).body.off).toBe("organisation-managed");
  });

  it("leaves other paths and methods to the next route", async () => {
    const base = await serve(null, ["admin"], []);
    expect((await call(base, "GET", "/api/routing/price-list/refresh")).body).toEqual({ from: "inline routes" });
    expect((await call(base, "DELETE", "/api/routing/price-list")).body).toEqual({ from: "inline routes" });
  });
});
