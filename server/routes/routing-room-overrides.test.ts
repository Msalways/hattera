// /api/routing/rooms/:threadId/overrides (P1-21): the owner reads, sets and
// clears a bot's model for one group thread, through the route table over a
// real hattera.db. Refused while the spine is off, to a bot's turn
// capability and to a session without the admin scope, and for a thread
// that is no group thread or a bot that is not in its room.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createModelChangeLedger, type ModelChangeLedger } from "../routing/model-changes.ts";
import { createPoolStore } from "../routing/pool.ts";
import { createRoomTurns, type RoomTurns } from "../routing/room-turns.ts";
import { createRunStore } from "../routing/runs.ts";
import { admitOfferedInStore } from "../testing/pool-admission.ts";
import { createRoutingRoomOverridesRoutes } from "./routing-room-overrides.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

// Neutral placeholders: routing code and its tests name no real engine.
const ENGINE: SelectableInstance = {
  instanceId: "instance-a",
  driverKind: "instance-a-driver",
  snapshot: { state: "available", authenticated: true },
  models: { default: "model-x", options: [{ id: "model-x", label: "model-x" }, { id: "model-y", label: "model-y" }] },
};
const ROOMS: Record<string, string[]> = { "thread-t": ["bot-a", "bot-b"] };

async function serve(spineOn: boolean, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth): Promise<{ base: string; rooms: RoomTurns | null; ledger: ModelChangeLedger | null }> {
  let world: { pool: ReturnType<typeof createPoolStore>; roomTurns: RoomTurns } | null = null;
  let ledger: ModelChangeLedger | null = null;
  if (spineOn) {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-overrides-")), appVersion: "9.9.9" });
    opened.push(hdb);
    ledger = createModelChangeLedger(hdb);
    // The owner's admission step (S1): unpriced models wait as offered.
    const pool = createPoolStore(hdb);
    pool.sync([ENGINE]);
    admitOfferedInStore(pool, [ENGINE]);
    world = { pool, roomTurns: createRoomTurns({ db: hdb.db, runs: createRunStore(hdb), ledger }) };
  }
  const routes = [createRoutingRoomOverridesRoutes({
    spine: () => world,
    describe: async () => [ENGINE],
    facts: () => ({ effortLevels: ["low"], variants: [] }),
    roomMembers: (threadId) => ROOMS[threadId] ?? null,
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
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, rooms: world?.roomTurns ?? null, ledger };
}

const call = async (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
};
const PATH = "/api/routing/rooms/thread-t/overrides";

describe("room thread overrides route (P1-21)", () => {
  it("is admin-only by the scope table", () => {
    expect(requiredScope("GET", PATH)).toBe("admin");
    expect(requiredScope("PUT", `${PATH}/bot-b`)).toBe("admin");
    expect(requiredScope("DELETE", `${PATH}/bot-b`)).toBe("admin");
  });

  it("answers 409 while the spine is off", async () => {
    const { base } = await serve(false);
    expect((await call(base, "GET", PATH)).status).toBe(409);
    expect((await call(base, "PUT", `${PATH}/bot-b`, { selection: { instanceId: "instance-a", model: "model-y" } })).status).toBe(409);
  });

  it("sets, reads and clears a member's override; one person change per set and clear", async () => {
    const { base, rooms, ledger } = await serve(true);
    expect((await call(base, "GET", PATH)).body).toEqual({ threadId: "thread-t", overrides: [] });
    const set = await call(base, "PUT", `${PATH}/bot-b`, { selection: { instanceId: "instance-a", model: "model-y", effort: "low" } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.overrides).toEqual([expect.objectContaining({ botId: "bot-b", selection: { instanceId: "instance-a", model: "model-y", effort: "low" }, poolStatus: "in_pool", available: true })]);
    expect(rooms!.plan("thread-t", "bot-b", { kind: "bot_default", selection: { instanceId: "instance-a", model: "model-x" } })).toMatchObject({ source: "owner_override", selection: { model: "model-y" } });
    expect((await call(base, "DELETE", `${PATH}/bot-b`)).body).toEqual({ threadId: "thread-t", overrides: [] });
    expect(ledger!.list({ scope: "thread", scopeId: "bot-b/thread-t" }).map((change) => [change.source, change.to?.model ?? null])).toEqual([["person", "model-y"], ["person", null]]);
  });

  it("refuses a bot, a session without admin, an unknown thread or member, a model outside the pool and a bad body", async () => {
    const { base } = await serve(true);
    const selection = { instanceId: "instance-a", model: "model-y" };
    expect((await call(base, "PUT", `${PATH}/bot-b`, { selection }, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await call(base, "GET", "/api/routing/rooms/thread-z/overrides")).status).toBe(404);
    expect((await call(base, "PUT", `${PATH}/bot-z`, { selection })).status).toBe(404);
    expect((await call(base, "PUT", `${PATH}/bot-b`, { selection: { ...selection, model: "model-q" } })).status).toBe(409);
    expect((await call(base, "PUT", `${PATH}/bot-b`, { selection: { ...selection, effort: "high" } })).status).toBe(400);
    expect((await call(base, "PUT", `${PATH}/bot-b`, { selection, extra: 1 })).status).toBe(400);
    const client = await serve(true, { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await call(client.base, "GET", PATH)).status).toBe(403);
  });
});
