// /api/routing/rooms/:groupId/threads (1b-01): the owner lists, creates,
// edits, closes and reopens room threads, through the route table over a
// real hattera.db. Refused while task threads are off (409), to a bot's turn
// capability and to a session without the admin scope (403).
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createRoomDiscussions, type DiscussionHost, type RoomDiscussions } from "../routing/discussions.ts";
import { createRoomAsks } from "../routing/room-asks.ts";
import { createRoomThreads, type RoomInfo, type RoomThreadHost, type RoomThreads } from "../routing/room-threads.ts";
import { createRouteDecisionStore } from "../routing/route-decisions.ts";
import { createRoutingRoomThreadsRoutes, TASK_THREADS_OFF } from "./routing-room-threads.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

async function serve(on: boolean, auth: RequestAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth) {
  let records: RoomThreads | null = null;
  let discussions: RoomDiscussions | null = null;
  if (on) {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-threads-route-")), appVersion: "9.9.9" });
    opened.push(hdb);
    discussions = createRoomDiscussions(hdb.db, createRoomAsks(hdb.db, createRouteDecisionStore(hdb)));
    records = createRoomThreads(hdb.db);
  }
  const room: RoomInfo & { tasks: Array<{ threadId: string; title: string }>; shown: string } = {
    id: "room-1", memberIds: ["bot-a"], tasks: [{ threadId: "thread-a", title: "General" }, { threadId: "thread-b", title: "Second" }], shown: "thread-a",
  };
  const working = new Set<string>();
  const lines: string[] = [];
  let next = 0;
  const host: RoomThreadHost = {
    records: () => records,
    room: (groupId) => (groupId === room.id ? room : null),
    roomOfThread: () => room,
    createTask: (_groupId, title) => {
      const task = { threadId: `thread-new-${++next}`, title };
      room.tasks.unshift(task);
      return task;
    },
    removeTask: () => {},
    working: (_groupId, threadId) => working.has(threadId),
    cancelQueued: () => 0,
    postActivity: (threadId, text) => lines.push(`${threadId}: ${text}`),
    changed: () => {},
  };
  const discussionHost: DiscussionHost = { discussions: () => discussions, postOutcome: () => { throw new Error("unused"); }, notifyOwner: () => {} };
  const routes = [createRoutingRoomThreadsRoutes({ host, discussions: discussionHost, fromBot: (req) => req.headers.authorization === "Bearer bot-capability" })];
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
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, room, working, lines, discussions };
}

const call = async (base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(base + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
};
const PATH = "/api/routing/rooms/room-1/threads";
const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes", openQuestions: ["Which formats?"] };

describe("room threads route (1b-01)", () => {
  it("is admin-only by the scope table", () => {
    expect(requiredScope("GET", PATH)).toBe("admin");
    expect(requiredScope("POST", PATH)).toBe("admin");
    expect(requiredScope("PATCH", `${PATH}/thread-a`)).toBe("admin");
    expect(requiredScope("POST", `${PATH}/thread-a/close`)).toBe("admin");
  });

  it("answers 409 with the spine-off style message while task threads are off", async () => {
    const { base } = await serve(false);
    for (const [method, path, body] of [["GET", PATH], ["POST", PATH, { kind: "task", title: "x", card: CARD }], ["PATCH", `${PATH}/thread-a`, { card: CARD }], ["POST", `${PATH}/thread-a/close`, {}]] as const) {
      expect(await call(base, method, path, body)).toEqual({ status: 409, body: { error: TASK_THREADS_OFF } });
    }
  });

  it("lists, creates, edits, closes and reopens", async () => {
    const { base, room, working, lines } = await serve(true);
    expect((await call(base, "GET", PATH)).body.threads.map((thread: any) => [thread.threadId, thread.kind, thread.status, thread.recorded])).toEqual([
      ["thread-a", "overview", "open", false], ["thread-b", "overview", "open", false],
    ]);
    const created = await call(base, "POST", PATH, { kind: "task", title: "Export", card: CARD });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.thread).toMatchObject({ kind: "task", status: "open", title: "Export", card: CARD, cardVersion: 1, createdBy: "owner" });
    expect(room.shown).toBe("thread-a");
    const threadId = created.body.thread.threadId as string;

    const edited = await call(base, "PATCH", `${PATH}/${threadId}`, { card: { ...CARD, openQuestions: [] } });
    expect(edited.body.thread).toMatchObject({ cardVersion: 2, card: { openQuestions: [] } });
    expect(lines).toEqual([`${threadId}: Card updated (version 2)`]);

    working.add(threadId);
    expect(await call(base, "POST", `${PATH}/${threadId}/close`, {})).toMatchObject({ status: 409, body: { error: expect.stringMatching(/stop the turn first/) } });
    working.delete(threadId);
    expect((await call(base, "POST", `${PATH}/${threadId}/close`, { note: "done" })).body.thread).toMatchObject({ status: "closed", closeNote: "done" });
    expect((await call(base, "POST", `${PATH}/${threadId}/reopen`)).body.thread).toMatchObject({ status: "open", cardVersion: 2 });
  });

  it("refuses a task thread with no done check with the field name, and bad requests", async () => {
    const { base, room } = await serve(true);
    expect(await call(base, "POST", PATH, { kind: "task", title: "Export", card: { brief: "x" } })).toEqual({
      status: 400, body: { error: "A task thread needs a done check (card.doneCheck).", field: "card.doneCheck" },
    });
    expect(room.tasks).toHaveLength(2);
    expect((await call(base, "POST", PATH, { kind: "chat", title: "x" })).body.field).toBe("kind");
    expect((await call(base, "POST", PATH, { kind: "task", title: "", card: CARD })).body.field).toBe("title");
    expect((await call(base, "POST", PATH, { kind: "task", title: "x", card: CARD, extra: 1 })).status).toBe(400);
    expect((await call(base, "PATCH", `${PATH}/thread-zz`, { card: CARD })).status).toBe(404);
    expect((await call(base, "GET", "/api/routing/rooms/room-z/threads")).status).toBe(404);
  });

  it("the owner's grant adds 3 rounds to the open discussion with one activity line (1b-05)", async () => {
    const { base, lines, discussions } = await serve(true);
    expect(requiredScope("POST", `${PATH}/thread-a/discussion/grant`)).toBe("admin");
    const threadId = (await call(base, "POST", PATH, { kind: "decision", title: "Formats", card: { brief: "CSV or JSON?" } })).body.thread.threadId as string;
    expect(await call(base, "POST", `${PATH}/${threadId}/discussion/grant`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no open discussion/) } });
    expect(await call(base, "POST", `${PATH}/thread-a/discussion/grant`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/not an overview/) } });
    const opened = discussions!.noteAsk(threadId);
    const granted = await call(base, "POST", `${PATH}/${threadId}/discussion/grant`);
    expect(granted).toEqual({ status: 200, body: { discussion: { discussionId: opened.id, status: "open", roundsUsed: 0, budget: 6 } } });
    expect(lines).toEqual([`${threadId}: Owner granted 3 more discussion rounds (0 of 6 used)`]);
    expect((await call(base, "POST", `${PATH}/${threadId}/discussion/grant`, undefined, { authorization: "Bearer bot-capability" })).status).toBe(403);
  });

  it("refuses a bot and a session without admin", async () => {
    const { base } = await serve(true);
    expect((await call(base, "GET", PATH, undefined, { authorization: "Bearer bot-capability" })).status).toBe(403);
    const client = await serve(true, { kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await call(client.base, "GET", PATH)).status).toBe(403);
  });
});
