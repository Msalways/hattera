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

/** GET /api/knowledge/status. "off" while features.knowledge or the routing
 * spine is off; nothing in hattera.db is read then. */
export type KnowledgeStatusResponse =
  | { state: "off"; reason: string }
  | { state: "on"; totals: { episodes: number; facts: Record<FactStatus, number> }; scopes: KnowledgeScopeCounts[] };

export function isKnowledgeScope(value: string): value is KnowledgeScope {
  const colon = value.indexOf(":");
  return colon > 0 && colon < value.length - 1 && (KNOWLEDGE_SCOPE_KINDS as readonly string[]).includes(value.slice(0, colon));
}
