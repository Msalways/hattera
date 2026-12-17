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

/** A 1:1 code chat's own worktree (ui-plan 8.2 Q2): the per-chat switch
 * "Work in its own worktree", on by default for new chats whose bot works in
 * a registered project. Fixed once the chat has run. */
export interface ChatWorktreeWire {
  /** The bot's folder is a registered project's component. */
  available: boolean;
  on: boolean;
  /** The chat has run: its folder is pinned and the switch is fixed. */
  started: boolean;
  workspace: { id: string; branch: string | null; state: string } | null;
}

const chatWorktree: z.ZodType<ChatWorktreeWire> = z.object({
  available: z.boolean(),
  on: z.boolean(),
  started: z.boolean(),
  workspace: z.object({ id: z.string(), branch: z.string().nullable(), state: z.string() }).nullable(),
});

export const chatWorktreeRoutes = {
  get: route()("GET", "/api/threads/:threadId/worktree", chatWorktree),
  /** Before the chat's first turn only (409 after). */
  set: route<{ on: boolean }>()("PUT", "/api/threads/:threadId/worktree", chatWorktree),
} as const;
