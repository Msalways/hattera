// GET /api/bots/:id/capabilities[?threadId=]: what a bot's next turn really
// gets (browser, This PC, the computer it would claim), from the one server
// rule turns use (server/turn-capabilities.ts), for the Computer panel.
import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotCapabilitiesDeps {
  /** The bot as its conversation sees it; null for no such bot, throws 404 for no such task. */
  previewBot(botId: string, url: URL): BotRecord | null;
  capabilities(bot: BotRecord, threadId?: string): Promise<unknown>;
}

export function createBotCapabilitiesRoutes(deps: BotCapabilitiesDeps): RouteHandler {
  return async ({ path, method, url, res, json }) => {
    const m = /^\/api\/bots\/([\w-]+)\/capabilities$/.exec(path);
    if (!m || method !== "GET") return PASS;
    const bot = deps.previewBot(m[1]!, url);
    if (!bot) return json(res, 404, { error: "no such bot" });
    res.setHeader("cache-control", "private, no-store");
    return json(res, 200, await deps.capabilities(bot, url.searchParams.get("threadId") ?? undefined));
  };
}
