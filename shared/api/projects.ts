// Contracts for the owner's project routes (P2-17): /api/projects. Typed
// against shared/projects.ts so the two cannot drift.
import { z } from "zod";

import { AREA_RISKS, PROJECT_COMMAND_KINDS, SETUP_NETWORKS, TRY_OUTCOMES, type CheckProposalView, type CommandTry, type ComponentPatch, type ComponentTry, type ComponentTryResponse, type NewProject, type ProjectFolderDetection, type ProjectView, type SandboxView, type ProjectsResponse } from "../projects.ts";
import { LEFT_OUT_REASONS } from "../check-state.ts";
import { route } from "./contract.ts";

const commandTry: z.ZodType<CommandTry> = z.object({
  outcome: z.enum(TRY_OUTCOMES), at: z.number(), sha: z.string().nullable(), exitCode: z.number().nullable().optional(),
});
const project: z.ZodType<ProjectView> = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  components: z.array(z.object({
    componentId: z.string(),
    gitDirName: z.string(),
    defaultBranch: z.string(),
    integrationBranch: z.string().nullable(),
    commands: z.array(z.object({ kind: z.enum(PROJECT_COMMAND_KINDS), cmd: z.array(z.string()), cwdRel: z.string(), timeoutMs: z.number().optional(),
      gate: z.boolean(), lastTry: commandTry.nullable() })),
    riskAreas: z.array(z.object({ pattern: z.string(), risk: z.enum(AREA_RISKS) })),
    sandbox: z.object({ on: z.boolean(), setupNetwork: z.enum(SETUP_NETWORKS), readable: z.array(z.string()) }),
    commitIdentity: z.object({ name: z.string(), email: z.string() }).nullable(),
    path: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })),
});
const proposal: z.ZodType<CheckProposalView> = z.object({
  id: z.string(),
  projectId: z.string(),
  componentId: z.string(),
  runId: z.string(),
  botId: z.string(),
  commands: z.array(z.object({ kind: z.enum(PROJECT_COMMAND_KINDS), cmd: z.array(z.string()), cwdRel: z.string(), timeoutMs: z.number().optional(), why: z.string() })),
  createdAt: z.number(),
  status: z.enum(["pending", "approved", "dismissed", "covered"]),
  decidedAt: z.number().nullable(),
});
const sandbox: z.ZodType<SandboxView> = z.discriminatedUnion("available", [
  z.object({ available: z.literal(true), openNetwork: z.boolean() }), z.object({ available: z.literal(false), reason: z.string() }),
]);
const projects: z.ZodType<ProjectsResponse> = z.object({ projects: z.array(project), workspaceRoot: z.string().nullable(), proposals: z.array(proposal), sandbox: sandbox.nullable() });
const registered = z.object({ project, projects: z.array(project), workspaceRoot: z.string().nullable(), proposals: z.array(proposal), sandbox: sandbox.nullable() });

const detection: z.ZodType<ProjectFolderDetection> = z.object({
  folder: z.string(),
  repository: z.object({ root: z.string(), gitDirName: z.string(), branch: z.string().nullable(), hasCommits: z.boolean() }).nullable(),
  registered: z.object({ projectId: z.string(), projectName: z.string(), componentId: z.string() }).nullable(),
});

const componentTry: z.ZodType<ComponentTry> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running"), startedAt: z.number() }),
  z.object({
    state: z.literal("finished"), startedAt: z.number(), finishedAt: z.number(), branch: z.string(), sha: z.string(),
    setupFailure: z.string().nullable(), leftFiles: z.array(z.string()), kept: z.string().nullable(),
    commands: z.array(z.object({
      kind: z.enum(PROJECT_COMMAND_KINDS), cmd: z.array(z.string()), cwdRel: z.string(), command: z.string(), outcome: z.enum(TRY_OUTCOMES), exitCode: z.number().nullable(), durationMs: z.number(),
      files: z.array(z.string()).nullable(), filesFrom: z.string().nullable(), skippedFiles: z.array(z.object({ path: z.string(), why: z.enum(LEFT_OUT_REASONS) })),
      leftFiles: z.array(z.string()), movedTo: z.string().nullable(), output: z.array(z.string()),
    })),
  }),
  z.object({ state: z.literal("error"), startedAt: z.number(), finishedAt: z.number(), error: z.string() }),
]);
const tried: z.ZodType<ComponentTryResponse> = z.object({ try: componentTry.nullable(), preparing: z.object({ done: z.number(), files: z.number() }).nullable() });

export const projectRoutes = {
  list: route()("GET", "/api/projects", projects),
  register: route<NewProject>()("POST", "/api/projects", registered),
  editComponent: route<ComponentPatch>()("PATCH", "/api/projects/:projectId/components/:componentId", projects),
  tryCommands: route()("POST", "/api/projects/:projectId/components/:componentId/try", tried),
  commandTry: route()("GET", "/api/projects/:projectId/components/:componentId/try", tried),
  remove: route()("DELETE", "/api/projects/:projectId", projects),
  detect: route<undefined, { folder: string }>()("GET", "/api/projects/detect", detection),
  approveChecks: route()("POST", "/api/projects/check-proposals/:proposalId/approve", projects),
  dismissChecks: route()("POST", "/api/projects/check-proposals/:proposalId/dismiss", projects),
  dismissAllChecks: route<{ proposalIds: string[] }>()("POST", "/api/projects/:projectId/components/:componentId/dismiss-checks", projects),
} as const;
