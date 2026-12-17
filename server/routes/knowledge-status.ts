// GET /api/knowledge/status (K-01): episodes and facts per scope and fact
// status, read-only. POST /api/knowledge/legacy-import (K-02): the owner's
// "re-import" action, which adds v1 memory that is new or changed since the
// last import and answers what it added per scope. While features.knowledge or the routing spine is off it
// answers 200 with state "off" and reads nothing from hattera.db. Like the
// routing routes it is the owner's: the session must hold the admin scope,
// and a request that carries a bot's turn capability is refused with 403.
// POST /api/knowledge/propose-imported (K-05), the owner's too, queues
// extraction jobs over imported memory; 409 while knowledge is off.
import type { IncomingMessage } from "node:http";

import type { KnowledgeJobsStatus, KnowledgeStatusResponse } from "../../shared/knowledge.ts";
import type { LegacyImportReport } from "../knowledge/import-legacy.ts";
import type { KnowledgeStore } from "../knowledge/store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KnowledgeStatusDeps {
  /** The knowledge store, or null while knowledge or the spine is off. */
  store(): KnowledgeStore | null;
  /** The job queue's status (K-03), or null while it does not run. */
  jobs?(): KnowledgeJobsStatus | null;
  /** The owner's "propose facts from imported memory" (K-05): queues jobs
   * over imported episodes; returns how many, or null while it cannot. */
  proposeImported?(): number | null;
  /** Runs the legacy import; null while knowledge or the spine is off. */
  reimport(): LegacyImportReport | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/knowledge/status";
const PROPOSE_IMPORTED_PATH = "/api/knowledge/propose-imported";
const REIMPORT_PATH = "/api/knowledge/legacy-import";
export const KNOWLEDGE_OFF = "Knowledge is off. Turn on features.routingSpine and features.knowledge in config.json and restart Hattera.";

export function createKnowledgeStatusRoutes(deps: KnowledgeStatusDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    if (path === PROPOSE_IMPORTED_PATH && method === "POST") {
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can propose facts from imported memory, with an administrator session." });
      }
      const queued = deps.store() ? deps.proposeImported?.() ?? null : null;
      if (queued === null) return json(res, 409, { error: KNOWLEDGE_OFF });
      return json(res, 200, { queued });
    }
    const status = path === PATH && method === "GET";
    if (!status && !(path === REIMPORT_PATH && method === "POST")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read or import knowledge, with an administrator session." });
    }
    if (!status) {
      const report = deps.reimport();
      return report ? json(res, 200, report) : json(res, 409, { error: KNOWLEDGE_OFF });
    }
    const store = deps.store();
    const queue = store ? deps.jobs?.() ?? null : null;
    const body: KnowledgeStatusResponse = store ? { state: "on", ...store.counts(), ...(queue ? { queue } : {}) } : { state: "off", reason: KNOWLEDGE_OFF };
    return json(res, 200, body);
  };
}
