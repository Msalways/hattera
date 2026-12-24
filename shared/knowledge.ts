// Knowledge and memory (rnd/knowledge-and-store.md 3.1): the words the server
// and the client share. The store itself is server/knowledge/store.ts.

export const KNOWLEDGE_SCOPE_KINDS = ["personal", "work_prefs", "project", "role", "run", "peer", "legacy"] as const;
export type KnowledgeScopeKind = (typeof KNOWLEDGE_SCOPE_KINDS)[number];
/** `<kind>:<id>`, such as `personal:owner`, `peer:<key>` or `legacy:<botId>`. */
export type KnowledgeScope = `${KnowledgeScopeKind}:${string}`;

export const FACT_STATUSES = ["proposed", "active", "superseded", "retracted", "stale", "orphaned"] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

export const KNOWLEDGE_TRUST = ["owner", "peer", "bot", "external", "system"] as const;
export type KnowledgeTrust = (typeof KNOWLEDGE_TRUST)[number];

export interface KnowledgeScopeCounts {
  scope: string;
  episodes: number;
  facts: Record<FactStatus, number>;
}

export const KNOWLEDGE_JOB_STATUSES = ["queued", "running", "done", "skipped", "failed"] as const;
export type KnowledgeJobStatus = (typeof KNOWLEDGE_JOB_STATUSES)[number];

/** The knowledge job queue (K-03): jobs per status, and the daily cap on
 * paid tokens. Over the cap, queued jobs wait for the next local day. */
export interface KnowledgeJobsStatus {
  jobs: Record<KnowledgeJobStatus, number>;
  dailyTokenCap: number;
  paidTokensToday: number;
  capReached: boolean;
  /** Queued jobs held back for now (the cap, or a retry's wait). */
  waiting: number;
  /** When the first of them may run again; null when none waits. */
  nextRunAt: number | null;
  /** False while nothing does extraction yet: jobs stay queued. */
  extracting: boolean;
}

/** GET /api/knowledge/status. "off" while features.knowledge or the routing
 * spine is off; nothing in hattera.db is read then. */
export type KnowledgeStatusResponse =
  | { state: "off"; reason: string }
  | { state: "on"; totals: { episodes: number; facts: Record<FactStatus, number> }; scopes: KnowledgeScopeCounts[]; queue?: KnowledgeJobsStatus };

export function isKnowledgeScope(value: string): value is KnowledgeScope {
  const colon = value.indexOf(":");
  return colon > 0 && colon < value.length - 1 && (KNOWLEDGE_SCOPE_KINDS as readonly string[]).includes(value.slice(0, colon));
}

/** K-14: one quoted source of a proposed fact. */
export interface ReviewSource {
  episodeId: number;
  /** Epoch ms the words were said. */
  at: number;
  /** Who said it: `owner`, `peer:<key>` or `bot:<id>`. */
  principal: string;
  span: string;
}

export interface ReviewFact {
  id: number;
  scope: string;
  status: FactStatus;
  sensitivity: "normal" | "personal" | "health" | "secret-ref";
  statement: string;
  subject: string;
  predicate: string;
  object: string;
  trust: KnowledgeTrust;
  /** A tailnet peer's scope: what the peer said, shown to the owner only and
   * flagged as the peer's (design question 5). */
  peer?: string;
  sources: ReviewSource[];
}

export interface ReviewMerge {
  reviewId: number;
  scope: string;
  entities: { id: number; kind: string; name: string; aliases: string[]; facts: number }[];
}

export interface ReviewConflict {
  reviewId: number;
  /** [older, newer]. */
  facts: ReviewFact[];
  /** A model decided it right after extraction and it was applied at once:
   * decided, not reviewed yet. Absent: undecided, both facts in use. */
  decided?: "supersede" | "coexist";
}

/** GET /api/knowledge/review: what waits for the owner. */
export interface KnowledgeReviewResponse {
  /** Facts waiting for review plus open merge and conflict items: the badge. */
  count: number;
  /** Facts waiting for review by scope; in a scope, sensitive ones first. A
   * fact `active` here is already in use, not yet reviewed (M4); a
   * `proposed` one (sensitive) waits for the owner before it is used. */
  scopes: { scope: string; facts: ReviewFact[] }[];
  merges: ReviewMerge[];
  conflicts: ReviewConflict[];
}

