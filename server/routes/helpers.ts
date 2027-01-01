// GET /api/threads/:threadId/helpers and POST .../helpers/stop: the Helpers tab
// of the right bar (shared/api/helpers.ts). Client scope, with the same
// conversation rule as its context.
import type { HelperBoard } from "../../shared/helpers.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface HelperRouteDeps {
  exists(threadId: string): boolean;
  /** Why `auth` may not use this conversation, or null. */
  refusal(auth: RequestAuth, threadId: string): string | null;
  boards(threadId: string): HelperBoard[];
  stop(threadId: string): number;
}

const PATH = /^\/api\/threads\/([\w-]+)\/helpers(\/stop)?$/;

export function createHelperRoutes(deps: HelperRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const m = path.match(PATH);
    if (!m) return PASS;
    const threadId = m[1]!, stop = m[2] !== undefined;
    if (method !== (stop ? "POST" : "GET")) return json(res, 405, { error: "method not allowed" });
    if (!deps.exists(threadId)) return json(res, 404, { error: "no such conversation" });
    const refusal = deps.refusal(auth, threadId);
    if (refusal) return json(res, 403, { error: refusal });
    return json(res, 200, stop ? { stopped: deps.stop(threadId) } : { boards: deps.boards(threadId) });
  };
}
