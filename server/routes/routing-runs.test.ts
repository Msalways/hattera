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
import { markWrong } from "../routing/escapes.ts";
import { createRunStore, type NewRun, type RunStore } from "../routing/runs.ts";
import { createTimerService } from "../routing/timers.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { RunsResponse } from "../../shared/routing.ts";
import { setOwnerLevel } from "../routing/work-so-far.ts";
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
  decisions: Map<string, Pick<RouteDecision, "reason" | "chosenBy"> & Partial<RouteDecision>>;
  usage: Array<Pick<UsageRow, "at" | "runId" | "input" | "output">>;
  /** Runs that are a review chain's reviews. */
  reviewRuns: Set<string>;
}

function fixture(): Fixture {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-runs-route-")), appVersion: "9.9.9" });
  opened.push(hdb);
  // A clock that ticks per call: runs created within one millisecond have no
  // defined order (their ids are random after the time part).
  let clock = Date.now();
  return { hdb, runs: createRunStore(hdb, () => (clock += 1)), decisions: new Map(), usage: [], reviewRuns: new Set() };
}

/** The chain steps the fixture's review runs are (the review chain's stepOf). */
const reviewSteps = (world: Fixture) => ({ stepOf: (id: string) => (world.reviewRuns.has(id) ? { step: "review" } as never : null) });

type Accept = RoutingRunsDeps["acceptReview"];
const noReview: Accept = (runId) => ({ ok: false, status: 409, error: `Run ${runId} has no review to accept.` });

async function serve(world: Fixture | null, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth, acceptReview: Accept = noReview): Promise<string> {
  const deps: RoutingRunsDeps = {
    spine: () => world && { hdb: world.hdb, runs: world.runs, routeDecisions: { get: (id) => (world.decisions.get(id) as RouteDecision | undefined) ?? null }, chains: reviewSteps(world) },
    usage: () => world?.usage ?? [],
    fromBot: (req) => req.headers.authorization === "Bearer bot-capability",
    cancel: (runId) => {
      if (!world) return null;
      const timers = createTimerService(world.hdb);
      return cancelRun({ runs: world.runs, outbox: createOutbox(world.hdb, timers), timers, processes: { stopRun: () => ({ stopped: [], done: Promise.resolve() }) } }, runId, "owner", "the owner cancelled it");
    },
    setLevel: (runId, set) => (world ? setOwnerLevel({ hdb: world.hdb, runs: world.runs, routeDecisions: { get: (id: string) => world.decisions.get(id) ?? null }, chains: reviewSteps(world) } as never, runId, set) : null),
    acceptReview: (runId, reason) => (world ? acceptReview(runId, reason) : null),
    markWrong: (runId, reason) => (world ? markWrong({ runs: world.runs, chains: reviewSteps(world) }, runId, reason) : null),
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
    world.decisions.set("decision-1", { reason: "needs the bigger context", chosenBy: "lead-override", level: "hard", profile: { level: "easy", levelReason: "one rename" }, why: "It is high-risk." });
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
      status: "succeeded", waitKind: null, failureClass: null, resultReady: true, delivered: true, markedWrong: null, tokens: { input: 105, output: 21 },
      work: { level: "hard", said: "easy", reason: "one rename", why: "It is high-risk.", ownerLevel: null, change: "next-time" },
      createdAt: first.createdAt, updatedAt: expect.any(Number),
    });
    // Nothing reported: unknown, never the requested model.
    expect(body.runs[0]).toMatchObject({ actualModel: null, actualSource: "unknown", selectionSource: "bot_default", chosenBy: null, routeReason: null,
      status: "failed", failureClass: "quota", resultReady: false, tokens: null, work: null, roleId: null });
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

