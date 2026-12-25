// Contracts for the owner's workspace janitor routes (P2-21):
// /api/workspaces/janitor. The server's janitor (server/workspaces/
// janitor.ts) returns these shapes.
import { z } from "zod";

import { NO_VERDICTS, type NoVerdict } from "../check-state.ts";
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

/** The Changes tab's branch view (UI-40) of a chat that works in a git
 * workspace: its branch from the default branch, the head commit, every
 * file the branch changed against the merge base (the worktree as it is
 * now, uncommitted and untracked files too), the project checks Hattera ran
 * there (`run_checks` evidence, P2-22) and the component's other worktrees. */
export interface WorkspaceChangesWire {
  workspace: {
    id: string;
    branch: string | null;
    /** The default branch the merge base is taken with. */
    baseBranch: string;
    /** The worktree's HEAD commit when this was read. */
    head: string;
    mergeBase: string;
    purpose: string;
    /** The chat's own worktree (ui-plan 8.2 Q2), not a run's. */
    chatOwn: boolean;
  };
  totals: { files: number; added: number; removed: number };
  files: WorkspaceChangedFileWire[];
  /** The latest run of each project command kind in this workspace. */
  checks: WorkspaceCheckWire[];
  /** The same component's other live worktrees, newest first. */
  others: { id: string; branch: string | null; purpose: string; state: string }[];
}

export interface WorkspaceChangedFileWire {
  path: string;
  status: "added" | "changed" | "deleted";
  /** Null for a binary file. */
  added: number | null;
  removed: number | null;
  binary: boolean;
}

export const CHECK_KINDS = ["build", "test", "lint", "typecheck", "check"] as const;

export interface WorkspaceCheckWire {
  kind: (typeof CHECK_KINDS)[number];
  /** False when the command was not run: no changed file was left for it. */
  ran: boolean;
  /** It ran in the project's sandbox. */
  confined: boolean;
  /** Why its exit code says nothing about the commit, or null. */
  noVerdict: NoVerdict | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The commit the check ran at; null when it was not recorded. */
  sha: string | null;
  at: number;
}

/** Why a chat has no branch view: no git workspace behind its folder, or
 * the routing spine (which keeps workspaces) is off. */
export type WorkspaceChangesAbsent = "no_workspace" | "spine_off";

export interface WorkspaceFileDiffWire {
  path: string;
  diff: string;
  truncated: boolean;
  binary: boolean;
  /** The two ends the diff is between: the merge base and the head the
   * worktree was at (the diff includes what is not committed yet). */
  mergeBase: string;
  head: string;
}

const changedFile: z.ZodType<WorkspaceChangedFileWire> = z.object({
  path: z.string(),
  status: z.enum(["added", "changed", "deleted"]),
  added: z.number().nullable(),
  removed: z.number().nullable(),
  binary: z.boolean(),
});
const check: z.ZodType<WorkspaceCheckWire> = z.object({
  kind: z.enum(CHECK_KINDS),
  exitCode: z.number().nullable(),
  ran: z.boolean(),
  confined: z.boolean(),
  noVerdict: z.enum(NO_VERDICTS).nullable(),
  timedOut: z.boolean(),
  durationMs: z.number(),
  sha: z.string().nullable(),
  at: z.number(),
});
const workspaceChanges = z.union([
  z.object({ absent: z.enum(["no_workspace", "spine_off"]) }),
  z.object({
    workspace: z.object({
      id: z.string(), branch: z.string().nullable(), baseBranch: z.string(), head: z.string(), mergeBase: z.string(), purpose: z.string(), chatOwn: z.boolean(),
    }),
    totals: z.object({ files: z.number(), added: z.number(), removed: z.number() }),
    files: z.array(changedFile),
    checks: z.array(check),
    others: z.array(z.object({ id: z.string(), branch: z.string().nullable(), purpose: z.string(), state: z.string() })),
  }),
]) satisfies z.ZodType<WorkspaceChangesWire | { absent: WorkspaceChangesAbsent }>;

export const workspaceChangesRoutes = {
  get: route()("GET", "/api/threads/:threadId/workspace", workspaceChanges),
  diff: route<undefined, { path: string }>()("GET", "/api/threads/:threadId/workspace/diff", z.object({
    path: z.string(), diff: z.string(), truncated: z.boolean(), binary: z.boolean(), mergeBase: z.string(), head: z.string(),
  }) satisfies z.ZodType<WorkspaceFileDiffWire>),
} as const;
