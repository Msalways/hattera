// GET and PUT /api/approvals/approve-for-me (SV-11): "Approve for me
// everywhere". Admin scope (the path is not a client route in
// server/request-auth.ts). The rules live in server/approve-for-me.ts.
import type { ApproveForMe } from "../approve-for-me.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ApproveForMeRouteDeps {
  approveForMe: ApproveForMe;
  widenRefused(auth: RequestAuth): boolean;
  /** Who is working, named when turning it on is refused. */
  workingBots(): string[];
  /** On a Cloud home, the refusal for anyone but its owner; null elsewhere. */
  cloudRefusal(auth: RequestAuth): string | null;
}

const PATH = "/api/approvals/approve-for-me";

export function createApproveForMeRoutes(deps: ApproveForMeRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json, readBody, req }) => {
    if (path !== PATH) return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only an admin can change how every bot asks for approval." });
    if (method === "GET") return json(res, 200, deps.approveForMe.status());
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
    if (Object.keys(body).some((key) => key !== "on" && key !== "acknowledgeLocalAuto")) return json(res, 400, { error: "unsupported setting" });
    const cloud = deps.cloudRefusal(auth);
    if (cloud) return json(res, 403, { error: cloud });
    const set = deps.approveForMe.set({
      on: (body as Record<string, unknown>).on,
      acknowledgeLocalAuto: (body as Record<string, unknown>).acknowledgeLocalAuto,
      widenRefused: deps.widenRefused(auth),
      workingBots: deps.workingBots(),
    });
    if (!set.ok) {
      const { ok: _ok, status, ...refusal } = set;
      return json(res, status, refusal);
    }
    return json(res, 200, set.status);
  };
}
