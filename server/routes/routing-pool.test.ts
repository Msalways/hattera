// The pool's routes by themselves: the draft at any time, starting again from
// it, and that only the owner may. No server.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createPoolStore } from "../routing/pool.ts";
import { knownBy, testAccount } from "../testing/named-accounts.ts";
import { routingRoutes } from "../../shared/api/routing.ts";
import type { LearnedLevel, PoolDraftResponse, PoolPatch, PoolResponse } from "../../shared/routing.ts";
import { createRoutingPoolRoutes } from "./routing-pool.ts";
import { PASS } from "./table.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

function served(learned?: { now(): LearnedLevel[]; undo(what: NonNullable<PoolPatch["undoLearned"]>): void }) {
  const engines = [testAccount("claude", ["claude-opus-5-6", "claude-sonnet-5-6"]), testAccount("grok", ["grok-4.7", "grok-4.6"])];
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pool-route-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const pool = createPoolStore(hdb, Date.now, knownBy(() => engines));
  const route = createRoutingPoolRoutes({ pool: () => pool, describe: async () => engines, fromBot: (req) => req.headers.authorization === "Bearer bot", ...(learned ? { learned } : {}) });
  return async (method: string, path: string, body?: unknown, who: { bot?: boolean; scopes?: string[] } = {}) => {
    const answer = { status: 0, body: undefined as unknown };
    const passed = await route({ method, path, req: { headers: who.bot ? { authorization: "Bearer bot" } : {} }, res: { setHeader: () => undefined }, auth: { scopes: who.scopes ?? ["admin"] },
      json: (_res: unknown, status: number, value: unknown) => Object.assign(answer, { status, body: value }), readBody: async () => body } as never);
    return { ...answer, passed: passed === PASS };
  };
}

describe("the model pool's routes", () => {
  it("answer the draft at any time in the contract's shape, and start again from it", async () => {
    const ask = served();
    const pool = await ask("GET", "/api/routing/pool");
    expect(routingRoutes.pool.response.safeParse(pool.body).success).toBe(true);
    const saved = await ask("PATCH", "/api/routing/pool", { groups: { extra_hard: [{ instanceId: "grok", model: "grok-4.6", variant: "" }], hard: [], normal: [], easy: [], very_easy: [] } });
    expect((saved.body as PoolResponse)).toMatchObject({ groupsBy: "owner", draft: null });
    const { status, body } = await ask("GET", "/api/routing/pool/draft");
    expect([status, routingRoutes.poolDraft.response.safeParse(body).success]).toEqual([200, true]);
    const { version, draft } = body as PoolDraftResponse;
    expect(draft.groups).toMatchObject({ hard: [{ model: "claude-opus-5-6" }], normal: [{ model: "claude-sonnet-5-6" }, { model: "grok-4.7" }, { model: "grok-4.6" }] });
    expect((await ask("PATCH", "/api/routing/pool", { startFromDraft: true, version: version - 1 })).status).toBe(409);
    expect(((await ask("PATCH", "/api/routing/pool", { startFromDraft: true, version })).body as PoolResponse).groups).toEqual(draft.groups);
  });

  it("are the owner's alone, and refuse what is not in the contract", async () => {
    const ask = served();
    for (const who of [{ bot: true }, { scopes: ["client"] }]) {
      expect((await ask("GET", "/api/routing/pool/draft", undefined, who)).status).toBe(403);
      expect((await ask("PATCH", "/api/routing/pool", { startFromDraft: true }, who)).status).toBe(403);
    }
    for (const body of [{ startFromDraft: false }, { keepUpToDate: "no" }, { undoChange: 3 }, { confirmChanges: "all" }]) expect((await ask("PATCH", "/api/routing/pool", body)).status, JSON.stringify(body)).toBe(400);
    expect((await ask("PATCH", "/api/routing/pool", { undoChange: "gone" })).status).toBe(404);
    expect((await ask("POST", "/api/routing/pool/draft")).passed).toBe(true);
  });

  it("show what was learned from results, and let the owner alone take one back", async () => {
    const key = { instanceId: "claude", model: "claude-sonnet-5-6", variant: "" };
    let held: LearnedLevel[] = [{ roleId: "builder", level: "normal", to: "hard", key, misses: 3, of: 4, at: 7 }];
    const undone: unknown[] = [];
    const ask = served({ now: () => held, undo: (what) => { undone.push(what); held = []; } });
    const { body } = await ask("GET", "/api/routing/pool");
    expect(routingRoutes.pool.response.safeParse(body).success).toBe(true);
    expect((body as PoolResponse).learnedLevels).toEqual(held);
    const undoLearned = { roleId: "builder", level: "normal", key };
    for (const who of [{ bot: true }, { scopes: ["client"] }]) expect((await ask("PATCH", "/api/routing/pool", { undoLearned }, who)).status).toBe(403);
    for (const wrong of [{ undoLearned: { ...undoLearned, level: "huge" } }, { undoLearned: { ...undoLearned, key: {} } }, { undoLearned, startFromDraft: true }]) expect((await ask("PATCH", "/api/routing/pool", wrong)).status, JSON.stringify(wrong)).toBe(400);
    expect(undone).toEqual([]);
    const after = await ask("PATCH", "/api/routing/pool", { undoLearned });
    expect([after.status, (after.body as PoolResponse).learnedLevels, undone]).toEqual([200, [], [undoLearned]]);
  });
});
