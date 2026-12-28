// GET /api/knowledge/status (K-01) through the route table, over a real
// routing spine in a temporary data folder: "off" with the flag or the spine
// off, reading no knowledge table; zero counts per scope with both on. No
// Hattera server is started; the route runs on a bare node:http server.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { KnowledgeJobsStatus, KnowledgeStatusResponse } from "../../shared/knowledge.ts";
import { createKnowledgeJobs } from "../knowledge/jobs.ts";
import { knowledgeEnabled, type AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import { currentRoutingSpine, type RoutingSpine } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import type { LegacyImportReport } from "../knowledge/import-legacy.ts";
import { createKnowledgeStatusRoutes, KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  stopRoutingSpine();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const KNOWLEDGE_TABLES = ["episode", "episode_audience", "episode_fts", "entity", "entity_alias", "fact", "fact_audience", "fact_source", "fact_terms", "fact_fts", "fact_fts_source", "memory_review", "never_infer", "knowledge_ledger", "knowledge_job", "extraction_watermark", "knowledge_predicate", "extraction_result"];

/** The route wired as runtime.ts wires it, reading the flag from `cfg`. */
async function serve(cfg: AppConfig, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth, jobs?: () => KnowledgeJobsStatus | null, reimport: () => LegacyImportReport | null = () => null): Promise<string> {
  const routes = [createKnowledgeStatusRoutes({
    store: () => (knowledgeEnabled(cfg) ? currentRoutingSpine()?.knowledge ?? null : null),
    ...(jobs ? { jobs } : {}),
    reimport,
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
  const res = await fetch(`${base}/api/knowledge/status`, { headers });
  return { status: res.status, body: await res.json() as KnowledgeStatusResponse & { error?: string } };
};

const config = (features: { routingSpine?: boolean; knowledge?: boolean }) => ({ features }) as AppConfig;

function start(knowledge: boolean): RoutingSpine {
  return startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-route-")), appVersion: "9.9.9", knowledge });
}

/** Records every table the connection reads while `work` runs. */
async function tablesRead(spine: RoutingSpine, work: () => Promise<unknown>): Promise<Set<string>> {
  const read = new Set<string>();
  spine.hdb.db.setAuthorizer((action, table) => {
    if (action === constants.SQLITE_READ && table) read.add(table);
    return constants.SQLITE_OK;
  });
  try {
    await work();
  } finally {
    spine.hdb.db.setAuthorizer(null);
  }
  return read;
}

describe("GET /api/knowledge/status", () => {
  it("is admin-scoped at the auth gate, and refuses a bot's capability", async () => {
    expect(requiredScope("GET", "/api/knowledge/status")).toBe("admin");
    start(true);
    const base = await serve(config({ routingSpine: true, knowledge: true }));
    expect((await get(base, { authorization: "Bearer bot-capability" })).status).toBe(403);
    const client = await serve(config({ routingSpine: true, knowledge: true }), { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await get(client)).status).toBe(403);
  });

  it("with both flags on, returns zero counts per scope and status", async () => {
    const spine = start(true);
    expect(spine.knowledge).not.toBeNull();
    const base = await serve(config({ routingSpine: true, knowledge: true }));
    const read = await tablesRead(spine, async () => {
      expect(await get(base)).toEqual({ status: 200, body: {
        state: "on", scopes: [],
        totals: { episodes: 0, facts: { proposed: 0, active: 0, superseded: 0, retracted: 0, stale: 0, orphaned: 0 } },
      } });
    });
    // The positive control for the "off" cases below.
    expect(read.has("fact")).toBe(true);
    expect(read.has("episode")).toBe(true);

    spine.knowledge!.addEpisode({ kind: "message", principal: "owner", trust: "owner", scope: "personal:owner", occurredAt: 1, text: "hello", audience: ["owner"] }, "system:test");
    const body = (await get(base)).body;
    expect(body.state === "on" && body.scopes).toEqual([{ scope: "personal:owner", episodes: 1, facts: { proposed: 0, active: 0, superseded: 0, retracted: 0, stale: 0, orphaned: 0 } }]);
  });

  it("says how the job queue stands: jobs per status, and the daily cap (K-03)", async () => {
    const spine = start(true);
    const jobs = createKnowledgeJobs({ db: spine.hdb.db, dailyTokenCap: () => 5_000 });
    const episode = spine.knowledge!.addEpisode({ kind: "message", kindData: { source: "chat:bot:thread" }, principal: "owner", trust: "owner", scope: "personal:owner",
      occurredAt: 1, text: "My accountant is Sam Okafor.", audience: ["owner"] }, "system:test");
    jobs.queue({ sourceId: "chat:bot:thread", episodeIds: [episode] });
    const base = await serve(config({ routingSpine: true, knowledge: true }), undefined, () => jobs.status());
    expect((await get(base)).body).toMatchObject({ state: "on", queue: {
      jobs: { queued: 1, running: 0, done: 0, skipped: 0, failed: 0 }, dailyTokenCap: 5_000, paidTokensToday: 0, capReached: false, waiting: 0, nextRunAt: null, extracting: false,
    } });
  });

  it("POST /api/knowledge/propose-imported is the owner's: it queues jobs, or says knowledge is off (K-05)", async () => {
    const spine = start(true);
    let asked = 0;
    const routes = [createKnowledgeStatusRoutes({ store: () => spine.knowledge, reimport: () => null, fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
      proposeImported: () => { asked += 1; return 2; } })];
    const off = [createKnowledgeStatusRoutes({ store: () => null, reimport: () => null, fromBot: () => false, proposeImported: () => 2 })];
    const serveWith = async (handlers: typeof routes) => {
      const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const handled = await dispatchRoutes(handlers, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin"] } as RequestAuth, json, readBody });
        if (!handled) json(res, 404, {});
      });
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/knowledge/propose-imported`;
    };
    const url = await serveWith(routes);
    const ok = await fetch(url, { method: "POST" });
    expect([ok.status, await ok.json()]).toEqual([200, { queued: 2 }]);
    expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer bot-capability" } })).status).toBe(403);
    expect(asked).toBe(1);
    expect((await fetch(await serveWith(off), { method: "POST" })).status).toBe(409);
  });

  it("with features.knowledge off, says off and reads no knowledge table", async () => {
    const spine = start(false);
    expect(spine.knowledge).toBeNull();
    const base = await serve(config({ routingSpine: true, knowledge: false }));
    const read = await tablesRead(spine, async () => {
      expect(await get(base)).toEqual({ status: 200, body: { state: "off", reason: KNOWLEDGE_OFF } });
    });
    expect([...read].filter((table) => KNOWLEDGE_TABLES.includes(table))).toEqual([]);
  });

  it("with the flag on in config but the spine started without it, says off and reads nothing", async () => {
    const spine = start(false);
    const base = await serve(config({ routingSpine: true, knowledge: true }));
    const read = await tablesRead(spine, async () => {
      expect((await get(base)).body).toEqual({ state: "off", reason: KNOWLEDGE_OFF });
    });
    expect([...read].filter((table) => KNOWLEDGE_TABLES.includes(table))).toEqual([]);
  });

  it("runs the owner's re-import action, and refuses it while knowledge is off or for a bot", async () => {
    const report: LegacyImportReport = { added: { "legacy:bot-a": 2 }, unchanged: 1, neverInfer: 0 };
    let calls = 0;
    const base = await serve(config({ routingSpine: true, knowledge: true }), undefined, undefined, () => (calls += 1, report));
    const post = (url: string, headers: Record<string, string> = {}) => fetch(`${url}/api/knowledge/legacy-import`, { method: "POST", headers });
    expect(requiredScope("POST", "/api/knowledge/legacy-import")).toBe("admin");
    const answer = await post(base);
    expect([answer.status, await answer.json()]).toEqual([200, report]);
    expect((await post(base, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect(calls).toBe(1);
    const off = await post(await serve(config({ routingSpine: true, knowledge: false })));
    expect([off.status, await off.json()]).toEqual([409, { error: KNOWLEDGE_OFF }]);
  });

  it("with the routing spine off, says off even when features.knowledge is on", async () => {
    expect(knowledgeEnabled(config({ knowledge: true }))).toBe(false);
    expect(knowledgeEnabled(config({ routingSpine: true }))).toBe(false);
    expect(knowledgeEnabled(config({ routingSpine: true, knowledge: true }))).toBe(true);
    expect(currentRoutingSpine()).toBeNull();
    const base = await serve(config({ routingSpine: false, knowledge: true }));
    expect(await get(base)).toEqual({ status: 200, body: { state: "off", reason: KNOWLEDGE_OFF } });
  });
});
