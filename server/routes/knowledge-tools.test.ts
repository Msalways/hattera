// K-13's knowledge tools as an internal route module: the calling bot and
// conversation come from the checked turn capability; off answers 409.
import { describe, expect, it } from "vitest";

import type { KnowledgeTools } from "../knowledge/tools.ts";
import type { BotRecord } from "../store.ts";
import { createKnowledgeToolsRoutes } from "./knowledge-tools.ts";
import { PASS, type InternalRouteContext } from "./table.ts";

function call(tools: KnowledgeTools | null, path: string, body: unknown = {}, method = "POST") {
  const answer: { status?: number; body?: unknown } = {};
  const ctx = {
    path, method, res: {} as InternalRouteContext["res"], sender: { id: "bot-a" } as BotRecord, threadId: "t-1",
    json: ((_res: unknown, status: number, value: unknown) => { answer.status = status; answer.body = value; }) as InternalRouteContext["json"],
    readBody: async () => body, requireActive: () => undefined,
  } satisfies InternalRouteContext;
  return createKnowledgeToolsRoutes({ tools: () => tools })(ctx).then((result) => ({ result, ...answer }));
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
    expect(calls).toEqual([["search", "bot-a", "t-1", "taxes"], ["get", "bot-a", "t-1", "f:9"], ["note", "bot-a", "t-1", "x", true]]);
    expect(await call(tools, "/api/internal/knowledge/other")).toMatchObject({ status: 404 });
    expect(await call(null, "/api/internal/knowledge/search")).toMatchObject({ status: 409 });
    expect((await call(tools, "/api/internal/memory")).result).toBe(PASS);
    expect((await call(tools, "/api/internal/knowledge/search", {}, "GET")).result).toBe(PASS);
  });
});
