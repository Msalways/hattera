// Knowledge review (K-14): the owner's list of proposed facts, entity merges
// and conflicts, and the answers to them (server/routes/knowledge-review.ts).
// Every POST answers the list as it is after the change.
import { z } from "zod";

import { FACT_STATUSES, KNOWLEDGE_TRUST, type KnowledgeReviewResponse } from "../knowledge.ts";
import { route } from "./contract.ts";

const fact = z.object({
  id: z.number(),
  scope: z.string(),
  status: z.enum(FACT_STATUSES),
  sensitivity: z.enum(["normal", "personal", "health", "secret-ref"]),
  statement: z.string(),
  subject: z.string(),
  predicate: z.string(),
  object: z.string(),
  trust: z.enum(KNOWLEDGE_TRUST),
  peer: z.string().optional(),
  sources: z.array(z.object({ episodeId: z.number(), at: z.number(), principal: z.string(), span: z.string() })),
});

export const knowledgeReviewSchema: z.ZodType<KnowledgeReviewResponse> = z.object({
  count: z.number(),
  scopes: z.array(z.object({ scope: z.string(), facts: z.array(fact) })),
  merges: z.array(z.object({
    reviewId: z.number(),
    scope: z.string(),
    entities: z.array(z.object({ id: z.number(), kind: z.string(), name: z.string(), aliases: z.array(z.string()), facts: z.number() })),
  })),
  conflicts: z.array(z.object({ reviewId: z.number(), facts: z.array(fact) })),
});

export const knowledgeRoutes = {
  review: route()("GET", "/api/knowledge/review", knowledgeReviewSchema),
  acceptFact: route()("POST", "/api/knowledge/review/facts/:id/accept", knowledgeReviewSchema),
  rejectFact: route()("POST", "/api/knowledge/review/facts/:id/reject", knowledgeReviewSchema),
  editFact: route<{ statement: string; object?: string }>()("POST", "/api/knowledge/review/facts/:id/edit", knowledgeReviewSchema),
  acceptItem: route<{ into: number } | { keep: number | "both" }>()("POST", "/api/knowledge/review/items/:id/accept", knowledgeReviewSchema),
  rejectItem: route()("POST", "/api/knowledge/review/items/:id/reject", knowledgeReviewSchema),
};
