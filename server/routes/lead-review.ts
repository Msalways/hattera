// PATCH /api/groups/:groupId/lead-review and PATCH /api/bots/:botId/lead-review
// (SV-12): the room's switch "Let the lead review risky requests", and a bot's
// switch for its own chats, where the owner's Chief of Staff reviews. Both
// are on unless turned off. Admin scope (neither path is a client route in
// server/request-auth.ts). Turning one off narrows and is always allowed;
// turning one on lets a bot answer for the owner, so while a bot works it
// needs a proven person, as any widening does.
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import type { WireBot, WireGroup } from "../../shared/wire.ts";
import { widenNeedsPerson } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface LeadReviewRouteDeps {
  group(groupId: string): GroupRecord | undefined;
  bot(botId: string): BotRecord | undefined;
  setGroup(groupId: string, on: boolean): GroupRecord | null;
  setBot(botId: string, on: boolean): BotRecord | null;
  publicGroup(group: GroupRecord): WireGroup;
  publicBot(bot: BotRecord): WireBot;
  widenRefused(auth: RequestAuth): boolean;
  /** Who is working, named when a widening is refused. */
  workingBots(): string[];
  /** On a Cloud home, the refusal for anyone but its owner; null elsewhere. */
  cloudRefusal(auth: RequestAuth): string | null;
}

const PATH = /^\/api\/(groups|bots)\/([\w-]+)\/lead-review$/;

export function createLeadReviewRoutes(deps: LeadReviewRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json, readBody, req }) => {
    const m = PATH.exec(path);
    if (!m) return PASS;
    if (method !== "PATCH") return json(res, 405, { error: "method not allowed" });
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only an admin can change who reviews risky requests." });
    const [, kind, id] = m;
    const target = kind === "groups" ? deps.group(id) : deps.bot(id);
    if (!target) return json(res, 404, { error: kind === "groups" ? "no such room" : "no such bot" });
    if (kind === "groups" && (target as GroupRecord).dm) return json(res, 400, { error: "direct-message channels have no lead" });
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "on")) {
      return json(res, 400, { error: "body must be { on: true or false }" });
    }
    const on = (body as Record<string, unknown>).on;
    if (typeof on !== "boolean") return json(res, 400, { error: "on must be true or false" });
    const cloud = deps.cloudRefusal(auth);
    if (cloud) return json(res, 403, { error: cloud });
    if (on && target.leadReview === false && deps.widenRefused(auth)) return json(res, 409, widenNeedsPerson(deps.workingBots()));
    if (kind === "groups") {
      const group = deps.setGroup(id, on);
      return group ? json(res, 200, { group: deps.publicGroup(group) }) : json(res, 404, { error: "no such room" });
    }
    const bot = deps.setBot(id, on);
    return bot ? json(res, 200, { bot: deps.publicBot(bot) }) : json(res, 404, { error: "no such bot" });
  };
}
