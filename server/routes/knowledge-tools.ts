// Knowledge K-13: the bot's three knowledge tools (knowledge_search,
// knowledge_get, knowledge_note) as internal routes. The caller's turn
// capability is already checked, so `sender` and `threadId` are the calling
// conversation's; the tools answer in that conversation's session, under
// the audience it started with (server/knowledge/tools.ts).
//   POST /api/internal/knowledge/search  {query}
//   POST /api/internal/knowledge/get     {ref}
//   POST /api/internal/knowledge/note    {text, keep?}
import type { QueryVector } from "../knowledge/retrieve.ts";
import type { KnowledgeTools } from "../knowledge/tools.ts";
import { PASS, type InternalRouteHandler } from "./table.ts";

export interface KnowledgeToolsRouteDeps {
  /** The tools, or null while knowledge (or the switch to it) is off. */
  tools(): KnowledgeTools | null;
  /** K-19: the query's vector while the vector search add-on is on; null
   * (keywords alone) otherwise or when the embedder does not answer. */
  queryVector?(query: string): Promise<QueryVector | null>;
}

const PREFIX = "/api/internal/knowledge/";

export function createKnowledgeToolsRoutes(deps: KnowledgeToolsRouteDeps): InternalRouteHandler {
  return async ({ path, method, res, json, sender, threadId, readBody }) => {
    if (method !== "POST" || !path.startsWith(PREFIX)) return PASS;
    if (sender.memoryEnabled === false) return json(res, 403, { error: "Memory is disabled for this bot." });
    const tools = deps.tools();
    if (!tools) return json(res, 409, { error: "Knowledge is off; use the memory tools you were given." });
    const body = await readBody();
    const tool = path.slice(PREFIX.length);
    const vector = tool === "search" && typeof body?.query === "string" && deps.queryVector ? await deps.queryVector(body.query) : null;
    const result = tool === "search" ? tools.search(sender.id, threadId, body?.query, vector)
      : tool === "get" ? tools.get(sender.id, threadId, body?.ref)
      : tool === "note" ? tools.note(sender.id, threadId, body?.text, body?.keep)
      : null;
    if (!result) return json(res, 404, { error: "no such knowledge tool" });
    return result.ok ? json(res, 200, { text: result.text }) : json(res, result.status, { error: result.error });
  };
}
