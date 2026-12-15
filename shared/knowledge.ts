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
