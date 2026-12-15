// K-14: the review routes through the route table, on a bare node:http
// server over a temporary hattera.db. No Hattera server is started.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { KnowledgeReviewResponse } from "../../shared/knowledge.ts";
import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createKnowledgeStore, type KnowledgeStore } from "../knowledge/store.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createKnowledgeReviewRoutes } from "./knowledge-review.ts";
import { KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  for (const hdb of opened.splice(0)) hdb.close();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const ADMIN = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;

async function serve(knowledge: { hdb: Hdb; store: KnowledgeStore } | null, auth: RequestAuth = ADMIN): Promise<string> {
  const routes = [createKnowledgeReviewRoutes({
    knowledge: () => (knowledge ? { db: knowledge.hdb.db, store: knowledge.store } : null),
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

function knowledge() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-review-route-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db);
  const text = "My accountant is Sam Okafor.";
  const episode = store.addEpisode({ kind: "message", principal: "owner", trust: "owner", scope: "personal:owner", occurredAt: 1, text, audience: ["owner"] }, "system:test");
  const subject = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
  const fact = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: "Sam Okafor is the owner's accountant.",
    scope: "personal:owner", audience: ["owner"], confidence: 0.8, trust: "owner" }, [{ episodeId: episode, quotedSpan: "My accountant is Sam Okafor", start: 0, end: 27 }], "system:extract");
  return { hdb, store, fact };
}

const call = async (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as KnowledgeReviewResponse & { error?: string } };
};

describe("knowledge review routes (K-14)", () => {
  it("are admin-scoped at the auth gate, refuse a bot's capability and a client session, and say off while knowledge is off", async () => {
    expect(requiredScope("GET", "/api/knowledge/review")).toBe("admin");
    expect(requiredScope("POST", "/api/knowledge/review/facts/1/accept")).toBe("admin");
    const k = knowledge();
    const base = await serve(k);
    expect((await call(base, "GET", "/api/knowledge/review", undefined, { authorization: "Bearer bot-capability" })).status).toBe(403);
    const client = await serve(k, { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await call(client, "GET", "/api/knowledge/review")).status).toBe(403);
    const off = await serve(null);
    expect(await call(off, "GET", "/api/knowledge/review")).toEqual({ status: 409, body: { error: KNOWLEDGE_OFF } });
  });

  it("lists, accepts and edits, answering the list after each change", async () => {
    const k = knowledge();
    const base = await serve(k);
    const list = await call(base, "GET", "/api/knowledge/review");
    expect(list.status).toBe(200);
    expect(list.body.count).toBe(1);
    expect(list.body.scopes[0]!.facts[0]!.sources[0]!.span).toBe("My accountant is Sam Okafor");

    expect((await call(base, "POST", `/api/knowledge/review/facts/${k.fact}/edit`, { statement: 42 })).status).toBe(400);
    const edited = await call(base, "POST", `/api/knowledge/review/facts/${k.fact}/edit`, { statement: "Sam Okafor does the owner's taxes." });
    expect(edited).toMatchObject({ status: 200, body: { count: 0, scopes: [] } });
    expect(k.hdb.db.prepare("SELECT statement FROM fact WHERE status = 'active'").all()).toEqual([{ statement: "Sam Okafor does the owner's taxes." }]);

    expect((await call(base, "POST", `/api/knowledge/review/facts/${k.fact}/accept`)).status).toBe(409);
    expect((await call(base, "POST", "/api/knowledge/review/facts/9999/accept")).status).toBe(404);
    expect((await call(base, "POST", "/api/knowledge/review/items/1/accept", {})).status).toBe(400);
  });
});
