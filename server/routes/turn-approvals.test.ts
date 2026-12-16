// "Apply all in this turn" and "Skip all" through the route table, on a real
// HTTP server. The transcript and the single-answer path are stand-ins; the
// real-server check is server/turn-approvals.e2e.test.ts.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OptionCardData } from "../../shared/wire.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope } from "../request-auth.ts";
import type { TurnCardMessage } from "../turn-approvals.ts";
import { createTurnApprovalRoutes, type TurnApprovalRouteDeps } from "./turn-approvals.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const edit = (requestId: string, more: Partial<OptionCardData> = {}): OptionCardData => ({
  title: "Approval needed", subtitle: `Edit ${requestId}`, options: ["Allow", "Deny"], requestId, requestType: "permission", tool: "Edit", ...more,
});

function fixture(messages: TurnCardMessage[], overrides: Partial<TurnApprovalRouteDeps> = {}) {
  const answered: Array<[string, string]> = [];
  const deps: TurnApprovalRouteDeps = {
    messagesFor: () => messages,
    refusal: () => null,
    answer: vi.fn(async (_auth, _threadId, requestId, behavior) => {
      answered.push([requestId, behavior]);
      // The single answer settles its card, as answerRequest does.
      const message = messages.find((entry) => entry.card?.requestId === requestId);
      if (message?.card) message.card = { ...message.card, answered: behavior };
      return behavior === "allow" ? "allowed-once" as const : "rejected" as const;
    }),
    ...overrides,
  };
  return { deps, answered };
}

async function post(deps: TurnApprovalRouteDeps, path: string, body: unknown, method: "POST" | "PUT" = "POST") {
  const routes = [createTurnApprovalRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] } as never, json, readBody,
    });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

describe("POST /api/threads/:threadId/answer-turn", () => {
  it("is a client route, like a single answer", () => {
    expect(requiredScope("POST", "/api/threads/t1/answer-turn")).toBe("client");
  });

  it("Apply all answers the three edits the owner saw, not a fourth raised after the click", async () => {
    const messages: TurnCardMessage[] = [
      { id: "m1", turnId: "turn-1", card: edit("r1") },
      { id: "m2", turnId: "turn-1", card: edit("r2") },
      { id: "m3", turnId: "turn-1", card: edit("r3") },
      { id: "m4", turnId: "turn-1", card: edit("r4") },
    ];
    const { deps, answered } = fixture(messages);
    const reply = await post(deps, "/api/threads/t1/answer-turn", { turnId: "turn-1", behavior: "allow", requestIds: ["r1", "r2", "r3"] });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      answered: [
        { requestId: "r1", outcome: "allowed-once" },
        { requestId: "r2", outcome: "allowed-once" },
        { requestId: "r3", outcome: "allowed-once" },
      ],
      skipped: [],
    });
    expect(answered).toEqual([["r1", "allow"], ["r2", "allow"], ["r3", "allow"]]);
    expect(messages[3]!.card!.answered).toBeUndefined();
  });

  it("Skip all denies them, and leaves a command card it was handed alone", async () => {
    const { deps, answered } = fixture([
      { id: "m1", turnId: "turn-1", card: edit("r1") },
      { id: "m2", turnId: "turn-1", card: edit("cmd", { tool: "Bash" }) },
    ]);
    const reply = await post(deps, "/api/threads/t1/answer-turn", { turnId: "turn-1", behavior: "deny", requestIds: ["r1", "cmd"] });
    expect(reply.body).toEqual({ answered: [{ requestId: "r1", outcome: "rejected" }], skipped: [{ requestId: "cmd", reason: "not-edit" }] });
    expect(answered).toEqual([["r1", "deny"]]);
  });

  it("keeps the single answer's rule for who may answer each card", async () => {
    const { deps, answered } = fixture([
      { id: "m1", turnId: "turn-1", card: edit("r1") },
      { id: "m2", turnId: "turn-1", card: edit("r2") },
    ], { refusal: (_auth, _thread, requestId) => (requestId === "r2" ? "Only the person who started this conversation can answer this card." : null) });
    const reply = await post(deps, "/api/threads/t1/answer-turn", { turnId: "turn-1", behavior: "allow", requestIds: ["r1", "r2"] });
    expect(reply.body.skipped).toEqual([{ requestId: "r2", reason: "refused", message: "Only the person who started this conversation can answer this card." }]);
    expect(answered).toEqual([["r1", "allow"]]);
  });

  it("does not answer a card an earlier answer settled", async () => {
    const messages: TurnCardMessage[] = [
      { id: "m1", turnId: "turn-1", card: edit("r1") },
      { id: "m2", turnId: "turn-1", card: edit("r2") },
    ];
    const { deps } = fixture(messages, {
      // Denying the first ends the turn, and the engine drops its other asks.
      answer: vi.fn(async () => {
        messages[0]!.card = { ...messages[0]!.card!, answered: "deny" };
        messages[1]!.card = { ...messages[1]!.card!, answered: "unavailable", dismissed: true };
        return "rejected" as const;
      }),
    });
    const reply = await post(deps, "/api/threads/t1/answer-turn", { turnId: "turn-1", behavior: "deny", requestIds: ["r1", "r2"] });
    expect(reply.body).toEqual({ answered: [{ requestId: "r1", outcome: "rejected" }], skipped: [{ requestId: "r2", reason: "settled" }] });
    expect(deps.answer).toHaveBeenCalledTimes(1);
  });

  it("refuses a malformed body and other methods, and passes other paths on", async () => {
    const { deps } = fixture([]);
    expect((await post(deps, "/api/threads/t1/answer-turn", { turnId: "turn-1", behavior: "answer", requestIds: ["r1"] })).status).toBe(400);
    expect((await post(deps, "/api/threads/t1/answer-turn", {}, "PUT")).status).toBe(405);
    expect((await post(deps, "/api/threads/t1/respond", {})).body).toEqual({ from: "inline routes" });
  });
});
