// Owner routes for workspaces and their writer lease (P2-18):
//   GET  /api/workspaces?projectId=           records with their lease
//   POST /api/workspaces/:workspaceId/lease   { action: "take" | "release" }
//   GET  /api/workspaces/janitor              remove, stale, keep, adoptable (P2-21)
//   POST /api/workspaces/janitor/apply        { stale?: [workspaceId] } removes the
//        remove class, and the stale workspaces the owner names; nothing else
//   POST /api/workspaces/janitor/adopt        { path } adopts a listed worktree
// Owner only (admin scope; a bot's capability is refused). Live in
// hattera.db, so they answer only while the routing spine runs.
//
// Taking the lease from a run pauses that run: at once when it is between
// turns, else after its current turn (`paused_by_human`); the answer says
// which. Releasing hands the lease back to the paused run first.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { Janitor } from "../workspaces/janitor.ts";
import type { RunLeases } from "../workspaces/run-leases.ts";
import { WorkspaceError, type WorkspaceStore } from "../workspaces/workspaces.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WorkspaceRoutesDeps {
  /** The spine's workspace store and lease run side, or null while the
   * spine is off. */
  spine(): { workspaces: WorkspaceStore; leases: RunLeases; janitor: Janitor } | null;
  fromBot(req: IncomingMessage): boolean;
}

const SPINE_OFF = "Workspaces live in hattera.db, which opens with the routing spine. Turn on features.routingSpine in config.json and restart Hattera to use them.";
const OWNER_ONLY = "Only the owner can see builders' and chats' own folders and take over or hand back one, from Settings or with an administrator session.";
const LIST = "/api/workspaces";
const LEASE = /^\/api\/workspaces\/([0-9A-Z]{26})\/lease$/;
const leaseAction = z.strictObject({ action: z.enum(["take", "release"]), reason: z.string().trim().max(500).optional() });
const JANITOR = "/api/workspaces/janitor";
const applyBody = z.strictObject({ stale: z.array(z.string().regex(/^[0-9A-Z]{26}$/)).max(500).optional() });
const adoptBody = z.strictObject({ path: z.string().min(1).max(4096) });

export function createWorkspaceRoutes(deps: WorkspaceRoutesDeps): RouteHandler {
  return async ({ req, res, path, url, method, auth, json, readBody }) => {
    const lease = LEASE.exec(path);
    const janitorRoute = (path === JANITOR && method === "GET") || ((path === `${JANITOR}/apply` || path === `${JANITOR}/adopt`) && method === "POST");
    if (!(path === LIST && method === "GET") && !(lease && method === "POST") && !janitorRoute) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: OWNER_ONLY });
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    const store = spine.workspaces;
    const view = (projectId?: string) => ({
      workspaces: store.list(projectId ? { projectId } : {}).map((workspace) => ({ ...workspace, lease: store.lease(workspace.id) })),
    });
    try {
      if (janitorRoute) {
        if (method === "GET") return json(res, 200, await spine.janitor.report());
        const body: unknown = await readBody(req, 64 * 1024).catch(() => undefined);
        if (path === `${JANITOR}/apply`) {
          const parsed = applyBody.safeParse(body ?? {});
          if (!parsed.success) return json(res, 400, { error: "Send { stale?: [workspaceId] }" });
          const applied = await spine.janitor.apply(parsed.data.stale ? { stale: parsed.data.stale } : {});
          return json(res, 200, { applied, report: await spine.janitor.report() });
        }
        const parsed = adoptBody.safeParse(body);
        if (!parsed.success) return json(res, 400, { error: "Send { path }" });
        return json(res, 200, { workspace: await spine.janitor.adopt(parsed.data.path) });
      }
      if (!lease) return json(res, 200, view(url.searchParams.get("projectId") ?? undefined));
      const parsed = leaseAction.safeParse(await readBody(req, 8 * 1024).catch(() => undefined));
      if (!parsed.success) return json(res, 400, { error: "Send { action: \"take\" | \"release\", reason? }" });
      const workspaceId = lease[1]!;
      const outcome = parsed.data.action === "take"
        ? spine.leases.ownerTake(workspaceId, parsed.data.reason)
        : spine.leases.ownerRelease(workspaceId, parsed.data.reason);
      return json(res, 200, { workspace: store.get(workspaceId), lease: store.lease(workspaceId), ...outcome });
    } catch (error) {
      if (error instanceof WorkspaceError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
