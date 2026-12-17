// Contracts for the owner's workspace janitor routes (P2-21):
// /api/workspaces/janitor. The server's janitor (server/workspaces/
// janitor.ts) returns these shapes.
import { z } from "zod";

import { route } from "./contract.ts";

export const JANITOR_CLASSES = ["remove", "stale", "keep", "adoptable", "foreign"] as const;
export type JanitorClassWire = (typeof JANITOR_CLASSES)[number];

export interface JanitorEntryWire {
  workspaceId: string | null;
  projectId: string;
  componentId: string;
  path: string;
  branch: string | null;
  head: string | null;
  class: JanitorClassWire;
  reasons: string[];
}

export interface JanitorReportWire {
  entries: JanitorEntryWire[];
  staleDays: number;
}

const entry: z.ZodType<JanitorEntryWire> = z.object({
  workspaceId: z.string().nullable(),
  projectId: z.string(),
  componentId: z.string(),
  path: z.string(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  class: z.enum(JANITOR_CLASSES),
  reasons: z.array(z.string()),
});
const report: z.ZodType<JanitorReportWire> = z.object({ entries: z.array(entry), staleDays: z.number() });
const applied = z.object({
  applied: z.array(z.object({ workspaceId: z.string(), state: z.string(), reason: z.string().nullable() })),
  report,
});
const adopted = z.object({ workspace: z.object({ id: z.string() }) });

export const janitorRoutes = {
  report: route()("GET", "/api/workspaces/janitor", report),
  apply: route<{ stale?: string[] }>()("POST", "/api/workspaces/janitor/apply", applied),
  adopt: route<{ path: string }>()("POST", "/api/workspaces/janitor/adopt", adopted),
} as const;
