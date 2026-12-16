// Owner routes for workspaces and their writer lease (P2-18):
//   GET  /api/workspaces?projectId=           records with their lease
//   POST /api/workspaces/:workspaceId/lease   { action: "take" | "release" }
// Owner only (admin scope; a bot's capability is refused). Live in
// hattera.db, so they answer only while the routing spine runs.
//
// Taking the lease from a run means pausing that run after its current turn,
// and runs cannot be paused yet (`paused_by_human` arrives with P2-07). Until
// then a take while a run holds the lease is refused with that reason rather
// than leave the owner believing the agent has stopped writing.
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { createWorkspaceStore, WorkspaceError, type RunEnded, type WorkspaceStore } from "../workspaces/workspaces.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WorkspaceRoutesDeps {
  /** hattera.db and whether a run has ended, or null while the spine is off. */
  spine(): { hdb: { db: DatabaseSync }; runEnded: RunEnded } | null;
  fromBot(req: IncomingMessage): boolean;
}

const SPINE_OFF = "Workspaces live in hattera.db, which opens with the routing spine. Turn on features.routingSpine in config.json and restart Hattera to use them.";
const OWNER_ONLY = "Only the owner can read workspaces and take or release their lease, from Settings or with an administrator session.";
const LIST = "/api/workspaces";
const LEASE = /^\/api\/workspaces\/([0-9A-Z]{26})\/lease$/;
const leaseAction = z.strictObject({ action: z.enum(["take", "release"]), reason: z.string().trim().max(500).optional() });

export function createWorkspaceRoutes(deps: WorkspaceRoutesDeps): RouteHandler {
  return async ({ req, res, path, url, method, auth, json, readBody }) => {
    const lease = LEASE.exec(path);
    if (!(path === LIST && method === "GET") && !(lease && method === "POST")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: OWNER_ONLY });
    const spine = deps.spine();
    if (!spine) return json(res, 409, { error: SPINE_OFF });
    const store: WorkspaceStore = createWorkspaceStore(spine.hdb, spine.runEnded);
    const view = (projectId?: string) => ({
      workspaces: store.list(projectId ? { projectId } : {}).map((workspace) => ({ ...workspace, lease: store.lease(workspace.id) })),
    });
    try {
      if (!lease) return json(res, 200, view(url.searchParams.get("projectId") ?? undefined));
      const parsed = leaseAction.safeParse(await readBody(req, 8 * 1024).catch(() => undefined));
      if (!parsed.success) return json(res, 400, { error: "Send { action: \"take\" | \"release\", reason? }" });
      const workspaceId = lease[1]!;
      if (parsed.data.action === "take") {
        const current = store.lease(workspaceId);
        if (current && current.holder !== "owner" && !spine.runEnded(current.holder.slice("run:".length))) {
          return json(res, 409, { error: `Run ${current.holder.slice("run:".length)} holds this workspace's lease. Taking it would pause that run, and runs cannot be paused yet; wait for it to finish or stop it.` });
        }
        store.ownerTake(workspaceId, parsed.data.reason);
      } else {
        // A run that gets the lease back is started by the run code that
        // parks it (P2-20); this route only records the hand-back.
        store.ownerRelease(workspaceId, parsed.data.reason);
      }
      return json(res, 200, { workspace: store.get(workspaceId), lease: store.lease(workspaceId) });
    } catch (error) {
      if (error instanceof WorkspaceError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
