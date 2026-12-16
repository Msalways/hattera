// C14: files in a conversation's working folder, for the message box's "@"
// list. The server lists only inside that folder: a query that climbs out of
// it is refused, and a link that points outside it is left out. Ignored
// files (.gitignore, in a git folder) are not offered. Admin scope, like the
// Changes tab: paths in a project folder are the owner's to see.
import { z } from "zod";
import { route } from "./contract.ts";

/** The most files one answer holds; the server ranks before it cuts. */
export const WORKING_FILES_LIMIT = 50;
/** The longest query taken: part of a file path, not a document. */
export const WORKING_FILES_QUERY_MAX = 256;

/** Why a conversation offers no files: it has no single working folder (a
 * room whose members each work in their own, or a session pinned to the
 * engine's default), or its folder is gone from disk. */
export const WORKING_FILES_UNAVAILABLE = ["no_working_folder", "folder_missing"] as const;
export type WorkingFilesUnavailable = (typeof WORKING_FILES_UNAVAILABLE)[number];

export interface WorkingFileEntry {
  /** Relative to the working folder, with "/" between folders. */
  path: string;
  /** The same file as an absolute path: what an attachment carries. */
  absolutePath: string;
  size: number;
}

export interface WorkingFilesResponse {
  folder?: string;
  reason?: WorkingFilesUnavailable;
  /** Best match first. */
  files: WorkingFileEntry[];
  /** More files matched than the answer holds. */
  truncated: boolean;
}

const entry: z.ZodType<WorkingFileEntry> = z.object({ path: z.string(), absolutePath: z.string(), size: z.number() });

export const workingFilesRoutes = {
  list: route<undefined, { q?: string; limit?: number }>()("GET", "/api/threads/:threadId/files", z.object({
    folder: z.string().optional(),
    reason: z.enum(WORKING_FILES_UNAVAILABLE).optional(),
    files: z.array(entry),
    truncated: z.boolean(),
  })),
} as const;
