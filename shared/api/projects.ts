// Contracts for the owner's project routes (P2-17): /api/projects. Typed
// against shared/projects.ts so the two cannot drift.
import { z } from "zod";

import { AREA_RISKS, PROJECT_COMMAND_KINDS, type CheckProposalView, type ComponentPatch, type NewProject, type ProjectFolderDetection, type ProjectView, type ProjectsResponse } from "../projects.ts";
import { route } from "./contract.ts";

const project: z.ZodType<ProjectView> = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  components: z.array(z.object({
    componentId: z.string(),
    gitDirName: z.string(),
    defaultBranch: z.string(),
    integrationBranch: z.string().nullable(),
    commands: z.array(z.object({ kind: z.enum(PROJECT_COMMAND_KINDS), cmd: z.array(z.string()), cwdRel: z.string(), timeoutMs: z.number().optional() })),
    riskAreas: z.array(z.object({ pattern: z.string(), risk: z.enum(AREA_RISKS) })),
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
  status: z.enum(["pending", "approved", "dismissed"]),
  decidedAt: z.number().nullable(),
});
const projects: z.ZodType<ProjectsResponse> = z.object({ projects: z.array(project), workspaceRoot: z.string().nullable(), proposals: z.array(proposal) });
const registered = z.object({ project, projects: z.array(project), workspaceRoot: z.string().nullable(), proposals: z.array(proposal) });

const detection: z.ZodType<ProjectFolderDetection> = z.object({
  folder: z.string(),
  repository: z.object({ root: z.string(), gitDirName: z.string(), branch: z.string().nullable(), hasCommits: z.boolean() }).nullable(),
  registered: z.object({ projectId: z.string(), projectName: z.string(), componentId: z.string() }).nullable(),
});

export const projectRoutes = {
  list: route()("GET", "/api/projects", projects),
  register: route<NewProject>()("POST", "/api/projects", registered),
  editComponent: route<ComponentPatch>()("PATCH", "/api/projects/:projectId/components/:componentId", projects),
  remove: route()("DELETE", "/api/projects/:projectId", projects),
  detect: route<undefined, { folder: string }>()("GET", "/api/projects/detect", detection),
  approveChecks: route()("POST", "/api/projects/check-proposals/:proposalId/approve", projects),
  dismissChecks: route()("POST", "/api/projects/check-proposals/:proposalId/dismiss", projects),
  dismissAllChecks: route<{ proposalIds: string[] }>()("POST", "/api/projects/:projectId/components/:componentId/dismiss-checks", projects),
} as const;
