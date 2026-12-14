// The Changes tab's data (SV-04): the thread's kept turns, read from
// GET /api/threads/:t/changes and asked for again when a turn.changes frame
// for the thread arrives (the store keeps those, live-v2.ts).
import { useCallback, useEffect, useRef, useState } from "react";
import { changesRoutes, type ChangesResponse } from "../../shared/api/changes";
import { request } from "@/lib/api";
import { normalizedFilePath } from "@/lib/shared-files";
import { useAppSelector } from "./app-store";

export type ChangesState =
  | { status: "loading" }
  | { status: "ready"; changes: ChangesResponse }
  | { status: "failed" };

export function useThreadChanges(threadId: string) {
  const frames = useAppSelector((state) => state.turnChanges[threadId]);
  const [state, setState] = useState<ChangesState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const id = ++generation.current;
    const controller = new AbortController();
    request(changesRoutes.list, { params: { threadId }, signal: controller.signal })
      .then((changes) => { if (generation.current === id) setState({ status: "ready", changes }); })
      .catch(() => { if (!controller.signal.aborted && generation.current === id) setState({ status: "failed" }); });
    return () => controller.abort();
  }, [threadId, frames, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reload };
}

/** The newest turn that changed the file an edit line names, and that file's
 * path as the turn lists it. The line may spell it absolute or relative to
 * the folder; it matches by normalized path only. */
export function changedFileFor(changes: ChangesResponse, path: string): { turnId: string; path: string } | null {
  const wanted = normalizedFilePath(path);
  const folder = changes.folder ? normalizedFilePath(changes.folder) : null;
  for (const turn of changes.turns) {
    for (const file of turn.files) {
      const relative = normalizedFilePath(file.path);
      if (relative === wanted || (folder && normalizedFilePath(`${folder}/${file.path}`) === wanted)) return { turnId: turn.turnId, path: file.path };
    }
  }
  return null;
}
