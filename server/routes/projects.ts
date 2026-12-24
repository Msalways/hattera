// Owner routes for projects and the path registry (P2-17):
//   GET    /api/projects
//   POST   /api/projects                                   register
//   PATCH  /api/projects/:projectId/components/:componentId edit one component
//   POST   /api/projects/:projectId/components/:componentId/try   run its
//          commands on its default branch ("Try it"); answers at once, and
//          the same path with GET says how it goes and how it ended
//   DELETE /api/projects/:projectId
//   GET    /api/projects/detect?folder=                     the repository a
//          folder is in and whether it is registered, so Settings can offer
//          to register a bot's or a chat's folder
//   POST   /api/projects/check-proposals/:proposalId/approve   add a
//          teammate's proposed check commands to the component
//   POST   /api/projects/check-proposals/:proposalId/dismiss   close it
//   POST   /api/projects/:projectId/components/:componentId/dismiss-checks
//          close the proposals named, those the owner was looking at
// Every call is the owner's: the session must hold the admin scope (the
// answers carry this machine's folder paths), and a request carrying a bot's
// turn capability is refused whatever scope its loopback origin gives it.
// Projects live in hattera.db, so they answer only while the routing spine
// runs, like the other phase 2 records.
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { homedir } from "node:os";

import { validateBotCwd } from "../bot-cwd.ts";
import { componentContaining } from "../workspaces/chat-worktree.ts";
import { detectRepository } from "../workspaces/git.ts";
import { addedPlace } from "../workspaces/readable-places.ts";
import type { Sandbox } from "../workspaces/sandbox.ts";
import type { CommandTries } from "../workspaces/try-commands.ts";
import { createCheckProposals } from "../workspaces/check-proposals.ts";
import { createProjectStore, ProjectError, projectCommandSchema as command, riskAreaSchema as riskArea, type ProjectStore } from "../workspaces/projects.ts";
import { RISK_AREA_LIMITS, SANDBOX_READABLE_LIMITS, SETUP_NETWORKS, type ComponentPatch, type ComponentTryResponse, type NewProject, type ProjectFolderDetection, type ProjectsResponse } from "../../shared/projects.ts";
import { tryOfSaved } from "../workspaces/shown-try.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ProjectRoutesDeps {
  /** Hattera's data folder, which is never opened to a project's commands. */
  dataDir: string;
  /** hattera.db, or null while the routing spine is off. */
  hdb(): { db: DatabaseSync } | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** Where this machine's workspaces live (server/workspaces/root.ts),
   * while the routing spine runs. */
  workspaceRoot(): string | null;
  /** Tries of a component's commands, while the routing spine runs. */
  tries(): CommandTries | null;
  /** What this machine confines commands with, while the routing spine runs. */
  sandbox?(): Sandbox | null;
  /** A component's check commands, or the proposals for them, may have
   * changed: its Needs you item is read again. */
  checksChanged?(): void;
}

const SPINE_OFF = "Projects live in hattera.db, which opens with the routing spine. Turn on features.routingSpine in config.json and restart Hattera to use them.";
const OWNER_ONLY = "Only the owner can read and change projects, from Settings or with an administrator session.";
const ROOT = "/api/projects";
const DETECT = "/api/projects/detect";
const ONE = /^\/api\/projects\/([0-9A-Z]{26})$/;
const COMPONENT = /^\/api\/projects\/([0-9A-Z]{26})\/components\/([a-z][a-z0-9_-]{0,39})$/;
const DISMISS_CHECKS = /^\/api\/projects\/([0-9A-Z]{26})\/components\/([a-z][a-z0-9_-]{0,39})\/dismiss-checks$/;
const TRY = /^\/api\/projects\/([0-9A-Z]{26})\/components\/([a-z][a-z0-9_-]{0,39})\/try$/;
const PROPOSAL = /^\/api\/projects\/check-proposals\/([0-9A-Z]{26})\/(approve|dismiss)$/;

const componentId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, "lower-case letters, digits, - and _, starting with a letter");
// A branch name as git takes it, without a leading dash (never an option).
const branch = z.string().trim().min(1).max(200).regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+(?<![./])$/, "a branch name");
const gitDirName = z.string().regex(/^\.[A-Za-z0-9._-]+$/, "a folder name starting with a dot, such as .git or .pgit").refine((name) => name !== "..", "not ..");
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
    riskAreas: z.array(riskArea).max(RISK_AREA_LIMITS.count).optional(),
    commitIdentity: identity.nullable().optional(),
  })).min(1).max(20),
});
const componentPatch = z.strictObject({
  path: z.string().min(1).max(4096).optional(),
  gitDirName: gitDirName.optional(),
  defaultBranch: branch.optional(),
  integrationBranch: branch.nullable().optional(),
  commands: z.array(command).max(20).optional(),
  riskAreas: z.array(riskArea).max(RISK_AREA_LIMITS.count).optional(),
  sandbox: z.strictObject({ on: z.boolean(), setupNetwork: z.enum(SETUP_NETWORKS),
    readable: z.array(z.string().min(1).max(SANDBOX_READABLE_LIMITS.pathLength)).max(SANDBOX_READABLE_LIMITS.count).optional() }).optional(),
  commitIdentity: identity.nullable().optional(),
});
const dismissChecks = z.strictObject({ proposalIds: z.array(z.string().regex(/^[0-9A-Z]{26}$/, "a proposal's id")).min(1) });

