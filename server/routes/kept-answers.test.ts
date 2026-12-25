// GET /api/kept-answers and DELETE /api/kept-answers/:id: the owner sees each
// lasting yes and removes the ones Hattera holds.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { KeptAnswers } from "../kept-answers.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createKeptAnswersRoutes } from "./kept-answers.ts";
import { PASS } from "./table.ts";

function fixture(admin = true) {
  const kept = new KeptAnswers();
  const engine = kept.forEngine("claude");
  const turn = { threadId: "t1", botId: "scout" };
  engine.keep(turn, { tool: "WebFetch", input: {}, keys: [], summary: "https://example.com" }, { id: "t", scope: { kind: "tool", tool: "WebFetch" }, lasts: "conversation" }, "r1");
  engine.keep({ ...turn, threadId: "gone" }, { tool: "shell", input: {}, keys: [], summary: "ls" }, { id: "a", scope: { kind: "agent", label: "Allow all" }, lasts: "agent" }, "r2", "k");
  const routes = createKeptAnswersRoutes({ kept, titleOf: (_bot, threadId) => (threadId === "t1" ? "Cart fix" : null), canManage: () => admin, agentsMayKeep: () => true });
  const call = async (method: string, path = "/api/kept-answers") => {
    let answer: { status: number; body: any } | undefined;
    const result = await routes({
      req: {} as IncomingMessage, res: { setHeader: () => undefined } as unknown as ServerResponse, url: new URL(`http://localhost${path}`), path, method,
      auth: { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth,
      json: ((_res: ServerResponse, status: number, body: unknown) => { answer = { status, body }; }) as never,
      readBody: (async () => undefined) as never,
    });
    return { result, ...answer! };
  };
  return { kept, call };
}

describe("the kept answers route", () => {
  it("lists each with its words, conversation, time and holder", async () => {
    const { body } = await fixture().call("GET");
    expect(body).toMatchObject({ readable: true, agentsMayKeep: true });
    expect(body.answers).toMatchObject([
      { botId: "scout", conversation: "Cart fix", covers: { kind: "tool", tool: "WebFetch" }, lasts: "conversation", tool: "WebFetch", heldBy: "hattera", givenAt: expect.any(Number), applies: true },
      { conversation: null, covers: { kind: "agent", label: "Allow all" }, heldBy: "agent" },
    ]);
  });

  it("removes one Hattera holds, and says it cannot remove one the agent holds", async () => {
    const { kept, call } = fixture();
    const [ours, agents] = kept.list();
    expect((await call("DELETE", `/api/kept-answers/${ours!.id}`)).body.answers).toHaveLength(1);
    expect((await call("DELETE", `/api/kept-answers/${ours!.id}`)).status).toBe(200);
    expect((await call("DELETE", `/api/kept-answers/${agents!.id}`)).status).toBe(409);
    expect(kept.list()).toHaveLength(1);
  });

  it("is the owner's or an admin's, adds nothing, and leaves other paths alone", async () => {
    expect((await fixture(false).call("GET")).status).toBe(403);
    expect((await fixture().call("POST")).status).toBe(405);
    expect((await fixture().call("GET", "/api/kept")).result).toBe(PASS);
    for (const method of ["GET", "DELETE"]) expect(requiredScope(method, "/api/kept-answers/x")).toBe("admin");
  });
});
