// The Changes tab (SV-04). Contracts in shared/api/changes.ts.
//
// GET  /api/threads/:t/changes                    kept turns, newest first
// GET  /api/threads/:t/changes/stat               totals only, no paths (UI-08)
// GET  /api/threads/:t/changes/:turn/diff?path=   one file's unified diff
// POST /api/threads/:t/changes/:turn/undo         body { path? }
// POST /api/threads/:t/changes/:turn/redo         body { path? }
//
// Undo restores a file from the turn's pre-turn snapshot only while the file
// is still exactly what the turn left; Redo puts back what the turn left only
// while the file is still exactly what the undo put back. Otherwise either
// refuses with code "changed_since" and touches nothing. A whole turn (every
// file still kept for Undo, every undone file for Redo) is checked file by
// file before any file is restored. The turn remembers which files are
// undone, so the list says when no change of it is kept. Every undo and redo
// is logged in the thread. All are admin scope (not listed in server/request-auth.ts CLIENT_ALLOW): a
// diff shows file contents and Undo writes files. A paired phone reaches
// only the stat (companion/src/routes.ts).
import type { ChangesResponse, ChangesStatResponse, ChangesUntracked, FileDiffResponse, UndoResponse } from "../../shared/api/changes.ts";
import type { TurnFileChange } from "../../shared/wire.ts";
import type { RestoreDirection, RestoreOutcome, TurnFileStat } from "../checkpoints.ts";
import type { KeptTurn, TurnChanges } from "../turn-changes.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TurnChangesRouteDeps {
  /** Whether the thread's folder is a project folder snapshots cover; null
   * when no bot or room owns the thread. */
  folderStatus(threadId: string): { tracked: true; folder: string } | { tracked: false; reason: ChangesUntracked } | null;
  turns: TurnChanges;
  diff(turn: KeptTurn, path: string): Promise<{ diff: string; truncated: boolean; binary: boolean } | null>;
  check(turn: KeptTurn, paths: readonly string[], direction: RestoreDirection): Promise<Map<string, "same" | "changed"> | null>;
  restore(turn: KeptTurn, path: string, direction: RestoreDirection): Promise<RestoreOutcome>;
  /** A line in the thread saying what was undone or redone. */
  logUndo(threadId: string, turn: KeptTurn, paths: readonly string[], direction: RestoreDirection): void;
}

export function turnFileChanges(files: readonly TurnFileStat[]): TurnFileChange[] {
  // Every listed file is one the snapshot kept both ends of, so each can be undone.
  return files.map((file) => ({ ...file, undoable: true }));
}

const CHANGED_SINCE = "changed since; open in Changes";

/** The totals over kept turns: a file changed in two turns counts once in
 * `files`, and its lines in both. */
export function changesStat(turns: ReadonlyArray<{ files: readonly TurnFileStat[] }>): Omit<ChangesStatResponse, "tracked" | "reason"> {
  const paths = new Set<string>();
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const turn of turns) {
    if (turn.files.length > 0) changed++;
    for (const file of turn.files) {
      paths.add(file.path);
      added += file.added;
      removed += file.removed;
    }
  }
  return { turns: changed, files: paths.size, added, removed };
}

export function createTurnChangesRoutes(deps: TurnChangesRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, json, readBody }) => {
    let m = path.match(/^\/api\/threads\/([\w-]+)\/changes$/);
    if (m && method === "GET") {
      const status = deps.folderStatus(m[1]!);
      if (!status) return json(res, 404, { error: "no such conversation" });
      const answer: ChangesResponse = status.tracked
        ? { tracked: true, folder: status.folder, turns: deps.turns.list(m[1]!).map((turn) => ({ turnId: turn.turnId, at: turn.at, files: turnFileChanges(turn.files), undone: turn.undone ?? [] })) }
        : { tracked: false, reason: status.reason, turns: [] };
      res.setHeader("cache-control", "private, no-store");
      return json(res, 200, answer);
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/changes\/stat$/);
    if (m && method === "GET") {
      const status = deps.folderStatus(m[1]!);
      if (!status) return json(res, 404, { error: "no such conversation" });
      const answer: ChangesStatResponse = status.tracked
        ? { tracked: true, ...changesStat(deps.turns.list(m[1]!)) }
        : { tracked: false, reason: status.reason, turns: 0, files: 0, added: 0, removed: 0 };
      res.setHeader("cache-control", "private, no-store");
      return json(res, 200, answer);
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/changes\/([\w-]+)\/(diff|undo|redo)$/);
    if (!m) return PASS;
    const [, threadId, turnId, action] = m as unknown as [string, string, string, "diff" | RestoreDirection];
    if (!deps.folderStatus(threadId)) return json(res, 404, { error: "no such conversation" });
    const turn = deps.turns.find(threadId, turnId);
    if (!turn) return json(res, 404, { error: "that turn's changes are no longer kept", code: "turn_gone" });

    if (action === "diff" && method === "GET") {
      const file = url.searchParams.get("path") ?? "";
      if (!turn.files.some((listed) => listed.path === file)) return json(res, 404, { error: "that turn did not change this file" });
      const diff = await deps.diff(turn, file);
      if (!diff) return json(res, 503, { error: "the snapshot for this folder is not available" });
      const answer: FileDiffResponse = { path: file, ...diff };
      res.setHeader("cache-control", "private, no-store");
      return json(res, 200, answer);
    }

    if (action !== "diff" && method === "POST") {
      const direction = action;
      const body = await readBody(req);
      const one = typeof body?.path === "string" ? body.path : undefined;
      if (one !== undefined && !turn.files.some((listed) => listed.path === one)) {
        return json(res, 404, { error: "that turn did not change this file" });
      }
      const undone = new Set(turn.undone ?? []);
      const paths = one !== undefined
        ? [one]
        : turn.files.map((file) => file.path).filter((file) => undone.has(file) === (direction === "redo"));
      if (!paths.length) return json(res, 200, { restored: [] } satisfies UndoResponse);
      const checked = await deps.check(turn, paths, direction);
      if (!checked) return json(res, 503, { error: "the snapshot for this folder is not available" });
      const changed = paths.filter((file) => checked.get(file) !== "same");
      if (changed.length) return json(res, 409, { error: CHANGED_SINCE, code: "changed_since", changed });
      const restored: string[] = [];
      const settle = () => {
        if (!restored.length) return;
        deps.turns.setUndone(threadId, turn.turnId, restored, direction === "undo");
        deps.logUndo(threadId, turn, restored, direction);
      };
      for (const file of paths) {
        const outcome = await deps.restore(turn, file, direction);
        if (outcome.status === "restored") restored.push(file);
        else if (outcome.status === "changed") {
          // Changed between the check and this file's turn in the queue.
          settle();
          return json(res, 409, { error: CHANGED_SINCE, code: "changed_since", changed: [file], restored });
        } else {
          settle();
          return json(res, 503, { error: outcome.reason, restored });
        }
      }
      settle();
      const answer: UndoResponse = { restored };
      return json(res, 200, answer);
    }
    return PASS;
  };
}
