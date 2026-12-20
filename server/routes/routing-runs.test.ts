// GET /api/routing/runs (phase 1 follow-up for P1-20): the owner reads runs,
// compact, through the route table over a real hattera.db. Filters by
// status, bot, role and root; a bot's turn capability and a session without
// the admin scope are refused; the actual model is never the requested one.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requiredScope } from "../request-auth.ts";
import type { RouteDecision } from "../routing/route-decisions.ts";
import { cancelRun } from "../routing/cancel.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createRunStore, type NewRun, type RunStore } from "../routing/runs.ts";
import { createTimerService } from "../routing/timers.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { RunsResponse } from "../../shared/routing.ts";
import { createRoutingRunsRoutes, type RoutingRunsDeps } from "./routing-runs.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

// Neutral placeholders: routing code and its tests name no real engine.
const selection = { instanceId: "instance-a", model: "model-y" };
const run = (overrides: Partial<NewRun> = {}): NewRun => ({ kind: "delegation", requested: selection, selectionSource: "router_top", botId: "bot-1", roleId: "builder", threadId: "thread-1", ...overrides });

interface Fixture {
  hdb: Hdb;
  runs: RunStore;
  decisions: Map<string, Pick<RouteDecision, "reason" | "chosenBy">>;
  usage: Array<Pick<UsageRow, "at" | "runId" | "input" | "output">>;
}

function fixture(): Fixture {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-runs-route-")), appVersion: "9.9.9" });
  opened.push(hdb);
  // A clock that ticks per call: runs created within one millisecond have no
  // defined order (their ids are random after the time part).
  let clock = Date.now();
  return { hdb, runs: createRunStore(hdb, () => (clock += 1)), decisions: new Map(), usage: [] };
}

type Accept = RoutingRunsDeps["acceptReview"];
const noReview: Accept = (runId) => ({ ok: false, status: 409, error: `Run ${runId} has no review to accept.` });

async function serve(world: Fixture | null, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth, acceptReview: Accept = noReview): Promise<string> {
  const deps: RoutingRunsDeps = {
    spine: () => world && { runs: world.runs, routeDecisions: { get: (id) => (world.decisions.get(id) as RouteDecision | undefined) ?? null } },
    usage: () => world?.usage ?? [],
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
    cancel: (runId) => {
      if (!world) return null;
      const timers = createTimerService(world.hdb);
      return cancelRun({ runs: world.runs, outbox: createOutbox(world.hdb, timers), timers, processes: { stopRun: () => ({ stopped: [], done: Promise.resolve() }) } }, runId, "owner", "the owner cancelled it");
    },
    acceptReview: (runId, reason) => (world ? acceptReview(runId, reason) : null),
  };
  const routes = [createRoutingRunsRoutes(deps)];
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
  const res = await fetch(`${base}/api/routing/runs${query}`, { headers });
  return { status: res.status, body: await res.json() as RunsResponse & { error?: string } };
};

