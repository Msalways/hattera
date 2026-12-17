// The Changes tab (SV-04): per turn, the files a turn changed in the
// thread's project folder, each file's diff, Undo and Redo. Read from the
// folder's shadow snapshot repo (server/checkpoints.ts), so a change a shell
// command made is listed when the snapshot saw it; ignored files
// (dependencies, build output, secrets, media) never are.
import { z } from "zod";
import type { TurnFileChange } from "../wire.ts";
import { turnFileChangeSchema } from "./frames.ts";
import { route } from "./contract.ts";

/** Why a thread has no Changes: no project folder (it works in its own
 * private folder), a folder snapshots never cover (home, Desktop, Documents,
 * Downloads, a filesystem root), or a room. */
export const CHANGES_UNTRACKED = ["no_project_folder", "protected_folder", "room"] as const;
export type ChangesUntracked = (typeof CHANGES_UNTRACKED)[number];

export interface ChangesTurn {
  turnId: string;
  /** Epoch ms the turn settled. */
  at: number;
  files: TurnFileChange[];
  /** Files an Undo put back that no Redo has restored since. When it holds
   * every file, no change of this turn is kept ("Redo all"). */
  undone: string[];
}

export interface ChangesResponse {
  tracked: boolean;
  reason?: ChangesUntracked;
  /** The project folder the paths are relative to. */
  folder?: string;
  /** Newest first. */
  turns: ChangesTurn[];
}

export interface FileDiffResponse {
  path: string;
  diff: string;
  truncated: boolean;
  binary: boolean;
}

/** The Changes stat (UI-08): how much the kept turns changed, without a
 * path or a line of content. What a phone reads of Changes. */
export interface ChangesStatResponse {
  tracked: boolean;
  reason?: ChangesUntracked;
  /** Kept turns that changed something. */
  turns: number;
  /** Distinct files across those turns. */
  files: number;
  added: number;
  removed: number;
}

export interface UndoRequest {
  /** One file; leave out for the whole turn: Undo takes every file still
   * kept, Redo every file undone. */
  path?: string;
}

export interface UndoResponse {
  restored: string[];
}

/** Redo puts back what the turn left, file by file, under the same rules. */
export type RedoRequest = UndoRequest;
export type RedoResponse = UndoResponse;

const turn: z.ZodType<ChangesTurn> = z.object({ turnId: z.string(), at: z.number(), files: z.array(turnFileChangeSchema), undone: z.array(z.string()) });

export const changesRoutes = {
  list: route()("GET", "/api/threads/:threadId/changes", z.object({
    tracked: z.boolean(),
    reason: z.enum(CHANGES_UNTRACKED).optional(),
    folder: z.string().optional(),
    turns: z.array(turn),
  })),
  stat: route()("GET", "/api/threads/:threadId/changes/stat", z.object({
    tracked: z.boolean(),
    reason: z.enum(CHANGES_UNTRACKED).optional(),
    turns: z.number(),
    files: z.number(),
    added: z.number(),
    removed: z.number(),
  }) satisfies z.ZodType<ChangesStatResponse>),
  diff: route<undefined, { path: string }>()("GET", "/api/threads/:threadId/changes/:turnId/diff", z.object({
    path: z.string(), diff: z.string(), truncated: z.boolean(), binary: z.boolean(),
  })),
  undo: route<UndoRequest>()("POST", "/api/threads/:threadId/changes/:turnId/undo", z.object({ restored: z.array(z.string()) })),
  redo: route<RedoRequest>()("POST", "/api/threads/:threadId/changes/:turnId/redo", z.object({ restored: z.array(z.string()) })),
} as const;
