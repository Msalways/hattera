// Contract for message search: GET /api/search.
import { z } from "zod";
import { route } from "./contract.ts";

/** One /api/search hit, resolved to the bot or room that owns it. */
export interface SearchHit {
  botId?: string;
  groupId?: string;
  name: string;
  threadId: string;
  task?: string;
  messageId: string;
  role: string;
  kind: string;
  from?: string;
  at: number;
  snippet: string;
  matchStart: number;
  matchLength: number;
  onActivePath: boolean;
}

/** `q` is the text; `limit` is 1 to 100 (40 when absent); `threadId` keeps
 * the search inside one thread. */
export type SearchQuery = { q: string; limit?: number; threadId?: string };

const hit: z.ZodType<SearchHit> = z.object({
  botId: z.string().optional(),
  groupId: z.string().optional(),
  name: z.string(),
  threadId: z.string(),
  task: z.string().optional(),
  messageId: z.string(),
  role: z.string(),
  kind: z.string(),
  from: z.string().optional(),
  at: z.number(),
  snippet: z.string(),
  matchStart: z.number(),
  matchLength: z.number(),
  onActivePath: z.boolean(),
});

export const searchRoutes = {
  search: route<undefined, SearchQuery>()("GET", "/api/search", z.object({ hits: z.array(hit) })),
} as const;
