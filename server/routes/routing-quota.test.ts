// P2-06 acceptance: the owner reads and edits the quota thresholds over
// HTTP, the router's headroom uses an edit at once, and only the owner may
// edit. The ledger is the real one over hattera.db in a temporary folder.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createQuotaLedger, type QuotaLedger } from "../routing/quota.ts";
import { routingRoutes } from "../../shared/api/routing.ts";
import { createRoutingQuotaRoutes } from "./routing-quota.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const MINUTE = 60_000;

async function serve(options: { spineOn?: boolean; scopes?: string[]; fromBot?: boolean } = {}): Promise<{ base: string; ledger: QuotaLedger }> {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-quota-route-")), appVersion: "9.9.9", now: () => new Date(NOW) });
  opened.push(hdb);
  const ledger = createQuotaLedger(hdb, () => NOW);
  const routes = [createRoutingQuotaRoutes({ spine: () => options.spineOn === false ? null : { quota: ledger }, fromBot: () => options.fromBot === true })];
  const auth = { kind: "loopback", scopes: options.scopes ?? ["admin"] } as unknown as RequestAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ledger };
}

const call = async (base: string, method: string, body?: unknown) => {
  const response = await fetch(`${base}/api/routing/quota-policy`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  return { status: response.status, body: await response.json() as any };
};

describe("quota threshold routes (P2-06)", () => {
  it("reads the defaults, and a PATCH to 70% and 30 minutes is what the router's next check uses", async () => {
    const { base, ledger } = await serve();
    const read = await call(base, "GET");
    expect(read.status).toBe(200);
    expect(routingRoutes.quotaPolicy.response.parse(read.body)).toEqual({ avoidAbovePercent: 80, waitWithinMinutes: 15, leadReservePercent: 20, version: 1, updatedAt: null, updatedBy: null });

    ledger.recordVendorRead({ fetchedAt: new Date(NOW).toISOString(), providers: [{
      id: "account-a", name: "account-a", driver: "driver-a", plan: null, ok: true, error: null, extra: [], models: [],
      fiveHour: { available: true, usedPercent: 75, remainingPercent: 25, resetsAt: new Date(NOW + 60 * MINUTE).toISOString() },
      weekly: { available: false, usedPercent: null, remainingPercent: null, resetsAt: null },
    }] });
    ledger.recordLimitError("account-b", { message: "usage limit reached", resetsAt: NOW + 25 * MINUTE });
    expect(ledger.headroom("account-a", { now: NOW }).status).toBe("ok");
    expect(ledger.headroom("account-b", { now: NOW })).toMatchObject({ status: "limited", waitAdvised: false });

    const patched = await call(base, "PATCH", { avoidAbovePercent: 70, waitWithinMinutes: 30, version: 1 });
    expect(patched.status).toBe(200);
    expect(routingRoutes.patchQuotaPolicy.response.parse(patched.body)).toEqual({ avoidAbovePercent: 70, waitWithinMinutes: 30, leadReservePercent: 20, version: 2, updatedAt: NOW, updatedBy: "person" });
    expect(ledger.headroom("account-a", { now: NOW })).toMatchObject({ status: "low", reason: "avoid_threshold" });
    expect(ledger.headroom("account-b", { now: NOW })).toMatchObject({ status: "limited", waitAdvised: true });
  });

  it("refuses a value outside 0 to 100, a negative wait, an unknown field, an empty edit and a stale version", async () => {
    const { base } = await serve();
    for (const body of [{ avoidAbovePercent: 101 }, { leadReservePercent: -5 }, { waitWithinMinutes: -1 }, { avoidAbovePercent: "70" }, { maxPercent: 50 }, {}]) {
      const refused = await call(base, "PATCH", body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(base, "PATCH", { avoidAbovePercent: 60 })).status).toBe(200);
    const stale = await call(base, "PATCH", { avoidAbovePercent: 50, version: 1 });
    expect(stale.status).toBe(409);
    expect((await call(base, "GET")).body).toMatchObject({ avoidAbovePercent: 60, version: 2 });
  });

  it("lets only the owner edit: no admin scope or a bot's capability is refused, and reading stays open", async () => {
    for (const options of [{ scopes: [] as string[] }, { fromBot: true }]) {
      const { base } = await serve(options);
      expect((await call(base, "PATCH", { avoidAbovePercent: 70 })).status).toBe(403);
      expect((await call(base, "GET")).body).toMatchObject({ avoidAbovePercent: 80, version: 1 });
    }
  });

  it("says the routing spine is off rather than inventing thresholds", async () => {
    const { base } = await serve({ spineOn: false });
    expect((await call(base, "GET")).status).toBe(409);
    expect((await call(base, "PATCH", { avoidAbovePercent: 70 })).status).toBe(409);
  });
});