/** K-15: GET /api/knowledge/search, the owner's own search. */
export interface KnowledgeSearchResponse {
  abstained: boolean;
  /** Each packed line, with the fact (`f:<id>`) or old note (`ep:<id>`) it names. */
  lines: { ref: string | null; text: string }[];
}

/** K-15: GET /api/knowledge/facts/:id/why. */
export interface KnowledgeWhyResponse {
  statement: string;
  /** The owner's own fact: no episode behind it. */
  ownerEdit: boolean;
  sources: ReviewSource[];
}

/** K-15: POST /api/knowledge/privacy-delete. Without `confirm`, what would
 * go and the notice to confirm; with it, what went. */
export interface PrivacyDeleteResponse {
  deleted: boolean;
  facts: number;
  episodes: number;
  /** Says that backups taken earlier still hold the words. */
  notice: string;
}

/** M8: one memory scope granted to a bot. */
export interface BotMemoryGrant {
  /** `owner`: the owner's own conversations; `peer`: one with anyone else in it. */
  audience: "owner" | "peer";
  /** `project:tidepool`, `project:*`, or `project:{project}` (the run's own). */
  scope: string;
  /** `pinned`: also in the always-loaded memory; `searchable`: on demand. */
  mode: "pinned" | "searchable";
  /** The bot may read this scope's health and other sensitive facts. */
  sensitive: boolean;
}

/** M8: GET, PUT and DELETE /api/knowledge/bots/:botId/access. */
export interface BotMemoryAccessResponse {
  botId: string;
  /** The owner set this bot's access; false while the role's default applies. */
  custom: boolean;
  grants: BotMemoryGrant[];
  defaults: BotMemoryGrant[];
  role: string;
  /** The latest changes, newest first. */
  log: { at: number; actor: string; action: "set" | "reset"; before: BotMemoryGrant[]; after: BotMemoryGrant[] }[];
}

/** K-17: the vector search add-on's downloadable components. */
export const EMBEDDING_COMPONENT_KINDS = ["sqlite-vec", "runtime", "model"] as const;
export type EmbeddingComponentKind = (typeof EMBEDDING_COMPONENT_KINDS)[number];

export interface EmbeddingComponentLicence {
  id: string;
  name: string;
  terms: string;
  /** The version shown, recorded when the owner accepts. */
  version: string;
  url: string;
  notice?: string;
}

/** What the turn-on sheet shows before anything is fetched. */
export interface EmbeddingComponentsPlan {
  platform: string;
  /** Every component is pinned and built for this platform. */
  ready: boolean;
  blockers: string[];
  /** Bytes still to fetch. */
  totalBytes: number;
  components: Array<{
    kind: EmbeddingComponentKind;
    title: string;
    version: string;
    bytes: number;
    supported: boolean;
    installed: boolean;
    licences: EmbeddingComponentLicence[];
  }>;
}

export type EmbeddingComponentsJob =
  | { state: "idle" }
  | { state: "downloading"; kind: EmbeddingComponentKind; bytes: number }
  | { state: "done"; at: number }
  | { state: "failed"; kind: EmbeddingComponentKind; error: string };

/** GET /api/knowledge/embeddings/components and the answers to its changes. */
export interface EmbeddingComponentsResponse {
  plan: EmbeddingComponentsPlan;
  job: EmbeddingComponentsJob;
  /** The components a DELETE removed. */
  removed?: EmbeddingComponentKind[];
}

/** Body of POST /api/knowledge/embeddings/components/accept: exactly what
 * the sheet showed. */
export interface EmbeddingComponentsAcceptance {
  totalBytes: number;
  licences: Array<{ id: string; version: string }>;
}

/** K-19: GET /api/knowledge/embeddings, and the answer to turning the
 * vector search add-on on or off. */
export interface EmbeddingsStatusResponse {
  enabled: boolean;
  modelId: string | null;
  /** Facts search can see, and how many of them have a vector. */
  facts: number;
  embedded: number;
  backfilling: boolean;
  index: "vec0" | "brute-force" | null;
  /** Why the index is the slower built-in scan, when it is. */
  notice: string | null;
  embedder: { state: string; reason?: string };
  error: string | null;
  /** Why it cannot be turned on now (unpinned, not downloaded). */
  blockers: string[];
  /** The components an off with deleteComponents removed. */
  removed?: EmbeddingComponentKind[];
}
