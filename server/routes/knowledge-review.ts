// K-14: the owner's review of proposed knowledge (server/knowledge/review.ts).
//   GET  /api/knowledge/review                          the list and its count
//   POST /api/knowledge/review/facts/:id/accept|reject  a proposed fact
//   POST /api/knowledge/review/facts/:id/edit           {statement, object?}
//   POST /api/knowledge/review/items/:id/accept         merge {into}, conflict {keep: id | "both"}
//   POST /api/knowledge/review/items/:id/reject         leave the entities apart, or dismiss
// Every answer of a POST is the list as it is after the change.
//
// K-15, corrections on active knowledge (server/knowledge/corrections.ts):
//   GET  /api/knowledge/search?q=                 the owner's own search (retrieve, owner 1:1)
//   GET  /api/knowledge/facts/:id/why             the sources and their exact words
//   POST /api/knowledge/facts/:id/edit            {statement, object?}: the owner's fact supersedes it
//   POST /api/knowledge/facts/:id/retract         retracted, never inferred again
//   POST /api/knowledge/entities/:id/unmerge      the entity stands alone again
//   POST /api/knowledge/privacy-delete            {factIds?, episodeIds?, confirm?}: without
//        confirm, what would go and the notice (earlier backups are not reached); with it, done
//
// All of them the owner's only: an admin session, never a request carrying a
// bot's turn capability, and 409 while knowledge or the routing spine is off.
import type { IncomingMessage } from "node:http";

import { readRequestTarget } from "../../shared/request-target.mjs";
import type { KnowledgeReviewResponse, KnowledgeSearchResponse, KnowledgeWhyResponse, PrivacyDeleteResponse } from "../../shared/knowledge.ts";
import { createKnowledgeCorrections, KnowledgeCorrectionError, whyFact } from "../knowledge/corrections.ts";
import { retrieve, type QueryVector } from "../knowledge/retrieve.ts";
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
  /** What waits for review may have changed (the Needs you notice). */
  changed?(): void;
  /** K-19: the query's vector while the vector search add-on is on. */
  queryVector?(query: string): Promise<QueryVector | null>;
  /** K-19: facts deleted for privacy: their vectors leave the index too. */
  forgetVectors?(factIds: readonly number[]): void;
}

const LIST = "/api/knowledge/review";
const SEARCH = "/api/knowledge/search";
const PRIVACY_DELETE = "/api/knowledge/privacy-delete";
const CORRECTION = /^\/api\/knowledge\/(facts|entities)\/([1-9]\d{0,15})\/(why|edit|retract|unmerge)$/;
/** The owner's own search runs as the owner's 1:1 lead would. */
const OWNER_SEARCH = { kind: "session", id: "owner-settings", role: "lead", audience: ["owner"] } as const;
const ids = (value: unknown): number[] | null =>
  value === undefined ? [] : Array.isArray(value) && value.every((id) => Number.isInteger(id) && id > 0) ? value as number[] : null;
const ACTION = /^\/api\/knowledge\/review\/(facts|items)\/([1-9]\d{0,15})\/(accept|reject|edit)$/;

export function createKnowledgeReviewRoutes(deps: KnowledgeReviewDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const action = ACTION.exec(path);
    const correction = CORRECTION.exec(path);
    const corrects = (path === SEARCH && method === "GET") || (path === PRIVACY_DELETE && method === "POST")
      || Boolean(correction && (correction[3] === "why" ? method === "GET" : method === "POST")
        && (correction[1] === "entities") === (correction[3] === "unmerge"));
    if (!(path === LIST && method === "GET") && !(action && method === "POST") && !corrects) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner reviews what knowledge proposes, with an administrator session." });
    }
    const knowledge = deps.knowledge();
    if (!knowledge) return json(res, 409, { error: KNOWLEDGE_OFF });
    if (corrects) return correct(knowledge, correction);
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
    deps.changed?.();
    return json(res, 200, reviewList(knowledge.db, "owner"));

    async function correct(k: { db: DatabaseSync; store: KnowledgeStore }, match: RegExpExecArray | null) {
      try {
        if (path === SEARCH) {
          const query = readRequestTarget(req.url)?.searchParams.get("q") ?? "";
          if (!query.trim()) return json(res, 400, { error: "A search names what to look for: ?q=" });
          const vector = (await deps.queryVector?.(query)) ?? null;
          const slice = retrieve(k.db, { ...OWNER_SEARCH, asOf: Date.now() }, query, "tool", { maxFacts: 20, maxTokens: 4_000 }, vector ? { vector } : {});
          return json(res, 200, { abstained: slice.abstained, lines: slice.lines.map((line) => ({ ref: /^\[((?:f|ep):\d+)\]/.exec(line)?.[1] ?? null, text: line })) } satisfies KnowledgeSearchResponse);
        }
        const corrections = createKnowledgeCorrections(k.db, k.store);
        const body = method === "POST" ? (await readBody(req).catch(() => ({}))) as Record<string, unknown> | null : null;
        if (path === PRIVACY_DELETE) {
          const factIds = ids(body?.factIds), episodeIds = ids(body?.episodeIds);
          if (!factIds || !episodeIds || factIds.length + episodeIds.length === 0) return json(res, 400, { error: "Name what to delete: {factIds: [...], episodeIds: [...]}." });
          if (body?.confirm !== true) return json(res, 200, { deleted: false, ...corrections.previewDelete({ factIds, episodeIds }) } satisfies PrivacyDeleteResponse);
          const report = corrections.privacyDelete({ factIds, episodeIds });
          deps.forgetVectors?.(report.facts);
          deps.changed?.();
          return json(res, 200, { deleted: true, facts: report.facts.length, episodes: report.episodes.length, notice: report.notice } satisfies PrivacyDeleteResponse);
        }
        const id = Number(match![2]);
        switch (match![3]) {
          case "why":
            return json(res, 200, whyFact(k.db, "owner", id) satisfies KnowledgeWhyResponse);
          case "edit": {
            if (typeof body?.statement !== "string" || (body.object !== undefined && typeof body.object !== "string")) {
              return json(res, 400, { error: "An edit sends {statement, object?} as text." });
            }
            const owned = corrections.edit(id, { statement: body.statement, ...(typeof body.object === "string" ? { object: body.object } : {}) });
            return json(res, 200, { id: owned, ...whyFact(k.db, "owner", owned) } satisfies KnowledgeWhyResponse & { id: number });
          }
          case "retract":
            corrections.retract(id);
            deps.changed?.();
            return json(res, 200, { ok: true });
          default:
            corrections.unmerge(id);
            return json(res, 200, { ok: true });
        }
      } catch (error) {
        if (error instanceof KnowledgeCorrectionError) return json(res, error.code === "not_found" ? 404 : 409, { error: error.message });
        if (error instanceof KnowledgeStoreError) return json(res, error.code === "not_found" ? 404 : 409, { error: error.message });
        throw error;
      }
    }
  };
}
