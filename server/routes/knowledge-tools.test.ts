// K-13's knowledge tools as an internal route module: the calling bot and
// conversation come from the checked turn capability; off answers 409.
import { describe, expect, it } from "vitest";

import type { QueryVector } from "../knowledge/retrieve.ts";
import type { KnowledgeTools } from "../knowledge/tools.ts";
import type { BotRecord } from "../store.ts";
import { createKnowledgeToolsRoutes } from "./knowledge-tools.ts";
import { PASS, type InternalRouteContext } from "./table.ts";

function call(tools: KnowledgeTools | null, path: string, body: unknown = {}, method = "POST", queryVector?: (query: string) => Promise<QueryVector | null>, bot: Partial<BotRecord> = {}) {
  const answer: { status?: number; body?: unknown } = {};
  const ctx = {
    path, method, req: {} as InternalRouteContext["req"], res: {} as InternalRouteContext["res"], sender: { id: "bot-a", ...bot } as BotRecord, threadId: "t-1",
    json: ((_res: unknown, status: number, value: unknown) => { answer.status = status; answer.body = value; }) as InternalRouteContext["json"],
    readBody: async () => body, readText: async () => JSON.stringify(body), requireActive: () => undefined,
  } satisfies InternalRouteContext;
  return createKnowledgeToolsRoutes({ tools: () => tools, ...(queryVector ? { queryVector } : {}) })(ctx).then((result) => ({ result, ...answer }));
}

const calls: unknown[][] = [];
const tools: KnowledgeTools = {
  search: (...args) => { calls.push(["search", ...args]); return { ok: true, text: "[f:1] found" }; },
  get: (...args) => { calls.push(["get", ...args]); return { ok: false, status: 404, error: "not found" }; },
  note: (...args) => { calls.push(["note", ...args]); return { ok: true, text: "noted" }; },
};

describe("knowledge tool routes (K-13)", () => {
  it("answers each tool in the calling conversation, and refuses while knowledge is off", async () => {
    expect(await call(tools, "/api/internal/knowledge/search", { query: "taxes" })).toMatchObject({ status: 200, body: { text: "[f:1] found" } });
    expect(await call(tools, "/api/internal/knowledge/get", { ref: "f:9" })).toMatchObject({ status: 404, body: { error: "not found" } });
    expect(await call(tools, "/api/internal/knowledge/note", { text: "x", keep: true })).toMatchObject({ status: 200 });
    expect(calls).toEqual([["search", "bot-a", "t-1", "taxes", null], ["get", "bot-a", "t-1", "f:9"], ["note", "bot-a", "t-1", "x", true]]);
    expect(await call(tools, "/api/internal/knowledge/other")).toMatchObject({ status: 404 });
    expect(await call(null, "/api/internal/knowledge/search")).toMatchObject({ status: 409 });
    expect((await call(tools, "/api/internal/memory")).result).toBe(PASS);
    expect((await call(tools, "/api/internal/knowledge/search", {}, "GET")).result).toBe(PASS);
  });

  it("answers a bot only while its Memory is on", async () => {
    calls.length = 0;
    for (const tool of ["search", "get", "note"]) {
      expect(await call(tools, `/api/internal/knowledge/${tool}`, {}, "POST", undefined, { memoryEnabled: false })).toMatchObject({ status: 403, body: { error: "Memory is disabled for this bot." } });
    }
    expect(calls).toEqual([]);
    expect(await call(tools, "/api/internal/knowledge/search", { query: "taxes" }, "POST", undefined, { memoryEnabled: true })).toMatchObject({ status: 200 });
  });

  it("passes the query's vector to search while the vector search add-on gives one (K-19)", async () => {
    calls.length = 0;
    const vector = { modelId: "m" } as unknown as QueryVector;
    const asked: string[] = [];
    await call(tools, "/api/internal/knowledge/search", { query: "taxes" }, "POST", async (query) => { asked.push(query); return vector; });
    await call(tools, "/api/internal/knowledge/get", { ref: "f:9" }, "POST", async (query) => { asked.push(query); return vector; });
    expect(asked).toEqual(["taxes"]);
    expect(calls[0]).toEqual(["search", "bot-a", "t-1", "taxes", vector]);
  });
});
