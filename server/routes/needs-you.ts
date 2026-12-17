// GET /api/needs-you and PUT /api/needs-you/read (UI-07).
//
// The list is trimmed per caller the way needs_you.changed frames are: the
// owner's session (admin) gets every item whole; any other session only the
// items of bots, threads and rooms it may see, without the owner-only text
// (shared/api/needs-you.ts needsYouForPeer). Read state is the owner's: only
// an admin session may change it (request-auth.ts lists only the GET for a
// client session).
import { NEEDS_YOU_READ, needsYouForPeer, type NeedsYouItem, type NeedsYouRead, type NeedsYouResponse } from "../../shared/api/needs-you.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** At most this many ids per read-state change. */
export const MAX_READ_IDS = 500;

export interface NeedsYouRouteDeps {
  needsYou: {
    list(): NeedsYouItem[];
    setRead(itemIds: readonly string[], read: NeedsYouRead): void;
  };
  visibleFor(auth: RequestAuth): VisibleSet;
}

/** What one caller may see of the list. */
export function needsYouFor(auth: RequestAuth, items: readonly NeedsYouItem[], visible: VisibleSet): NeedsYouItem[] {
  if (auth.scopes.includes("admin")) return [...items];
  return items.flatMap((item) => {
    // A setup item (an engine or a model) is the owner's own setup.
    if (item.botId === undefined || !visible.bot(item.botId)) return [];
    const where = item.where;
    if (where && (!visible.thread(where.threadId) || (where.roomId !== undefined && !visible.group(where.roomId)))) return [];
    return [needsYouForPeer(item)];
  });
}

export function createNeedsYouRoutes(deps: NeedsYouRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path === "/api/needs-you") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const body: NeedsYouResponse = { items: needsYouFor(auth, deps.needsYou.list(), deps.visibleFor(auth)) };
      return json(res, 200, body);
    }
    if (path !== "/api/needs-you/read") return PASS;
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only the owner marks what needs them as seen." });
    const body = await readBody(req);
    const ids: unknown = body?.itemIds;
    const read: unknown = body?.read;
    if (!Array.isArray(ids) || ids.length > MAX_READ_IDS || ids.some((id) => typeof id !== "string")) {
      return json(res, 400, { error: `itemIds must be a list of at most ${MAX_READ_IDS} item ids` });
    }
    if (typeof read !== "string" || !(NEEDS_YOU_READ as readonly string[]).includes(read)) {
      return json(res, 400, { error: `read must be one of ${NEEDS_YOU_READ.join(", ")}` });
    }
    try {
      deps.needsYou.setRead(ids as string[], read as NeedsYouRead);
    } catch (error) {
      return json(res, 500, { error: error instanceof Error ? error.message : "The read state could not be saved." });
    }
    const answer: NeedsYouResponse = { items: deps.needsYou.list() };
    return json(res, 200, answer);
  };
}
