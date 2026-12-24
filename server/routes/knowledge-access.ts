// Memory eval fix M8: the owner's choice of each bot's memory access
// (server/knowledge/bot-access.ts).
//   GET    /api/knowledge/bots/:botId/access   what the bot reads now, its role's default, and the change log
//   PUT    /api/knowledge/bots/:botId/access   {grants: [{audience, scope, mode, sensitive}]}: replaces its access
//   DELETE /api/knowledge/bots/:botId/access   back to its role's default
// Every answer is the access as it is after the change.
//
// The owner's only: an admin session, never a request carrying a bot's turn
// capability, and 409 while knowledge or the routing spine is off.
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import type { BotMemoryAccessResponse } from "../../shared/knowledge.ts";
import { BotAccessError, botMemoryAccess, botMemoryAccessLog, parseGrants, resetBotMemoryAccess, setBotMemoryAccess } from "../knowledge/bot-access.ts";
import { KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KnowledgeAccessDeps {
  /** hattera.db, or null while knowledge is off. */
  knowledge(): { db: DatabaseSync } | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** The role a bot's own conversations run as (its default's recipe), or
   * null when there is no such bot. */
  botRole(botId: string): string | null;
  now?(): number;
}

const PATH = /^\/api\/knowledge\/bots\/([^/]{1,200})\/access$/;
const LOG_SHOWN = 20;

export function createKnowledgeAccessRoutes(deps: KnowledgeAccessDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = PATH.exec(path);
    if (!match || !["GET", "PUT", "DELETE"].includes(method)) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner chooses what a bot's memory may read, with an administrator session." });
    }
    const knowledge = deps.knowledge();
    if (!knowledge) return json(res, 409, { error: KNOWLEDGE_OFF });
    const botId = decodeURIComponent(match[1]!);
    const role = deps.botRole(botId);
    if (role === null) return json(res, 404, { error: "No such bot." });
    const at = deps.now?.() ?? Date.now();
    try {
      if (method === "PUT") {
        const body = (await readBody(req).catch(() => null)) as Record<string, unknown> | null;
        setBotMemoryAccess(knowledge.db, { botId, role, grants: parseGrants(body?.grants), actor: "owner", at });
      } else if (method === "DELETE") {
        resetBotMemoryAccess(knowledge.db, { botId, role, actor: "owner", at });
      }
    } catch (error) {
      if (error instanceof BotAccessError) return json(res, 400, { error: error.message });
      throw error;
    }
    return json(res, 200, { ...botMemoryAccess(knowledge.db, botId, role), log: botMemoryAccessLog(knowledge.db, botId).slice(0, LOG_SHOWN) } satisfies BotMemoryAccessResponse);
  };
}
