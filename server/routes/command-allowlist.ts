// GET /api/command-allowlist: every bot's saved commands in one list, for
// Settings, Permissions and safety (ui-plan 3.9, "always allowed commands").
// Read only: a rule is removed through its bot's own route
// (DELETE /api/bots/:botId/command-allowlist/:ruleId), and nothing here can
// add one. The same people who manage a bot's commands may read them: the
// owner on this machine, or an admin session.
import type { AllCommandAllowlistResponse, BotCommandAllowlistRule } from "../../shared/command-allowlist.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface CommandAllowlistRoutesDeps {
  /** Each marked when the guard would keep it from answering anything. */
  all(): BotCommandAllowlistRule[];
  readable(): boolean;
  canManage(auth: RequestAuth): boolean;
}

export function createCommandAllowlistRoutes(deps: CommandAllowlistRoutesDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== "/api/command-allowlist") return PASS;
    res.setHeader("cache-control", "no-store");
    if (!deps.canManage(auth)) return json(res, 403, { error: "Only the owner or an admin can read command permissions." });
    if (method !== "GET") return json(res, 405, { error: `${method} is not supported on ${path}` });
    const answer: AllCommandAllowlistResponse = { rules: deps.all(), readable: deps.readable() };
    return json(res, 200, answer);
  };
}
