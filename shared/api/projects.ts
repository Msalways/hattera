// Contracts for the owner's project routes (P2-17): /api/projects. Typed
// against shared/projects.ts so the two cannot drift.
import { z } from "zod";

import { PROJECT_COMMAND_KINDS, type ComponentPatch, type NewProject, type ProjectFolderDetection, type ProjectView, type ProjectsResponse } from "../projects.ts";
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
    commitIdentity: z.object({ name: z.string(), email: z.string() }).nullable(),
    path: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })),
});
const projects: z.ZodType<ProjectsResponse> = z.object({ projects: z.array(project), workspaceRoot: z.string().nullable() });
const registered = z.object({ project, projects: z.array(project), workspaceRoot: z.string().nullable() });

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
} as const;
