// Memory eval fix M8: the bot memory access routes through the route table,
// on a bare node:http server over a temporary hattera.db. No Hattera server
// is started.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BotMemoryAccessResponse } from "../../shared/knowledge.ts";
import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createKnowledgeAccessRoutes } from "./knowledge-access.ts";
import { KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  for (const hdb of opened.splice(0)) hdb.close();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const ADMIN = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
const CLIENT = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

async function serve(hdb: Hdb | null, auth: RequestAuth = ADMIN): Promise<string> {
  const routes = [createKnowledgeAccessRoutes({
    knowledge: () => (hdb ? { db: hdb.db } : null),
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
    botRole: (botId) => ({ juniper: "lead", atlas: "general" } as Record<string, string>)[botId] ?? null,
    now: () => 1_000,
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

function hdb() {
  const db = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-access-route-")), appVersion: "9.9.9" });
  opened.push(db);
  return db;
}

const call = async (base: string, botId: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}/api/knowledge/bots/${botId}/access`, {
    method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as BotMemoryAccessResponse & { error?: string } };
};

describe("bot memory access routes (memory eval fix M8)", () => {
  it("shows the role's default, sets the owner's grants, logs the change and resets to the default", async () => {
    const base = await serve(hdb());
    const shown = await call(base, "atlas");
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({ botId: "atlas", custom: false, role: "general", log: [] });
    expect(shown.body.grants).toEqual(shown.body.defaults);

    const grants = [{ audience: "owner", scope: "project:tidepool", mode: "searchable", sensitive: false }];
    const set = await call(base, "atlas", "PUT", { grants });
    expect(set.body).toMatchObject({ custom: true, grants, log: [{ at: 1_000, actor: "owner", action: "set", before: [], after: grants }] });

    const reset = await call(base, "atlas", "DELETE");
    expect(reset.body).toMatchObject({ custom: false });
    expect(reset.body.grants).toEqual(shown.body.defaults);
    expect(reset.body.log.map((entry) => entry.action)).toEqual(["reset", "set"]);
  });

  it("is the owner's only, refuses bad grants and unknown bots, and says when knowledge is off", async () => {
    const db = hdb();
    expect(requiredScope("PUT", "/api/knowledge/bots/atlas/access")).toBe("admin");
    const base = await serve(db);
    expect((await call(base, "atlas", "PUT", { grants: [] }, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await call(await serve(db, CLIENT), "atlas", "GET")).status).toBe(403);
    const bad = await call(base, "atlas", "PUT", { grants: [{ audience: "peer", scope: "personal:owner", mode: "pinned" }] });
    expect(bad).toMatchObject({ status: 400, body: { error: expect.stringContaining("never read in a conversation with anyone but the owner") } });
    expect((await call(base, "atlas", "GET")).body.custom).toBe(false);
    expect((await call(base, "nobody")).status).toBe(404);
    expect(await call(await serve(null), "atlas")).toMatchObject({ status: 409, body: { error: KNOWLEDGE_OFF } });
  });
});
