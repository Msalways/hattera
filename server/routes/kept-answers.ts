// GET /api/kept-answers: every lasting yes kept for a tool request, for
// Settings, Always allowed. DELETE /api/kept-answers/:id removes one, and the
// next such request asks again. Nothing here can add or widen one. The same
// people who manage saved commands: the owner on this machine, or an admin.
import type { KeptAnswersResponse } from "../../shared/api/kept-answers.ts";
import type { KeptAnswers } from "../kept-answers.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KeptAnswersRoutesDeps {
  kept: Pick<KeptAnswers, "list" | "remove" | "readable">;
  /** A bot runs on an engine that can keep permissions of its own. */
  agentsMayKeep(): boolean;
  /** The conversation's title, or null when it is gone. */
  titleOf(botId: string | null, threadId: string): string | null;
  canManage(auth: RequestAuth): boolean;
}

export function createKeptAnswersRoutes(deps: KeptAnswersRoutesDeps): RouteHandler {
  const answer = (): KeptAnswersResponse => ({
    readable: deps.kept.readable, agentsMayKeep: deps.agentsMayKeep(),
    answers: deps.kept.list().map(({ id, botId, threadId, covers, lasts, given, heldBy, applies }) => ({
      id, botId, threadId, conversation: deps.titleOf(botId, threadId), covers, lasts,
      tool: given.tool, summary: given.summary, givenAt: given.at, heldBy, applies,
    })),
  });
  return async ({ res, path, method, auth, json }) => {
    const match = /^\/api\/kept-answers(?:\/([\w-]+))?$/.exec(path);
    if (!match) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!deps.canManage(auth)) return json(res, 403, { error: "Only the owner or an admin can manage what is always allowed." });
    const id = match[1];
    if (method === "GET" && !id) return json(res, 200, answer());
    if (method !== "DELETE" || !id) return json(res, 405, { error: `${method} is not supported on ${path}` });
    const kept = deps.kept.list().find((entry) => entry.id === id);
    if (kept?.heldBy === "agent") return json(res, 409, { error: "The agent keeps this permission itself, so Hattera cannot remove it." });
    // already gone (its conversation started over): what was asked for is so
    deps.kept.remove(id);
    return json(res, 200, answer());
  };
}
