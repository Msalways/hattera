// C14: the message box's "@" list of files. Contract in shared/api/working-files.ts.
//
// GET /api/threads/:t/files?q=&limit=   files in the conversation's working folder
//
// Admin scope (not listed in server/request-auth.ts CLIENT_ALLOW), like the
// Changes tab: paths in a project folder are the owner's to see. A query
// that leaves the folder is refused with code "outside_folder"; links that
// point outside it are never listed (server/working-files.ts).
import { WORKING_FILES_LIMIT, type WorkingFilesResponse } from "../../shared/api/working-files.ts";
import { listWorkingFiles, workingFilesQueryRefusal, type WorkCopyListing } from "../working-files.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WorkingFilesRouteDeps {
  /** The conversation's working folder (null: it has none); undefined when
   * no bot or room owns the thread. */
  workingFolder(threadId: string): string | null | undefined;
  /** How to list the folder when it is a work copy of Hattera's; null for
   * any other folder. */
  workCopy?(folder: string): WorkCopyListing | null;
}

export function createWorkingFilesRoutes(deps: WorkingFilesRouteDeps): RouteHandler {
  return async ({ res, url, path, method, json }) => {
    const m = path.match(/^\/api\/threads\/([\w-]+)\/files$/);
    if (!m || method !== "GET") return PASS;
    const folder = deps.workingFolder(m[1]!);
    if (folder === undefined) return json(res, 404, { error: "no such conversation" });
    const query = url.searchParams.get("q") ?? "";
    const refusal = workingFilesQueryRefusal(query);
    if (refusal) return json(res, 400, { error: refusal, code: "outside_folder" });
    const limitText = url.searchParams.get("limit");
    const limit = limitText === null ? WORKING_FILES_LIMIT : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1) return json(res, 400, { error: "limit must be a whole number above 0" });
    res.setHeader("cache-control", "private, no-store");
    if (folder === null) {
      const answer: WorkingFilesResponse = { reason: "no_working_folder", files: [], truncated: false };
      return json(res, 200, answer);
    }
    // A request the client dropped (the next keystroke) stops its git run.
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", onClose);
    let listing;
    try {
      listing = await listWorkingFiles(folder, query, { limit, signal: abort.signal, workCopy: deps.workCopy?.(folder) ?? null });
    } catch (error) {
      if (abort.signal.aborted) return;
      throw error;
    } finally {
      res.off("close", onClose);
    }
    const answer: WorkingFilesResponse = listing.ok
      ? { folder, files: listing.files, truncated: listing.truncated }
      : { folder, reason: listing.reason, files: [], truncated: false };
    return json(res, 200, answer);
  };
}