const issues = (error: z.ZodError) => error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");

export function createProjectRoutes(deps: ProjectRoutesDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const one = ONE.exec(path);
    const component = COMPONENT.exec(path);
    const trying = TRY.exec(path);
    const proposal = PROPOSAL.exec(path);
    const dismissed = DISMISS_CHECKS.exec(path);
    if (path !== ROOT && path !== DETECT && !one && !component && !trying && !proposal && !dismissed) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: OWNER_ONLY });
    const hdb = deps.hdb();
    if (!hdb) return json(res, 409, { error: SPINE_OFF });
    const store: ProjectStore = createProjectStore(hdb);
    const proposals = createCheckProposals({ db: hdb.db, projects: store });
    const list = async (): Promise<ProjectsResponse> => ({ projects: store.list(), workspaceRoot: deps.workspaceRoot(), proposals: proposals.pending(), sandbox: await deps.sandbox?.()?.view() ?? null });
    try {
      if (path === ROOT && method === "GET") return json(res, 200, await list());
      if (path === DETECT && method === "GET") {
        const asked = url.searchParams.get("folder");
        const folder = asked ? validateBotCwd(asked) : null;
        if (!folder || !folder.ok || folder.cwd === null) return json(res, 400, { error: `Send ?folder= with an absolute folder on this machine${folder && !folder.ok ? ` (${folder.error})` : ""}` });
        const repository = await detectRepository(folder.cwd);
        const at = componentContaining(store, folder.cwd);
        const answer: ProjectFolderDetection = {
          folder: folder.cwd,
          repository,
          registered: at ? { ...at, projectName: store.get(at.projectId)?.name ?? "" } : null,
        };
        return json(res, 200, answer);
      }
      if (path === ROOT && method === "POST") {
        const parsed = newProject.safeParse(await readBody(req, 64 * 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: `Send { name, components: [{ componentId, path, gitDirName, defaultBranch, integrationBranch?, commands?, riskAreas?, commitIdentity? }] } (${issues(parsed.error)})` });
        const project = await store.register(parsed.data as NewProject);
        return json(res, 201, { project, ...await list() });
      }
      if (one && method === "DELETE") {
        store.remove(one[1]!);
        deps.checksChanged?.();
        return json(res, 200, await list());
      }
      if (component && method === "PATCH") {
        const parsed = componentPatch.safeParse(await readBody(req, 64 * 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: `Send { path?, gitDirName?, defaultBranch?, integrationBranch?, commands?, riskAreas?, sandbox?, commitIdentity? } (${issues(parsed.error)})` });
        const { sandbox } = parsed.data;
        if (sandbox?.readable) {
          const places = sandbox.readable.map((path) => addedPlace(path, homedir(), deps.dataDir));
          const problems = places.flatMap((place) => ("problem" in place ? [place.problem] : []));
          if (problems.length) return json(res, 400, { error: `These folders cannot be opened to the project's commands: ${problems.join("; ")}` });
          sandbox.readable = [...new Set(places.flatMap((place) => ("path" in place ? [place.path] : [])))];
        }
        // Switched on where it cannot work, it would only refuse every run.
        if (sandbox?.on) {
          const has = await deps.sandbox?.()?.view() ?? { available: false as const, reason: "it is not known what this machine has" };
          if (!has.available) return json(res, 409, { error: `This machine has no sandbox to run commands in: ${has.reason}` });
          if (sandbox.setupNetwork === "open" && !has.openNetwork) return json(res, 409, { error: "On this machine a setup with an open network cannot run in the sandbox; choose no network" });
        }
        await store.editComponent(component[1]!, component[2]!, parsed.data as ComponentPatch);
        deps.checksChanged?.();
        return json(res, 200, await list());
      }
      if (trying && (method === "POST" || method === "GET")) {
        const tries = deps.tries();
        if (!tries) return json(res, 409, { error: SPINE_OFF });
        const latest = method === "POST" ? tries.start(trying[1]!, trying[2]!) : tries.latest(trying[1]!, trying[2]!);
        const tried = store.get(trying[1]!)?.components.find((found) => found.componentId === trying[2]);
        const answer: ComponentTryResponse = { try: tryOfSaved(latest, tried?.commands ?? []), preparing: (tried?.path && deps.sandbox?.()?.preparing(tried.path)) || null };
        return json(res, method === "POST" ? 202 : 200, answer);
      }
      if (proposal && method === "POST") {
        if (proposal[2] === "approve") await proposals.approve(proposal[1]!);
        else proposals.dismiss(proposal[1]!);
        deps.checksChanged?.();
        return json(res, 200, await list());
      }
      if (dismissed && method === "POST") {
        const parsed = dismissChecks.safeParse(await readBody(req, 64 * 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: `Send { proposalIds: [...] } (${issues(parsed.error)})` });
        proposals.dismissAll(dismissed[1]!, dismissed[2]!, parsed.data.proposalIds);
        deps.checksChanged?.();
        return json(res, 200, await list());
      }
      return json(res, 405, { error: `${method} is not supported on ${path}` });
    } catch (error) {
      if (error instanceof ProjectError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