describe("POST and DELETE /api/routing/runs/:id/mark-wrong (an escape, 0084)", () => {
  const call = async (base: string, method: "POST" | "DELETE", runId: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/routing/runs/${runId}/mark-wrong`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  /** A delegated run that delivered work. */
  const delivered = (world: Fixture, result: unknown = { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] }, overrides: Partial<NewRun> = {}) => {
    const created = world.runs.create(run(overrides));
    world.runs.transition(created.id, "running");
    return world.runs.transition(created.id, "succeeded", { result });
  };

  it("is the owner's: admin-scoped at the auth gate, and a bot's capability or a client session is refused before anything is marked", async () => {
    expect(requiredScope("POST", "/api/routing/runs/01ABC/mark-wrong")).toBe("admin");
    expect(requiredScope("DELETE", "/api/routing/runs/01ABC/mark-wrong")).toBe("admin");
    const world = fixture();
    const target = delivered(world);
    expect((await call(await serve(world), "POST", target.id, { reason: "wrong total" }, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await call(await serve(world, { kind: "session", scopes: ["client"] } as unknown as RequestAuth), "POST", target.id, { reason: "wrong total" })).status).toBe(403);
    expect((await call(await serve(world), "DELETE", target.id, undefined, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect(world.runs.get(target.id)!.markedWrong).toBeNull();
  });

  it("marks a delivered result wrong with a one-line reason, shows it in the list, and takes it back", async () => {
    const world = fixture();
    const target = delivered(world);
    const base = await serve(world);
    for (const body of [{}, { reason: " " }, { reason: "two\nlines" }, { reason: "x".repeat(501) }]) expect((await call(base, "POST", target.id, body)).status, JSON.stringify(body)).toBe(400);
    const marked = await call(base, "POST", target.id, { reason: "  the total ignores refunds  " });
    expect(marked).toEqual({ status: 200, body: { runId: target.id, markedWrong: { reason: "the total ignores refunds", at: expect.any(Number) } } });
    expect((await get(base)).body.runs[0]).toMatchObject({ id: target.id, delivered: true, markedWrong: { reason: "the total ignores refunds" } });
    expect(await call(base, "DELETE", target.id)).toEqual({ status: 200, body: { runId: target.id, markedWrong: null } });
    expect(world.runs.get(target.id)!.markedWrong).toBeNull();
    expect((await call(base, "DELETE", target.id)).status).toBe(409);
  });

  it("refuses a run that delivered nothing, a review, and an unknown run; answers 409 while the spine is off", async () => {
    const world = fixture();
    const failed = world.runs.create(run());
    world.runs.transition(failed.id, "running");
    world.runs.transition(failed.id, "failed", { failureClass: "quota" });
    const blocked = delivered(world, { status: "blocked", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [] });
    const review = delivered(world);
    world.reviewRuns.add(review.id);
    const base = await serve(world);
    expect(await call(base, "POST", failed.id, { reason: "r" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("delivered no work") } });
    expect((await call(base, "POST", blocked.id, { reason: "r" })).status).toBe(409);
    expect(await call(base, "POST", review.id, { reason: "r" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("mark the reviewed run wrong") } });
    expect((await call(base, "POST", "01UNKNOWN", { reason: "r" })).status).toBe(404);
    // A review delivers no work of its own to mark.
    expect((await get(base)).body.runs.map((item) => [item.id, item.delivered])).toEqual([[review.id, false], [blocked.id, false], [failed.id, false]]);
    expect((await call(await serve(null), "POST", failed.id, { reason: "r" })).status).toBe(409);
  });
  it("treats a review the lead asked for outside a chain as delivered, and markable, only when it left a lasting change (R3)", async () => {
    const world = fixture();
    const stamp = { workspaceId: "ws-1", purpose: "slice", branch: "hattera/x", headSha: "a".repeat(40), diff: { files: 2, added: 3, removed: 1 } };
    const verdictOnly = delivered(world, undefined, { roleId: "verifier" });
    const changed = delivered(world, { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [], workspace: stamp }, { roleId: "verifier" });
    // A chain's own review stays undeliverable whatever it left.
    const chainReview = delivered(world, { status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [], workspace: stamp }, { roleId: "verifier" });
    world.reviewRuns.add(chainReview.id);
    const base = await serve(world);
    expect(await call(base, "POST", verdictOnly.id, { reason: "r" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("a review the lead asked for, and it changed nothing") } });
    expect(world.runs.get(verdictOnly.id)!.markedWrong).toBeNull();
    expect(await call(base, "POST", changed.id, { reason: "its fix broke the build" })).toMatchObject({ status: 200, body: { markedWrong: { reason: "its fix broke the build" } } });
    expect(await call(base, "POST", chainReview.id, { reason: "r" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("mark the reviewed run wrong") } });
    expect((await get(base)).body.runs.map((item) => [item.id, item.delivered])).toEqual([[chainReview.id, false], [changed.id, true], [verdictOnly.id, false]]);
  });
});

describe("POST /api/routing/runs/:id/level (rule 26)", () => {
  const level = async (base: string, runId: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/routing/runs/${runId}/level`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { run: RunsResponse["runs"][number]; error?: string } };
  };
  const decided = { reason: null, chosenBy: "router-top", level: "normal", profile: { level: "normal" }, why: "The work was said to be normal." } as const;

  it("is the owner's: before the run starts its model is chosen again, after it ended the level holds next time, in between it is refused", async () => {
    const world = fixture();
    world.decisions.set("d", decided);
    const run_ = world.runs.create(run({ routeDecisionId: "d" }));
    const base = await serve(world);
    expect(requiredScope("POST", `/api/routing/runs/${run_.id}/level`)).toBe("admin");
    expect((await level(base, run_.id, { level: "hard" }, { authorization: "Bearer bot-capability" })).status).toBe(403);
    expect((await get(base)).body.runs[0]!.work).toMatchObject({ level: "normal", ownerLevel: null, change: "now" });
    expect(await level(base, run_.id, { level: "hard" })).toMatchObject({ status: 200, body: { run: { id: run_.id, work: { level: "normal", ownerLevel: "hard", change: "now" } } } });
    world.runs.transition(run_.id, "running");
    expect((await get(base)).body.runs[0]!.work).toMatchObject({ ownerLevel: "hard", change: null });
    expect(await level(base, run_.id, { level: "easy" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("before it starts or after it ends") } });
    world.runs.transition(run_.id, "succeeded", { result: { status: "done" } });
    // Said of any run of the work, it is the work's.
    const redo = world.runs.retryWith(run_.id, { requested: selection, selectionSource: "recovery", routeDecisionId: "d" });
    expect((await level(base, run_.id, { level: "extra_hard" })).body.run.work).toMatchObject({ ownerLevel: "extra_hard", change: "next-time" });
    expect((await get(base)).body.runs.map((item) => [item.id === redo.id, item.work?.ownerLevel])).toEqual([[true, "extra_hard"], [false, "extra_hard"]]);
    expect((await level(base, redo.id, { level: null })).body.run.work).toMatchObject({ ownerLevel: null });
  });

  it("refuses what is no level, a run that is not there, and one no level was decided for", async () => {
    const world = fixture();
    const plain = world.runs.create(run());
    const base = await serve(world);
    for (const body of [{}, { level: "huge" }, { level: 3 }]) expect((await level(base, plain.id, body)).status).toBe(400);
    expect((await level(base, "NOSUCH", { level: "hard" })).status).toBe(404);
    expect(await level(base, plain.id, { level: "hard" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("no level was decided") } });
    expect((await level(await serve(null), plain.id, { level: "hard" })).status).toBe(409);
  });
});
