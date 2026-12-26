// GET/PATCH /api/routing/roles: role tiers, bot roles, and the lead's
// constant selection with its backup list (P1-11). Answers only while the
// routing spine is on (features.routingSpine).
//
// Changes are the owner's: the session must hold the admin scope, and a
// request that carries a bot's turn capability is a bot, refused with 403
// whatever scope its loopback origin gives it. The router reads the lead's
// selection and never writes it.
//
// GET /api/routing/roles/:roleId/versions lists a role's definition
// versions (P2-16), oldest first; reading it needs no admin scope, like GET
// of the roles.
//
// POST /api/routing/roles/:roleId/bots { botId } binds one bot to a role,
// add-only (reviewer lookup plan 4.3, Needs you's Bind): the row is
// inserted if it is absent and every other binding is kept, in one
// transaction, so a Settings edit open at the same time loses nothing. The
// owner's, like PATCH. A role change wakes the waiting review chains.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { SelectableInstance } from "../default-model-selection.ts";
import type { EngineFacts } from "../routing/delegate.ts";
import { syncedPool } from "./routing-pool.ts";
import type { PoolContext, PoolStore } from "../routing/pool.ts";
import { RoleEditError, type RoleStore } from "../routing/roles.ts";
import { LEVELS, OUTPUT_SCHEMAS, WRITER_CLASSES, type RolesPatch, type RolesResponse } from "../../shared/routing.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RoutingRolesDeps extends PoolContext {
  /** The spine's stores, or null while the spine is off. */
  spine(): { pool: PoolStore; roles: RoleStore } | null;
  /** The registry's describe(), with the person's enabled setting applied. */
  describe(): Promise<readonly SelectableInstance[]>;
  facts(instanceId: string, model: string): EngineFacts | null;
  botExists(botId: string): boolean;
  /** The bots that serve the lead role until the owner binds it. */
  chiefBotIds(): string[];
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const SPINE_OFF = "The routing spine is off. Turn on features.routingSpine in config.json and restart Hattera to use roles.";
const PATH = "/api/routing/roles";
const VERSIONS_PATH = /^\/api\/routing\/roles\/([a-z][a-z0-9_-]{0,39})\/versions$/;
const BIND_PATH = /^\/api\/routing\/roles\/([a-z][a-z0-9_-]{0,39})\/bots$/;

const label = z.string().trim().min(1).max(80);
const tierList = z.array(label).max(12);
const bindBody = z.strictObject({ botId: label });
const selection = z.strictObject({ instanceId: label, model: z.string().trim().min(1).max(200), variant: label.optional(), effort: z.enum(EFFORT_LEVELS).optional() });
// Strict: a role names tiers, never a model, so a model field is refused.
const rolePatch = z.strictObject({
  roleId: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  level: z.enum(LEVELS).nullable().optional(),
  defaultTier: label.optional(),
  writerClass: z.enum(WRITER_CLASSES).optional(),
  mayDelegate: z.boolean().optional(),
  outputSchema: z.enum(OUTPUT_SCHEMAS).optional(),
  allowedTiers: tierList.min(1).optional(),
  highRiskTiers: tierList.optional(),
  diversity: z.array(z.strictObject({ differentFrom: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), level: z.enum(["vendor", "account", "model"]), required: z.boolean() })).max(8).optional(),
  required: z.strictObject({ images: z.boolean().optional(), minContext: z.number().int().positive().optional(), toolScope: z.enum(["native-and-mcp", "mcp"]).optional(), oneShot: z.boolean().optional() }).optional(),
  bots: z.array(label).max(50).optional(),
});
const rolesPatch = z.strictObject({
  roles: z.array(rolePatch).max(50).optional(),
  lead: z.strictObject({ selection: selection.nullable(), backups: z.array(selection).max(8).optional() }).optional(),
});

const USAGE = "Send { roles?: [{ roleId, level?, defaultTier?, writerClass?, mayDelegate?, outputSchema?, allowedTiers?, highRiskTiers?, diversity?, required?, bots? }], lead?: { selection: { instanceId, model, variant?, effort? } | null, backups?: [...] } }. A role names tiers, never a model.";

async function read(deps: RoutingRolesDeps, spine: { pool: PoolStore; roles: RoleStore }): Promise<RolesResponse> {
  const pool = await syncedPool(deps, spine.pool);
  return { tiers: pool.tiers, roles: spine.roles.list({ chiefBotIds: deps.chiefBotIds() }), lead: spine.roles.lead(pool) };
}

export function createRoutingRolesRoutes(deps: RoutingRolesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const versionsOf = method === "GET" ? VERSIONS_PATH.exec(path)?.[1] : undefined;
    if (versionsOf !== undefined) {
      res.setHeader("cache-control", "no-store");
      const spine = deps.spine();
      if (!spine) return json(res, 409, { error: SPINE_OFF });
      const versions = spine.roles.versions(versionsOf);
      if (!versions.length) return json(res, 404, { error: `there is no role ${versionsOf}` });
      return json(res, 200, { roleId: versionsOf, versions });
    }
    const bindTo = method === "POST" ? BIND_PATH.exec(path)?.[1] : undefined;
    if (bindTo !== undefined) {
      res.setHeader("cache-control", "no-store");
      if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
        return json(res, 403, { error: "Only the owner can bind a bot to a role, from Needs you, Settings or with an administrator session." });
      }
      const spine = deps.spine();
      if (!spine) return json(res, 409, { error: SPINE_OFF });
      const parsed = bindBody.safeParse(await readBody(req, 16 * 1024).catch(() => undefined));
      if (!parsed.success) return json(res, 400, { error: "Send { botId }: the bot to bind to this role." });
      try {
        const { added } = spine.roles.bindBot(bindTo, parsed.data.botId, { botExists: deps.botExists });
        return json(res, 200, { roleId: bindTo, botId: parsed.data.botId, added });
      } catch (error) {
        if (error instanceof RoleEditError) return json(res, error.status, { error: error.message, ...(error.needsYes ? { needsYes: error.needsYes } : {}) });
        throw error;
      }
    }
    if (path !== PATH || (method !== "GET" && method !== "PATCH")) return PASS;
    res.setHeader("cache-control", "no-store");
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    if (method === "GET") return json(res, 200, await read(deps, spine));
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can change roles and the lead's selection, from Settings or with an administrator session." });
    }
    const parsed = rolesPatch.safeParse(await readBody(req, 256 * 1024).catch(() => undefined));
    if (!parsed.success) return json(res, 400, { error: `${USAGE} (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")})` });
    const body: RolesPatch = parsed.data;
    const pool = await syncedPool(deps, spine.pool);
    try {
      spine.roles.edit(body, { tiers: pool.tiers, botExists: deps.botExists, pool, facts: deps.facts });
    } catch (error) {
      if (error instanceof RoleEditError) return json(res, error.status, { error: error.message, ...(error.needsYes ? { needsYes: error.needsYes } : {}) });
      throw error;
    }
    return json(res, 200, await read(deps, spine));
  };
}
