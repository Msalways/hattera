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

/** Null: no bot chat on screen (a room, another view); nothing is asked.
 * An answer for another thread is never returned as this one's: after a
 * switch the state is loading until this thread's answer arrives. */
export function useThreadChanges(threadId: string | null) {
  const frames = useAppSelector((state) => (threadId ? state.turnChanges[threadId] : undefined));
  const [answer, setAnswer] = useState<{ threadId: string; state: ChangesState } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const id = ++generation.current;
    if (!threadId) return;
    const controller = new AbortController();
    request(changesRoutes.list, { params: { threadId }, signal: controller.signal })
      .then((changes) => { if (generation.current === id) setAnswer({ threadId, state: { status: "ready", changes } }); })
      .catch(() => { if (!controller.signal.aborted && generation.current === id) setAnswer({ threadId, state: { status: "failed" } }); });
    return () => controller.abort();
  }, [threadId, frames, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const state: ChangesState = answer && answer.threadId === threadId ? answer.state : LOADING;
  return { state, reload };
}

const LOADING: ChangesState = { status: "loading" };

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
