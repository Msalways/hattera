// The Library tab's list (UI-18): the files a conversation saved and shared,
// read on the server from what outlives a reload: the copies kept when a
// file was shared (server/file-snapshots.ts), the recorded file_saved steps
// and the replies' file links. One entry per file, newest first; a file is
// matched by its normalized absolute path or, when that is unknown, by its
// saved copy's id, never by a prefix of a path string.
//
// An entry opens through its copy (POST .../library/:id/file) or through the
// reply that links it (POST .../messages/:m/file): the server checks the same
// grant either way. Neither field set means the bot saved it and never shared
// it, so there is nothing the panel may open.
import { z } from "zod";
import { route } from "./contract.ts";

export interface LibraryEntry {
  /** The file's normalized absolute path, or a stand-in key when unknown. */
  key: string;
  path: string;
  name: string;
  /** Epoch ms it was last saved, shared or copied. */
  at: number;
  /** The bot saved it in a step of its own (not only linked it). */
  saved: boolean;
  /** The copy kept when it was shared; `evicted` when it was removed to free space. */
  snapshot?: { id: string; savedAt: number; bytes: number; evicted: boolean };
  /** The newest reply that links it. */
  link?: { messageId: string; href: string };
}

export interface LibraryResponse {
  files: LibraryEntry[];
}

export const libraryEntrySchema: z.ZodType<LibraryEntry> = z.object({
  key: z.string(),
  path: z.string(),
  name: z.string(),
  at: z.number(),
  saved: z.boolean(),
  snapshot: z.object({ id: z.string(), savedAt: z.number(), bytes: z.number(), evicted: z.boolean() }).optional(),
  link: z.object({ messageId: z.string(), href: z.string() }).optional(),
});

export const libraryRoutes = {
  list: route()("GET", "/api/threads/:threadId/library", z.object({ files: z.array(libraryEntrySchema) })),
} as const;

/** How the file route says which bytes it sent (server/routes/message-files.ts). */
export const FILE_SOURCE_HEADER = "x-hattera-file-source";
export const FILE_SAVED_AT_HEADER = "x-hattera-file-saved-at";
export const FILE_CURRENT_HEADER = "x-hattera-file-current";
