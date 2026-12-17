// The Changes tab's data (SV-04): the thread's kept turns, read from
// GET /api/threads/:t/changes and asked for again when a turn.changes frame
// for the thread arrives (the store keeps those, live-v2.ts).
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { changesRoutes, type ChangesResponse } from "../../shared/api/changes";
import { ApiError, request } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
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

export type ThreadChanges = ReturnType<typeof useThreadChanges>;

/** The open bot chat's Changes, read once in App and shared by the right
 * panel and the chat's per-turn summary rows (UI-15). Null outside a bot chat. */
export const ThreadChangesContext = createContext<ThreadChanges | null>(null);

export function useOpenThreadChanges(): ThreadChanges | null {
  return useContext(ThreadChangesContext);
}

export type RestoreDirection = "undo" | "redo";

const PROBLEM: Record<RestoreDirection, { changedSince: LocaleKey; failed: LocaleKey }> = {
  undo: { changedSince: "changes.undo.changedSince", failed: "changes.undo.failed" },
  redo: { changedSince: "changes.redo.changedSince", failed: "changes.redo.failed" },
};

/** What an Undo or Redo answer means, in words. A refusal because a file
 * changed since, or because the turn is no longer kept, is said plainly;
 * nothing was changed then. */
export function restoreProblem(error: unknown, direction: RestoreDirection): LocaleKey {
  if (error instanceof ApiError && error.body?.code === "changed_since") return PROBLEM[direction].changedSince;
  if (error instanceof ApiError && error.body?.code === "turn_gone") return "changes.undo.turnGone";
  return PROBLEM[direction].failed;
}

export function restoreDone(restored: readonly string[], direction: RestoreDirection): string {
  if (direction === "undo") return restored.length === 1 ? t("changes.undo.doneOne", { path: restored[0]! }) : t("changes.undo.doneMany", { count: String(restored.length) });
  return restored.length === 1 ? t("changes.redo.doneOne", { path: restored[0]! }) : t("changes.redo.doneMany", { count: String(restored.length) });
}

/** Undo or Redo one file of a turn, or the whole turn, and say how it went. */
export async function restoreTurn(threadId: string, turnId: string, direction: RestoreDirection, path?: string): Promise<{ tone: "ok" | "problem"; text: string }> {
  try {
    const answer = await request(direction === "undo" ? changesRoutes.undo : changesRoutes.redo, { params: { threadId, turnId }, body: path ? { path } : {} });
    return { tone: "ok", text: restoreDone(answer.restored, direction) };
  } catch (error) {
    return { tone: "problem", text: t(restoreProblem(error, direction)) };
  }
}
