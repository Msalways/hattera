// C14: files from the conversation's working folder for the "@" list. The
// server ranks and caps them (shared/api/working-files.ts); this asks once
// typing pauses, and drops an answer the next keystroke made stale.
import { useEffect, useState } from "react";

import { request } from "./api";
import { fuzzyPathScore } from "../../shared/fuzzy-path";
import { workingFilesRoutes, type WorkingFileEntry } from "../../shared/api/working-files";

/** Files the "@" list shows at most. */
export const WORKING_FILES_SHOWN = 20;
const DEBOUNCE_MS = 120;

/** What a file row searches with, or null when the text after "@" cannot be
 * part of a path: a file query stops at the first space, like the tag. */
export function fileQueryOf(mentionQuery: string): string | null {
  return /\s/.test(mentionQuery) ? null : mentionQuery;
}

/** Working-folder files matching `query`, best first; none while `query` is
 * null (the list is closed). Until the answer for a new query lands, the
 * last answer stays, narrowed to the files that still match, so the list
 * does not flicker empty between keystrokes. A failed load (no folder, a
 * session that may not list it) lists none. */
export function useWorkingFiles(threadId: string, query: string | null): WorkingFileEntry[] {
  const [answer, setAnswer] = useState<{ threadId: string; query: string; files: WorkingFileEntry[] } | null>(null);
  useEffect(() => {
    if (!threadId || query === null) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      request(workingFilesRoutes.list, { params: { threadId }, query: { q: query, limit: WORKING_FILES_SHOWN }, signal: controller.signal })
        .then((body) => setAnswer({ threadId, query, files: body.files }))
        .catch(() => { if (!controller.signal.aborted) setAnswer({ threadId, query, files: [] }); });
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [threadId, query]);
  if (query === null || !answer || answer.threadId !== threadId) return [];
  if (answer.query === query) return answer.files;
  return answer.files.filter((file) => fuzzyPathScore(file.path, query) !== null);
}
