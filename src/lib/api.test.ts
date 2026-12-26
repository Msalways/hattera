// request(): a route contract in, a typed and checked response out. A server
// answer that breaks the contract fails here (and in every test that goes
// through request), which is the point of the contracts (UI-02).
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { route, routePath } from "../../shared/api/contract";
import { routingRoutes } from "../../shared/api/routing";
import type { RunsResponse } from "../../shared/routing";
import { ApiError, ContractError, request } from "./api";

const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
const answer = (status: number, body: unknown) => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
};

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

const RUN: RunsResponse["runs"][number] = {
  id: "run-1", rootRunId: "run-1", parentRunId: null, previousRunId: null, kind: "delegation", botId: "bot-a", roleId: null,
  requested: { instanceId: "engine-1", model: "model-m" }, actualModel: null, actualSource: "unknown", selectionSource: "lead",
  chosenBy: null, routeReason: null, status: "running", waitKind: null, failureClass: null, resultReady: false, delivered: false, markedWrong: null, tokens: null, work: null, createdAt: 1, updatedAt: 2,
};

describe("request", () => {
  it("sends the route's method, encoded path parameters, query and JSON body", async () => {
    answer(200, { threadId: "t 1", overrides: [] });
    await request(routingRoutes.setRoomOverride, { params: { threadId: "t 1", botId: "bot/a" }, body: { selection: { instanceId: "engine-1", model: "model-m" } } });
    answer(200, { runs: [] });
    await request(routingRoutes.runs, { query: { status: "running", limit: 5, bot: undefined } });
    expect(calls).toEqual([
      { url: "/api/routing/rooms/t%201/overrides/bot%2Fa", method: "PUT", body: { selection: { instanceId: "engine-1", model: "model-m" } } },
      { url: "/api/routing/runs?status=running&limit=5", method: "GET", body: undefined },
    ]);
  });

  it("returns the server's answer unchanged when it matches the contract", async () => {
    const body = { runs: [{ ...RUN, extraFromANewerServer: true }] };
    answer(200, body);
    await expect(request(routingRoutes.runs)).resolves.toEqual(body);
  });

  it("fails on a response that breaks the contract, naming the route and the field", async () => {
    answer(200, { runs: [{ ...RUN, status: "finished" }] });
    const failure = await request(routingRoutes.runs).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ContractError);
    expect((failure as ContractError).route).toBe("GET /api/routing/runs");
    expect((failure as ContractError).message).toContain("runs.0.status");
  });

  it("fails when a required field is missing", async () => {
    answer(200, { threadId: "t" });
    await expect(request(routingRoutes.roomOverrides, { params: { threadId: "t" } })).rejects.toBeInstanceOf(ContractError);
  });

  it("raises the server's refusal as ApiError before any contract check", async () => {
    answer(409, { error: "The routing spine is off." });
    const failure = await request(routingRoutes.runs).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, message: "The routing spine is off." });
  });

  it("checks a small contract the same way", async () => {
    const ping = route()("GET", "/api/ping/:id", z.object({ ok: z.literal(true) }));
    answer(200, { ok: false });
    await expect(request(ping, { params: { id: "x" } })).rejects.toBeInstanceOf(ContractError);
  });
});

describe("routePath", () => {
  it("refuses a pattern with a parameter left empty", () => {
    expect(() => routePath("/api/bots/:botId", { botId: "" })).toThrow(":botId");
  });
});
