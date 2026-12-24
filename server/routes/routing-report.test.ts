// GET /api/routing/report (P1-25): the routing report through the route
// table over the hand-made hattera.db of server/testing/routing-report-fixture.ts.
// The figures are the same table the report's own test and the script's
// check; the owner's scope, the spine switch and the window parameters are
// what this file adds.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { HDB_FILE_NAME } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import { buildDurabilityFixture, DURABILITY_WINDOW, EXPECTED_DURABILITY } from "../testing/durability-report-fixture.ts";
import {
  ASSURANCE_RATE, ASSURANCE_WINDOW, buildReportFixture, expectedAssurance, EXPECTED_ROOM_TURNS, expectedReport, FIRST_BOOT, LEAD_BOT, ROOM_WINDOW, WINDOW, type ReportFixture,
} from "../testing/routing-report-fixture.ts";
import type { RoutingReportResponse } from "../../shared/routing.ts";
import { createRoutingReportRoutes, type RoutingReportDeps } from "./routing-report.ts";
import { dispatchRoutes } from "./table.ts";

let fixture: ReportFixture;
let db: DatabaseSync;
const ranges: Array<{ from: Date; to: Date }> = [];
const servers: Server[] = [];

beforeAll(() => {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-report-route-"));
  fixture = buildReportFixture(dataDir);
  // Read-only: a route that wrote would fail here.
  db = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: true });
});
afterAll(() => db.close());
afterEach(async () => {
  ranges.length = 0;
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(options: { spineOn?: boolean; auth?: RequestAuth; db?: DatabaseSync } = {}): Promise<string> {
  const deps: RoutingReportDeps = {
    spine: () => (options.spineOn === false ? null : { hdb: { db: options.db ?? db } }),
    usage: (range) => {
      ranges.push(range);
      return fixture.usage.filter((row) => Date.parse(row.at) >= range.from.getTime() && Date.parse(row.at) <= range.to.getTime());
    },
    chiefBotIds: () => [LEAD_BOT],
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
    now: () => WINDOW.until,
  };
  const routes = [createRoutingReportRoutes(deps)];
  const auth = options.auth ?? ({ kind: "loopback", scopes: ["admin"] } as RequestAuth);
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

const get = async (base: string, query = "", headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/api/routing/report${query}`, { headers });
  return { status: res.status, body: await res.json() as RoutingReportResponse & { error?: string } };
};

describe("GET /api/routing/report", () => {
  it("is admin-scoped at the auth gate", () => {
    expect(requiredScope("GET", "/api/routing/report")).toBe("admin");
  });

  it("gives the report over the window asked for, every figure as expected", async () => {
    const { status, body } = await get(await serve(), `?since=2026-11-02T00:00:00.000Z&until=${WINDOW.until}`);
    expect(status).toBe(200);
    expect(body).toEqual(expectedReport(fixture));
    expect(ranges).toEqual([{ from: new Date(WINDOW.since), to: new Date(WINDOW.until) }]);
  });

  it("gives room turn prompt size per thread kind over the room turns' window", async () => {
    const { status, body } = await get(await serve(), `?since=${ROOM_WINDOW.since}&until=${ROOM_WINDOW.until}`);
    expect(status).toBe(200);
    expect(body.roomTurns).toEqual(EXPECTED_ROOM_TURNS);
  });

  it("gives restarts and workspaces (P2-25) from a hattera.db with phase 2 records", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-report-route-p2-"));
    buildDurabilityFixture(dataDir);
    const phase2 = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: true });
    try {
      const { status, body } = await get(await serve({ db: phase2 }), `?since=${DURABILITY_WINDOW.since}&until=${DURABILITY_WINDOW.until}`);
      expect(status).toBe(200);
      expect(body.durability).toEqual(EXPECTED_DURABILITY);
    } finally {
      phase2.close();
    }
  });

  it("starts at hattera.db's first boot and ends now when no window is given", async () => {
    const { status, body } = await get(await serve());
    expect(status).toBe(200);
    expect(body.window).toEqual({ since: FIRST_BOOT, until: WINDOW.until, sinceSource: "first_boot" });
    expect(body.delegations).toEqual({ runs: 32, briefs: 28 });
  });

  it("refuses a bound it cannot read, an unknown parameter and a window that ends before it starts", async () => {
    const base = await serve();
    expect(await get(base, "?since=yesterday")).toMatchObject({ status: 400, body: { error: expect.stringContaining("since is not a date") } });
    expect(await get(base, "?from=2026-11-01")).toMatchObject({ status: 400, body: { error: expect.stringContaining("Unknown parameter from") } });
    expect(await get(base, "?since=2026-11-10&until=2026-11-01")).toMatchObject({ status: 400, body: { error: "since is after until." } });
  });

  it("is the owner's: a bot's capability and a session without admin are refused", async () => {
    expect((await get(await serve(), "", { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await get(await serve({ auth: { kind: "session", scopes: ["client"] } as unknown as RequestAuth }))).status).toBe(403);
  });

  it("answers 409 while the routing spine is off", async () => {
    const { status, body } = await get(await serve({ spineOn: false }));
    expect(status).toBe(409);
    expect(body.error).toMatch(/routingSpine/);
  });
});

describe("the assurance part of GET /api/routing/report", () => {
  it("gives spend per step, findings, risk shares, escapes and the low-risk sample over the window asked for", async () => {
    const { status, body } = await get(await serve(), `?since=${ASSURANCE_WINDOW.since}&until=${ASSURANCE_WINDOW.until}`);
    expect(status).toBe(200);
    expect(body.assurance).toEqual(expectedAssurance(fixture.ids));
  });
});

describe("GET and PUT /api/routing/review-sampling (D6)", () => {
  const PATH = "/api/routing/review-sampling";
  const call = async (base: string, method: "GET" | "PUT", body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${PATH}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as { rate?: number; error?: string } };
  };
  const writable = () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-sampling-route-"));
    buildReportFixture(dataDir);
    return new DatabaseSync(join(dataDir, HDB_FILE_NAME));
  };

  it("is admin-scoped at the auth gate, and a bot's capability or a session without admin is refused before anything changes", async () => {
    expect(requiredScope("GET", PATH)).toBe("admin");
    expect(requiredScope("PUT", PATH)).toBe("admin");
    const own = writable();
    try {
      expect((await call(await serve({ db: own }), "PUT", { rate: 0.5 }, { authorization: "Bearer bot-capability" })).status).toBe(403);
      expect((await call(await serve({ db: own, auth: { kind: "session", scopes: ["client"] } as unknown as RequestAuth }), "PUT", { rate: 0.5 })).status).toBe(403);
      expect((await call(await serve({ db: own }), "GET", undefined, { authorization: "Bearer bot-capability" })).status).toBe(403);
      expect((await call(await serve({ db: own }), "GET")).body).toEqual({ rate: ASSURANCE_RATE });
    } finally {
      own.close();
    }
  });

  it("reads and sets the rate, 0 (never) to 1, and refuses anything else", async () => {
    const own = writable();
    try {
      const base = await serve({ db: own });
      for (const body of [{}, { rate: -0.1 }, { rate: 1.01 }, { rate: "0.1" }, { rate: null }, { rate: 0.1, extra: true }, [0.1]]) {
        expect((await call(base, "PUT", body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await call(base, "GET")).body).toEqual({ rate: ASSURANCE_RATE });
      expect(await call(base, "PUT", { rate: 0 })).toEqual({ status: 200, body: { rate: 0 } });
      expect(await call(base, "PUT", { rate: 1 })).toEqual({ status: 200, body: { rate: 1 } });
      expect(await call(base, "PUT", { rate: 0.1 })).toEqual({ status: 200, body: { rate: 0.1 } });
      expect((await call(base, "GET")).body).toEqual({ rate: 0.1 });
      // The report shows the rate in force.
      expect((await get(base, `?since=${ASSURANCE_WINDOW.since}&until=${ASSURANCE_WINDOW.until}`)).body.assurance.sampling.rate).toBe(0.1);
      expect((await call(await serve({ spineOn: false }), "PUT", { rate: 0.2 })).status).toBe(409);
    } finally {
      own.close();
    }
  });
});
