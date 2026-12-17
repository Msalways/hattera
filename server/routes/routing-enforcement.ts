// The per-call enforcement checks (model facts, rule 5), for Settings, Model
// routing: GET /api/routing/enforcement lists each engine's fact, POST
// .../:instanceId/check runs the check now ("Check again"), and PUT
// .../:instanceId/override records the owner's word for the engine version
// it runs now (source `owner`). Answers only while the routing spine is on:
// the facts live in hattera.db.
import { EnforcementCheckRefused, type EnforcementChecks } from "../routing/enforcement-checks.ts";
import type { EnforcementOverrideRequest } from "../../shared/routing.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingEnforcementDeps {
  /** Null while the routing spine is off. */
  checks(): EnforcementChecks | null;
}

const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to check engines.";
const ITEM = /^\/api\/routing\/enforcement\/([^/]+)\/(check|override)$/;

function isOverride(value: unknown): value is EnforcementOverrideRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { enforces, ...rest } = value as Record<string, unknown>;
  return !Object.keys(rest).length && (enforces === null || typeof enforces === "boolean");
}

export function createRoutingEnforcementRoutes(deps: RoutingEnforcementDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const item = ITEM.exec(path);
    const list = path === "/api/routing/enforcement" && method === "GET";
    const check = item?.[2] === "check" && method === "POST";
    const override = item?.[2] === "override" && method === "PUT";
    if (!list && !check && !override) return PASS;
    res.setHeader("cache-control", "no-store");
    const checks = deps.checks();
    if (!checks) return json(res, 409, { error: SPINE_OFF });
    if (list) return json(res, 200, await checks.view());
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only this installation's administrator can check engines or vouch for one." });
    const instanceId = decodeURIComponent(item![1]!);
    if (check) {
      try {
        const engine = await checks.check(instanceId);
        return engine ? json(res, 200, { engine }) : json(res, 404, { error: `No running engine ${instanceId}.` });
      } catch (error) {
        if (error instanceof EnforcementCheckRefused) return json(res, 409, { error: error.message });
        throw error;
      }
    }
    const body: unknown = await readBody(req, 4 * 1024).catch(() => undefined);
    if (!isOverride(body)) return json(res, 400, { error: "Send { enforces: true | false | null }." });
    const engine = await checks.setOwner(instanceId, body.enforces);
    return engine ? json(res, 200, { engine }) : json(res, 404, { error: `No engine ${instanceId}.` });
  };
}
