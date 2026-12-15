// GET /api/knowledge/status (K-01): episodes and facts per scope and fact
// status, read-only. While features.knowledge or the routing spine is off it
// answers 200 with state "off" and reads nothing from hattera.db. Like the
// routing routes it is the owner's: the session must hold the admin scope,
// and a request that carries a bot's turn capability is refused with 403.
import type { IncomingMessage } from "node:http";

import type { KnowledgeStatusResponse } from "../../shared/knowledge.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KnowledgeStatusDeps {
  /** The knowledge store, or null while knowledge or the spine is off. */
  store(): KnowledgeStore | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/knowledge/status";
export const KNOWLEDGE_OFF = "Knowledge is off. Turn on features.routingSpine and features.knowledge in config.json and restart Hattera.";

export function createKnowledgeStatusRoutes(deps: KnowledgeStatusDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    if (path !== PATH || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read the knowledge status, with an administrator session." });
    }
    const store = deps.store();
    const body: KnowledgeStatusResponse = store ? { state: "on", ...store.counts() } : { state: "off", reason: KNOWLEDGE_OFF };
    return json(res, 200, body);
  };
}
