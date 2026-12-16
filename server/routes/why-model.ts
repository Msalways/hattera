// GET /api/threads/:threadId/why-model?bot= (SV-09): the run behind a
// conversation's model. Owner only, like the other routing reads: the session
// must hold the admin scope (the path is not a client route in
// server/request-auth.ts), and a request that carries a bot's turn capability
// is refused. The view is server/why-model.ts.
import type { IncomingMessage } from "node:http";

import type { RequestAuth } from "../request-auth.ts";
import { whyThisModel, type WhyModelInput } from "../why-model.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WhyModelRouteDeps {
  /** What the stores hold for this bot in this thread; null when the thread
   * is not a conversation of that bot. `botId` is the query's, if given. */
  input(threadId: string, botId: string | undefined): WhyModelInput | null;
  fromBot(req: IncomingMessage): boolean;
  /** On a Cloud home, the refusal for anyone but its owner; null elsewhere. */
  cloudRefusal(auth: RequestAuth, threadId: string): string | null;
}

const PATH = /^\/api\/threads\/([\w-]+)\/why-model$/;

export function createWhyModelRoutes(deps: WhyModelRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json }) => {
    const m = path.match(PATH);
    if (!m) return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can read why a conversation runs on its model." });
    }
    const threadId = m[1]!;
    const refusal = deps.cloudRefusal(auth, threadId);
    if (refusal) return json(res, 403, { error: refusal });
    const bot = url.searchParams.get("bot") ?? undefined;
    if (bot !== undefined && !/^[\w-]{1,128}$/.test(bot)) return json(res, 400, { error: "bot must be a bot id" });
    const input = deps.input(threadId, bot);
    if (!input) return json(res, 404, { error: "no such conversation for that bot" });
    return json(res, 200, whyThisModel(input));
  };
}
