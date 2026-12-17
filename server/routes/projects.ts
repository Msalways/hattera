// Owner routes for projects and the path registry (P2-17):
//   GET    /api/projects
//   POST   /api/projects                                   register
//   PATCH  /api/projects/:projectId/components/:componentId edit one component
//   DELETE /api/projects/:projectId
// Every call is the owner's: the session must hold the admin scope (the
// answers carry this machine's folder paths), and a request carrying a bot's
// turn capability is refused whatever scope its loopback origin gives it.
// Projects live in hattera.db, so they answer only while the routing spine
// runs, like the other phase 2 records.
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { createProjectStore, ProjectError, type ProjectStore } from "../workspaces/projects.ts";
import { COMMAND_TIMEOUT_MS, PROJECT_COMMAND_KINDS, type ComponentPatch, type NewProject, type ProjectsResponse } from "../../shared/projects.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ProjectRoutesDeps {
  /** hattera.db, or null while the routing spine is off. */
  hdb(): { db: DatabaseSync } | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** Where this machine's workspaces live (server/workspaces/root.ts),
   * while the routing spine runs. */
  workspaceRoot(): string | null;
}

const SPINE_OFF = "Projects live in hattera.db, which opens with the routing spine. Turn on features.routingSpine in config.json and restart Hattera to use them.";
const OWNER_ONLY = "Only the owner can read and change projects, from Settings or with an administrator session.";
const ROOT = "/api/projects";
const ONE = /^\/api\/projects\/([0-9A-Z]{26})$/;
const COMPONENT = /^\/api\/projects\/([0-9A-Z]{26})\/components\/([a-z][a-z0-9_-]{0,39})$/;

const componentId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, "lower-case letters, digits, - and _, starting with a letter");
// A branch name as git takes it, without a leading dash (never an option).
const branch = z.string().trim().min(1).max(200).regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+(?<![./])$/, "a branch name");
const gitDirName = z.string().regex(/^\.[A-Za-z0-9._-]+$/, "a folder name starting with a dot, such as .git or .pgit").refine((name) => name !== "..", "not ..");
const command = z.strictObject({
  kind: z.enum(PROJECT_COMMAND_KINDS),
  cmd: z.array(z.string().min(1).max(500)).min(1).max(50),
  cwdRel: z.string().max(500).default(""),
  timeoutMs: z.number().int().min(COMMAND_TIMEOUT_MS.min).max(COMMAND_TIMEOUT_MS.max).optional(),
});
const identity = z.strictObject({ name: z.string().trim().min(1).max(200), email: z.string().trim().min(3).max(320).regex(/^[^\s@]+@[^\s@]+$/, "an email address") });
const newProject = z.strictObject({
  name: z.string().trim().min(1).max(120),
  components: z.array(z.strictObject({
    componentId,
    path: z.string().min(1).max(4096),
    gitDirName,
    defaultBranch: branch,
    integrationBranch: branch.nullable().optional(),
    commands: z.array(command).max(20).optional(),
    commitIdentity: identity.nullable().optional(),
  })).min(1).max(20),
});
const componentPatch = z.strictObject({
  path: z.string().min(1).max(4096).optional(),
  gitDirName: gitDirName.optional(),
  defaultBranch: branch.optional(),
  integrationBranch: branch.nullable().optional(),
  commands: z.array(command).max(20).optional(),
  commitIdentity: identity.nullable().optional(),
});

const issues = (error: z.ZodError) => error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");

export function createProjectRoutes(deps: ProjectRoutesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = ONE.exec(path);
    const component = COMPONENT.exec(path);
    if (path !== ROOT && !one && !component) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: OWNER_ONLY });
    const hdb = deps.hdb();
    if (!hdb) return json(res, 409, { error: SPINE_OFF });
    const store: ProjectStore = createProjectStore(hdb);
    const list = (): ProjectsResponse => ({ projects: store.list(), workspaceRoot: deps.workspaceRoot() });
    try {
      if (path === ROOT && method === "GET") return json(res, 200, list());
      if (path === ROOT && method === "POST") {
        const parsed = newProject.safeParse(await readBody(req, 64 * 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: `Send { name, components: [{ componentId, path, gitDirName, defaultBranch, integrationBranch?, commands?, commitIdentity? }] } (${issues(parsed.error)})` });
        const project = await store.register(parsed.data as NewProject);
        return json(res, 201, { project, ...list() });
      }
      if (one && method === "DELETE") {
        store.remove(one[1]!);
        return json(res, 200, list());
      }
      if (component && method === "PATCH") {
        const parsed = componentPatch.safeParse(await readBody(req, 64 * 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: `Send { path?, gitDirName?, defaultBranch?, integrationBranch?, commands?, commitIdentity? } (${issues(parsed.error)})` });
        await store.editComponent(component[1]!, component[2]!, parsed.data as ComponentPatch);
        return json(res, 200, list());
      }
      return json(res, 405, { error: `${method} is not supported on ${path}` });
    } catch (error) {
      if (error instanceof ProjectError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
