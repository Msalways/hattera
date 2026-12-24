// Knowledge review (K-14): the owner's list of proposed facts, entity merges
// and conflicts, and the answers to them (server/routes/knowledge-review.ts).
// Every POST answers the list as it is after the change.
import { z } from "zod";

import {
  EMBEDDING_COMPONENT_KINDS, FACT_STATUSES, KNOWLEDGE_TRUST,
  type BotMemoryAccessResponse, type BotMemoryGrant, type EmbeddingComponentsAcceptance, type EmbeddingComponentsResponse, type EmbeddingsStatusResponse, type KnowledgeReviewResponse, type KnowledgeSearchResponse, type KnowledgeWhyResponse, type PrivacyDeleteResponse,
} from "../knowledge.ts";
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
  conflicts: z.array(z.object({ reviewId: z.number(), facts: z.array(fact), decided: z.enum(["supersede", "coexist"]).optional() })),
});

const source = z.object({ episodeId: z.number(), at: z.number(), principal: z.string(), span: z.string() });
const searchSchema: z.ZodType<KnowledgeSearchResponse> = z.object({ abstained: z.boolean(), lines: z.array(z.object({ ref: z.string().nullable(), text: z.string() })) });
const whySchema: z.ZodType<KnowledgeWhyResponse> = z.object({ statement: z.string(), ownerEdit: z.boolean(), sources: z.array(source) });
const deleteSchema: z.ZodType<PrivacyDeleteResponse> = z.object({ deleted: z.boolean(), facts: z.number(), episodes: z.number(), notice: z.string() });
const ok = z.object({ ok: z.literal(true) });

const componentKind = z.enum(EMBEDDING_COMPONENT_KINDS);
const embeddingComponentsSchema: z.ZodType<EmbeddingComponentsResponse> = z.object({
  plan: z.object({
    platform: z.string(),
    ready: z.boolean(),
    blockers: z.array(z.string()),
    totalBytes: z.number(),
    components: z.array(z.object({
      kind: componentKind,
      title: z.string(),
      version: z.string(),
      bytes: z.number(),
      supported: z.boolean(),
      installed: z.boolean(),
      licences: z.array(z.object({ id: z.string(), name: z.string(), terms: z.string(), version: z.string(), url: z.string(), notice: z.string().optional() })),
    })),
  }),
  job: z.discriminatedUnion("state", [
    z.object({ state: z.literal("idle") }),
    z.object({ state: z.literal("downloading"), kind: componentKind, bytes: z.number() }),
    z.object({ state: z.literal("done"), at: z.number() }),
    z.object({ state: z.literal("failed"), kind: componentKind, error: z.string() }),
  ]),
  removed: z.array(componentKind).optional(),
});

const embeddingsStatusSchema: z.ZodType<EmbeddingsStatusResponse> = z.object({
  enabled: z.boolean(),
  modelId: z.string().nullable(),
  facts: z.number(),
  embedded: z.number(),
  backfilling: z.boolean(),
  index: z.enum(["vec0", "brute-force"]).nullable(),
  notice: z.string().nullable(),
  embedder: z.object({ state: z.string(), reason: z.string().optional() }),
  error: z.string().nullable(),
  blockers: z.array(z.string()),
  removed: z.array(componentKind).optional(),
});

const grantSchema: z.ZodType<BotMemoryGrant> = z.object({
  audience: z.enum(["owner", "peer"]), scope: z.string(), mode: z.enum(["pinned", "searchable"]), sensitive: z.boolean(),
});
const botAccessSchema: z.ZodType<BotMemoryAccessResponse> = z.object({
  botId: z.string(),
  custom: z.boolean(),
  grants: z.array(grantSchema),
  defaults: z.array(grantSchema),
  role: z.string(),
  log: z.array(z.object({ at: z.number(), actor: z.string(), action: z.enum(["set", "reset"]), before: z.array(grantSchema), after: z.array(grantSchema) })),
});

export const knowledgeRoutes = {
  // M8: the owner's choice of what each bot's memory may read.
  botAccess: route()("GET", "/api/knowledge/bots/:botId/access", botAccessSchema),
  setBotAccess: route<{ grants: BotMemoryGrant[] }>()("PUT", "/api/knowledge/bots/:botId/access", botAccessSchema),
  resetBotAccess: route()("DELETE", "/api/knowledge/bots/:botId/access", botAccessSchema),
  // K-15: corrections on active knowledge.
  search: route<undefined, { q: string }>()("GET", "/api/knowledge/search", searchSchema),
  why: route()("GET", "/api/knowledge/facts/:id/why", whySchema),
  editActive: route<{ statement: string; object?: string }>()("POST", "/api/knowledge/facts/:id/edit", whySchema.and(z.object({ id: z.number() }))),
  retract: route()("POST", "/api/knowledge/facts/:id/retract", ok),
  unmerge: route()("POST", "/api/knowledge/entities/:id/unmerge", ok),
  privacyDelete: route<{ factIds?: number[]; episodeIds?: number[]; confirm?: boolean }>()("POST", "/api/knowledge/privacy-delete", deleteSchema),
  review: route()("GET", "/api/knowledge/review", knowledgeReviewSchema),
  // K-17: the vector search add-on's components, shown and accepted before any download.
  embeddingComponents: route()("GET", "/api/knowledge/embeddings/components", embeddingComponentsSchema),
  acceptEmbeddingComponents: route<EmbeddingComponentsAcceptance>()("POST", "/api/knowledge/embeddings/components/accept", embeddingComponentsSchema),
  removeEmbeddingComponents: route()("DELETE", "/api/knowledge/embeddings/components", embeddingComponentsSchema),
  // K-19: the add-on's switch and backfill progress.
  embeddings: route()("GET", "/api/knowledge/embeddings", embeddingsStatusSchema),
  turnOnEmbeddings: route()("POST", "/api/knowledge/embeddings/on", embeddingsStatusSchema),
  turnOffEmbeddings: route<{ deleteComponents: boolean }>()("POST", "/api/knowledge/embeddings/off", embeddingsStatusSchema),
  acceptFact: route()("POST", "/api/knowledge/review/facts/:id/accept", knowledgeReviewSchema),
  rejectFact: route()("POST", "/api/knowledge/review/facts/:id/reject", knowledgeReviewSchema),
  editFact: route<{ statement: string; object?: string }>()("POST", "/api/knowledge/review/facts/:id/edit", knowledgeReviewSchema),
  acceptItem: route<{ into: number } | { keep: number | "both" }>()("POST", "/api/knowledge/review/items/:id/accept", knowledgeReviewSchema),
  rejectItem: route()("POST", "/api/knowledge/review/items/:id/reject", knowledgeReviewSchema),
};
