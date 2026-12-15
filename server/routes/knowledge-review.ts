// K-14: the owner's review of proposed knowledge (server/knowledge/review.ts).
//   GET  /api/knowledge/review                          the list and its count
//   POST /api/knowledge/review/facts/:id/accept|reject  a proposed fact
//   POST /api/knowledge/review/facts/:id/edit           {statement, object?}
//   POST /api/knowledge/review/items/:id/accept         merge {into}, conflict {keep: id | "both"}
//   POST /api/knowledge/review/items/:id/reject         leave the entities apart, or dismiss
// Every answer of a POST is the list as it is after the change. The owner's
// only: an admin session, never a request carrying a bot's turn capability,
// and 409 while knowledge or the routing spine is off.
import type { IncomingMessage } from "node:http";

import type { KnowledgeReviewResponse } from "../../shared/knowledge.ts";
import { createKnowledgeReview, KnowledgeReviewError, reviewList } from "../knowledge/review.ts";
import { KnowledgeStoreError, type KnowledgeStore } from "../knowledge/store.ts";
import type { DatabaseSync } from "node:sqlite";
import { KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KnowledgeReviewDeps {
  /** hattera.db and the knowledge store, or null while knowledge is off. */
  knowledge(): { db: DatabaseSync; store: KnowledgeStore } | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const LIST = "/api/knowledge/review";
const ACTION = /^\/api\/knowledge\/review\/(facts|items)\/([1-9]\d{0,15})\/(accept|reject|edit)$/;

export function createKnowledgeReviewRoutes(deps: KnowledgeReviewDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const action = ACTION.exec(path);
    if (!(path === LIST && method === "GET") && !(action && method === "POST")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner reviews what knowledge proposes, with an administrator session." });
    }
    const knowledge = deps.knowledge();
    if (!knowledge) return json(res, 409, { error: KNOWLEDGE_OFF });
    if (!action) return json(res, 200, reviewList(knowledge.db, "owner") satisfies KnowledgeReviewResponse);

    const [, target, digits, verb] = action as unknown as [string, "facts" | "items", string, "accept" | "reject" | "edit"];
    const id = Number(digits);
    const body = (await readBody(req).catch(() => ({}))) as Record<string, unknown> | null;
    const review = createKnowledgeReview(knowledge.db, knowledge.store);
    try {
      if (target === "facts") {
        if (verb === "accept") review.acceptFact(id);
        else if (verb === "reject") review.rejectFact(id);
        else {
          if (typeof body?.statement !== "string" || (body.object !== undefined && typeof body.object !== "string")) {
            return json(res, 400, { error: "An edit sends {statement, object?} as text." });
          }
          review.editFact(id, { statement: body.statement, ...(typeof body.object === "string" ? { object: body.object } : {}) });
        }
      } else if (verb === "reject") review.rejectItem(id);
      else if (verb === "accept" && typeof body?.into === "number") review.acceptMerge(id, body.into);
      else if (verb === "accept" && (typeof body?.keep === "number" || body?.keep === "both")) review.resolveConflict(id, body.keep);
      else return json(res, 400, { error: "Accept a merge with {into: entityId}, a conflict with {keep: factId} or {keep: \"both\"}." });
    } catch (error) {
      if (error instanceof KnowledgeReviewError) return json(res, error.code === "not_found" ? 404 : 409, { error: error.message });
      if (error instanceof KnowledgeStoreError) return json(res, error.code === "not_found" ? 404 : 409, { error: error.message });
      throw error;
    }
    return json(res, 200, reviewList(knowledge.db, "owner"));
  };
}
