// The quota thresholds the router applies (P2-06), for Settings, Model
// routing:
//   GET   /api/routing/quota-policy  the thresholds, their version and who set them
//   PATCH /api/routing/quota-policy  body { avoidAbovePercent?, waitWithinMinutes?, leadReservePercent?, version? }
// Answers only while the routing spine is on (the thresholds live in
// hattera.db). Reading is open to any signed-in session, like the other
// routing reads; an edit is the owner's: the session must hold the admin
// scope, and a request that carries a bot's turn capability is refused with
// 403 whatever scope its loopback origin gives it. The router reads the
// thresholds on every headroom check, so an edit applies from its next call.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { QuotaPolicyError, type QuotaLedger, type QuotaPolicyState } from "../routing/quota.ts";
import type { QuotaPolicyPatch, QuotaPolicyView } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingQuotaDeps {
  /** The spine's quota ledger, or null while the spine is off. */
  spine(): { quota: Pick<QuotaLedger, "policyState" | "setPolicy"> } | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/routing/quota-policy";
const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to set the quota thresholds.";
const OWNER_ACTOR = "person";
const USAGE = "Send any of { avoidAbovePercent: 0 to 100, waitWithinMinutes: 0 or more, leadReservePercent: 0 to 100 }, and the version you read to refuse a stale edit.";

const percent = z.number().finite().min(0).max(100);
const patchBody: z.ZodType<QuotaPolicyPatch> = z.strictObject({
  avoidAbovePercent: percent.optional(),
  waitWithinMinutes: z.number().finite().min(0).optional(),
  leadReservePercent: percent.optional(),
  version: z.number().int().min(1).optional(),
}).refine((body) => body.avoidAbovePercent !== undefined || body.waitWithinMinutes !== undefined || body.leadReservePercent !== undefined,
  { message: "name at least one threshold" });

const view = (state: QuotaPolicyState): QuotaPolicyView => ({ ...state.policy, version: state.version, updatedAt: state.updatedAt, updatedBy: state.updatedBy });

export function createRoutingQuotaRoutes(deps: RoutingQuotaDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== PATH || (method !== "GET" && method !== "PATCH")) return PASS;
    res.setHeader("cache-control", "no-store");
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    if (method === "GET") return json(res, 200, view(spine.quota.policyState()));
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can change the quota thresholds, from Settings or with an administrator session." });
    }
    const parsed = patchBody.safeParse(await readBody(req, 16 * 1024).catch(() => undefined));
    if (!parsed.success) return json(res, 400, { error: `${USAGE} (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")})` });
    const { version, ...thresholds } = parsed.data;
    try {
      spine.quota.setPolicy(thresholds, { actor: OWNER_ACTOR, ...(version !== undefined ? { expectedVersion: version } : {}) });
    } catch (error) {
      if (error instanceof QuotaPolicyError) return json(res, error.status, { error: error.message });
      throw error;
    }
    return json(res, 200, view(spine.quota.policyState()));
  };
}
