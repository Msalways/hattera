// The Library tab's list (UI-18), read from the server so it survives a
// reload (GET /api/threads/:t/library), and asked for again when this thread
// saves a file or a reply arrives. A file the bot saved this very moment is
// shown from its live event until the next answer lists it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { libraryRoutes, type LibraryEntry } from "../../shared/api/library";
import type { ToolEvent } from "../../shared/tool-events";
import { request } from "@/lib/api";
import { normalizedFilePath } from "@/lib/shared-files";

export type LibraryStatus = "loading" | "ready" | "failed";

/** The server's entries, plus files live events saved that it does not list
 * yet, newest first. Matched by normalized absolute path, nothing looser. */
export function libraryItems(files: readonly LibraryEntry[], events: readonly ToolEvent[] | undefined): LibraryEntry[] {
  const known = new Set(files.map((file) => normalizedFilePath(file.key)));
  const live: LibraryEntry[] = [];
  for (const event of [...(events ?? [])].reverse()) {
    if (event.type !== "file_saved" || event.status !== "done") continue;
    const key = normalizedFilePath(event.path);
    if (known.has(key)) continue;
    known.add(key);
    live.push({ key, path: key, name: key.split(/[\\/]/).at(-1) || key, at: event.startedAt, saved: true });
  }
  return [...live, ...files].sort((a, b) => b.at - a.at);
}

/** The entry a chat card named: by its copy's id, its normalized path, or
 * the exact link spelling a reply used. */
export function libraryEntryFor(files: readonly LibraryEntry[], focus: { path: string; snapshotId?: string }): LibraryEntry | undefined {
  if (focus.snapshotId) {
    const byCopy = files.find((file) => file.snapshot?.id === focus.snapshotId);
    if (byCopy) return byCopy;
  }
  const wanted = normalizedFilePath(focus.path);
  return files.find((file) => normalizedFilePath(file.key) === wanted || normalizedFilePath(file.path) === wanted)
    ?? files.find((file) => file.link?.href === focus.path);
}

/** What makes the list worth asking for again: a finished save, a new reply. */
function refreshKey(events: readonly ToolEvent[] | undefined, replies: number): string {
  const saves = (events ?? []).filter((event) => event.type === "file_saved" && event.status === "done").length;
  return `${saves}:${replies}`;
}

export function useThreadLibrary(threadId: string, events: readonly ToolEvent[] | undefined, replies: number) {
  const [files, setFiles] = useState<LibraryEntry[]>([]);
  const [status, setStatus] = useState<LibraryStatus>("loading");
  const [attempt, setAttempt] = useState(0);
  const key = refreshKey(events, replies);
  const generation = useRef(0);
  useEffect(() => {
    const id = ++generation.current;
    const controller = new AbortController();
    request(libraryRoutes.list, { params: { threadId }, signal: controller.signal })
      .then((answer) => {
        if (generation.current !== id) return;
        setFiles(answer.files);
        setStatus("ready");
      })
      .catch(() => {
        if (controller.signal.aborted || generation.current !== id) return;
        setStatus("failed");
      });
    return () => controller.abort();
  }, [threadId, key, attempt]);
  const items = useMemo(() => libraryItems(files, events), [files, events]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { items, status, retry };
}
