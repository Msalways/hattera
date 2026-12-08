// The owner's room thread records (phase 1b, 1b-01):
//   GET   /api/routing/rooms/:groupId/threads                    every thread with its kind, status and card
//   POST  /api/routing/rooms/:groupId/threads                    body { kind, title, card? }: a new thread
//   PATCH /api/routing/rooms/:groupId/threads/:threadId          body { card }: edit the card
//   POST  /api/routing/rooms/:groupId/threads/:threadId/close    body { note? }
//   POST  /api/routing/rooms/:groupId/threads/:threadId/reopen
//   POST  /api/routing/rooms/:groupId/threads/:threadId/discussion/grant   3 more discussion rounds (1b-05)
// Answers only while features.taskThreads is on with the routing spine. Like
// the other routing routes it is the owner's: the session must hold the
// admin scope, and a request that carries a bot's turn capability is refused
// with 403 whatever scope its loopback origin gives it.
//
// A new thread never changes the thread the owner is looking at. The rules
// (kinds, card limits, closing) are server/routing/room-threads.ts's.
import type { IncomingMessage } from "node:http";

import { discussionState, grantRounds, type DiscussionHost } from "../routing/discussions.ts";
import {
  API_FIELDS,
  checkCard,
  checkNote,
  checkTitle,
  closeThread,
  createThread,
  editCard,
  listThreads,
  OWNER_ACTOR,
  parseKind,
  reopenThread,
  RoomThreadError,
  type CardInput,
  type RoomThreadHost,
} from "../routing/room-threads.ts";
import type { RoomThreadsResponse } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingRoomThreadsDeps {
  host: RoomThreadHost;
  /** Discussions in the room's threads (1b-05). */
  discussions: DiscussionHost;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

export const TASK_THREADS_OFF = "Task threads are off. Turn on features.routingSpine and features.taskThreads in config.json and restart Hattera to give room threads a kind and a card.";
const PATH = /^\/api\/routing\/rooms\/([\w-]+)\/threads(?:\/([\w-]+)(?:\/(close|reopen|discussion\/grant))?)?$/;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function only(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).find((key) => !allowed.includes(key));
  if (extra) throw new RoomThreadError(400, `Unknown field ${extra}; send ${allowed.join(", ")}.`, extra);
}

export function createRoutingRoomThreadsRoutes(deps: RoutingRoomThreadsDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = PATH.exec(path);
    if (!match) return PASS;
    const groupId = match[1]!;
    const threadId = match[2];
    const action = match[3];
    const allowed = action ? method === "POST" : threadId ? method === "PATCH" : method === "GET" || method === "POST";
    if (!allowed) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read or change a room's threads here, with an administrator session." });
    }
    const records = deps.host.records();
    if (!records) return json(res, 409, { error: TASK_THREADS_OFF });
    const room = deps.host.room(groupId);
    if (!room) return json(res, 404, { error: `There is no room ${groupId} with threads.` });
    try {
      if (method === "GET") {
        const reply: RoomThreadsResponse = { groupId, threads: listThreads(records, room) };
        return json(res, 200, reply);
      }
      if (action === "discussion/grant") {
        return json(res, 200, { discussion: discussionState(grantRounds(deps.host, deps.discussions, records, room, threadId!)) });
      }
      const body = method === "POST" && action === "reopen" ? {} : record(await readBody(req, 64 * 1024).catch(() => undefined));
      if (!body) throw new RoomThreadError(400, "The body must be a JSON object.");
      if (!threadId) {
        only(body, ["kind", "title", "card"]);
        const kind = parseKind(body.kind);
        const title = checkTitle(body.title);
        const card = checkCard(kind, body.card as CardInput | undefined);
        return json(res, 201, { thread: createThread(deps.host, records, room, { kind, title, card }, OWNER_ACTOR) });
      }
      if (method === "PATCH") {
        only(body, ["card"]);
        if (body.card === undefined) throw new RoomThreadError(400, "Send { card: { brief, doneCheck, openQuestions } }.", "card");
        const card = record(body.card);
        if (!card) throw new RoomThreadError(400, "card must be an object.", "card");
        return json(res, 200, { thread: editCard(deps.host, records, room, threadId, card, OWNER_ACTOR, API_FIELDS) });
      }
      if (action === "close") {
        only(body, ["note"]);
        return json(res, 200, { thread: closeThread(deps.host, records, room, threadId, checkNote(body.note), OWNER_ACTOR) });
      }
      return json(res, 200, { thread: reopenThread(deps.host, records, room, threadId, OWNER_ACTOR) });
    } catch (error) {
      if (error instanceof RoomThreadError) return json(res, error.status, { error: error.message, ...(error.field ? { field: error.field } : {}) });
      throw error;
    }
  };
}