describe("GET /api/routing/runs", () => {
  it("is admin-scoped at the auth gate", () => {
    expect(requiredScope("GET", "/api/routing/runs")).toBe("admin");
  });

  it("lists runs newest first, compact: requested, actual and its source, selection source, route reason, status, failure class, tokens", async () => {
    const world = fixture();
    const first = world.runs.create(run({ routeDecisionId: "decision-1", reason: "needs the bigger context" }));
    world.decisions.set("decision-1", { reason: "needs the bigger context", chosenBy: "lead-override" });
    world.runs.transition(first.id, "running");
    world.runs.recordActual(first.id, { actualModel: "model-y-2026", actualSource: "engine_reported" });
    world.runs.transition(first.id, "succeeded", { result: { status: "done" } });
    const second = world.runs.create(run({ selectionSource: "bot_default", botId: "bot-2", roleId: undefined }));
    world.runs.transition(second.id, "running");
    world.runs.transition(second.id, "failed", { failureClass: "quota" });
    const now = new Date().toISOString();
    world.usage.push({ at: now, runId: first.id, input: 100, output: 20 }, { at: now, runId: first.id, input: 5, output: 1 }, { at: now, input: 999, output: 999 });

    const { status, body } = await get(await serve(world));
    expect(status).toBe(200);
    expect(body.runs.map((item) => item.id)).toEqual([second.id, first.id]);
    expect(body.runs[1]).toEqual({
      id: first.id, rootRunId: first.id, parentRunId: null, previousRunId: null, kind: "delegation", botId: "bot-1", roleId: "builder",
      requested: { instanceId: "instance-a", model: "model-y" },
      actualModel: "model-y-2026", actualSource: "engine_reported",
      selectionSource: "router_top", chosenBy: "lead-override", routeReason: "needs the bigger context",
      status: "succeeded", waitKind: null, failureClass: null, resultReady: true, tokens: { input: 105, output: 21 },
      createdAt: first.createdAt, updatedAt: expect.any(Number),
    });
    // Nothing reported: unknown, never the requested model.
    expect(body.runs[0]).toMatchObject({ actualModel: null, actualSource: "unknown", selectionSource: "bot_default", chosenBy: null, routeReason: null,
      status: "failed", failureClass: "quota", resultReady: false, tokens: null, roleId: null });
    // whether a result is in, never the result itself
    for (const item of body.runs) expect(item).not.toHaveProperty("result");
    expect(JSON.stringify(body.runs[1])).not.toContain("done");
  });

  it("filters by status, bot, role and root, and bounds the list with limit", async () => {
    const world = fixture();
    const root = world.runs.create(run({ kind: "lead_turn", botId: "lead", roleId: "lead", selectionSource: "lead" }));
    const child = world.runs.create(run({ parentRunId: root.id }));
    const other = world.runs.create(run({ botId: "bot-2", roleId: "verifier" }));
    world.runs.transition(other.id, "running");
    const base = await serve(world);
    const ids = async (query: string) => (await get(base, query)).body.runs.map((item) => item.id);
    expect(await ids("?status=running")).toEqual([other.id]);
    expect(await ids("?bot=bot-1")).toEqual([child.id]);
    expect(await ids("?role=verifier")).toEqual([other.id]);
    expect(await ids(`?root=${root.id}`)).toEqual([child.id, root.id]);
    expect(await ids("?status=queued&bot=lead")).toEqual([root.id]);
    expect(await ids("?limit=1")).toEqual([other.id]);
  });

  it("refuses an unknown status, filter or limit with 400", async () => {
    const base = await serve(fixture());
    expect((await get(base, "?status=done")).status).toBe(400);
    expect((await get(base, "?model=model-y")).status).toBe(400);
    expect((await get(base, "?limit=0")).status).toBe(400);
    expect((await get(base, "?limit=abc")).status).toBe(400);
  });

  it("is the owner's: a bot's turn capability and a session without the admin scope are refused with 403", async () => {
    const world = fixture();
    world.runs.create(run());
    const owner = await serve(world);
    const refused = await get(owner, "", { authorization: "Bearer bot-capability" });
    expect(refused.status).toBe(403);
    expect(refused.body.runs).toBeUndefined();
    const client = await serve(world, { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await get(client)).status).toBe(403);
  });

  it("answers 409 while the spine is off, and passes other paths and methods on", async () => {
    const base = await serve(null);
    expect((await get(base)).status).toBe(409);
    expect((await fetch(`${base}/api/routing/runs`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/routing/runs/extra`)).status).toBe(404);
  });
});

describe("POST /api/routing/runs/:id/cancel (P2-13)", () => {
  const post = async (base: string, runId: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/routing/runs/${runId}/cancel`, { method: "POST", headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  it("is admin-scoped at the auth gate, and refuses a bot's capability and a client session", async () => {
    expect(requiredScope("POST", "/api/routing/runs/01ABC/cancel")).toBe("admin");
    const world = fixture();
    const live = world.runs.create(run());
    expect((await post(await serve(world), live.id, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await post(await serve(world, { kind: "session", scopes: ["client"] } as unknown as RequestAuth), live.id)).status).toBe(403);
    expect(world.runs.get(live.id)?.status).toBe("queued");
  });

  it("cancels the run and its tree; a second cancel changes nothing; an unknown run is 404", async () => {
    const world = fixture();
    const parent = world.runs.create(run({ requester: { botId: "lead", threadId: "lead-thread" } }));
    world.runs.transition(parent.id, "running");
    const child = world.runs.create(run({ parentRunId: parent.id, threadId: "thread-2", botId: "bot-2" }));
    const base = await serve(world);
    const first = await post(base, parent.id);
    expect(first).toEqual({ status: 200, body: { runId: parent.id, cancelled: [parent.id, child.id], detached: [], finishing: [] } });
    expect(world.runs.get(child.id)).toMatchObject({ status: "cancelled", cancelRequestedBy: "owner" });
    expect(world.runs.transitions(child.id).at(-1)?.reason).toBe("parent_cancelled");
    const again = await post(base, parent.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ cancelled: [], unchanged: expect.stringContaining("already ended (cancelled)") });
    expect((await post(base, "01NOSUCHRUN")).status).toBe(404);
    expect((await post(await serve(null), parent.id)).status).toBe(409);
  });
});

describe("POST /api/routing/runs/:id/accept-review (assurance routing D5)", () => {
  const post = async (base: string, runId: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/routing/runs/${runId}/accept-review`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  it("is the owner's: admin-scoped at the auth gate, and a bot's capability or a client session is refused before anything is accepted", async () => {
    expect(requiredScope("POST", "/api/routing/runs/01ABC/accept-review")).toBe("admin");
    const calls: string[] = [];
    const accept: Accept = (runId, reason) => {
      calls.push(`${runId}: ${reason}`);
      return { ok: true, chainId: runId };
    };
    const world = fixture();
    expect((await post(await serve(world, undefined, accept), "01RUN", { reason: "known issue" }, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await post(await serve(world, { kind: "session", scopes: ["client"] } as unknown as RequestAuth, accept), "01RUN", { reason: "known issue" })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("needs a one-line reason, passes it on, and answers what the chain says", async () => {
    const calls: string[] = [];
    const accept: Accept = (runId, reason) => {
      calls.push(`${runId}: ${reason}`);
      return runId === "01NONE" ? { ok: false, status: 409, error: "Run 01NONE has no review to accept." } : { ok: true, chainId: "01CHAIN" };
    };
    const base = await serve(fixture(), undefined, accept);
    for (const body of [{}, { reason: "  " }, { reason: "two\nlines" }, { reason: "x".repeat(501) }]) {
      expect((await post(base, "01RUN", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await post(base, "01RUN", { reason: "  the money path was checked by hand  " })).toEqual({ status: 200, body: { runId: "01RUN", chainId: "01CHAIN", accepted: true } });
    expect(await post(base, "01NONE", { reason: "r" })).toEqual({ status: 409, body: { error: "Run 01NONE has no review to accept." } });
    expect(calls).toEqual(["01RUN: the money path was checked by hand", "01NONE: r"]);
    expect((await post(await serve(null), "01RUN", { reason: "r" })).status).toBe(409);
  });
});
