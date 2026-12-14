// GET and POST /api/teams/imports/:installId/setup (H-1): what an imported
// package suggested beyond persona (role bindings, skills to switch on,
// working folders), and the admin's one confirmation of all of it. The
// rules are server/import-setup.ts.
//
// Admin only: the path is not a client route (server/request-auth.ts), and
// a request carrying a bot's turn capability is refused whatever scope its
// loopback origin gives it. Confirming widens what bots do unasked (skills
// on, a lead's level), so while any bot works it must prove a person made
// it, as the bot and room level routes do.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { applyImportSetup, ImportSetupError, planImportSetup, type ImportSetupDeps } from "../import-setup.ts";
import type { RequestAuth } from "../request-auth.ts";
import { RoleEditError } from "../routing/roles.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ImportSetupRouteDeps {
  setup(): ImportSetupDeps;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** A widening that cannot prove a person made it while a bot works. */
  widenRefused(auth: RequestAuth): boolean;
}

const PATH = /^\/api\/teams\/imports\/([\w-]{1,64})\/setup$/;
const choices = z.strictObject({
  replaceRoles: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)).max(50).optional(),
  folder: z.string().max(4_096).nullable().optional(),
  leadApproveForMe: z.boolean().optional(),
  acknowledgeLocalAuto: z.boolean().optional(),
});

export function createImportSetupRoutes(deps: ImportSetupRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = PATH.exec(path);
    if (!m || (method !== "GET" && method !== "POST")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only an admin can set up an imported team." });
    }
    const installId = m[1]!;
    if (method === "GET") return json(res, 200, { setup: planImportSetup(deps.setup(), installId) });
    const parsed = choices.safeParse(await readBody(req).catch(() => undefined));
    if (!parsed.success) {
      return json(res, 400, { error: `Send { replaceRoles?, folder?, leadApproveForMe?, acknowledgeLocalAuto? } (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")})` });
    }
    if (deps.widenRefused(auth)) {
      return json(res, 409, { error: "Setting up an imported team while a bot is working needs a person: confirm it in the app." });
    }
    try {
      return json(res, 200, applyImportSetup(deps.setup(), installId, parsed.data));
    } catch (error) {
      if (error instanceof ImportSetupError || error instanceof RoleEditError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
