// Which turns the Changes tab keeps (SV-04), and for how long.
//
// When a turn in a project folder settles, its two ends are committed in the
// folder's shadow repo and pinned (server/checkpoints.ts captureTurn). This
// module records them per thread in DATA_DIR/turn-changes/<thread>.json.
//
// Retention policy: the newest TURNS_KEPT_PER_THREAD turns that changed a
// file are kept per thread. When a newer turn pushes one out, its refs are
// dropped, so the next collection of the shadow repo may reclaim what only
// it held; its diff and its Undo go with it. A deleted thread drops all of
// its turns. A turn that changed nothing is not kept at all.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { TurnFileStat } from "./checkpoints.ts";

export const TURNS_KEPT_PER_THREAD = 20;

export interface KeptTurn {
  turnId: string;
  botId: string;
  /** The project folder the paths are relative to. */
  cwd: string;
  before: string;
  after: string;
  at: number;
  files: TurnFileStat[];
  /** Files an Undo put back and no Redo has restored since. */
  undone?: string[];
  /** SV-04b: the turn ran in this git workspace, and its ends are kept in
   * the workspace's own repository (workspaces/turn-checkpoints.ts), not a
   * shadow repository. */
  workspaceId?: string;
}

export interface TurnChangesDeps {
  dir: string;
  /** Let go of a turn's refs (in its shadow repo, or its workspace). */
  dropTurn(botId: string, cwd: string, key: string, workspaceId?: string): Promise<void>;
  keep?: number;
}

const THREAD_ID = /^[\w-]{1,128}$/;

/** The ref key a kept turn is pinned under. */
export function turnKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

export function createTurnChanges(deps: TurnChangesDeps) {
  const keep = deps.keep ?? TURNS_KEPT_PER_THREAD;
  const file = (threadId: string) => join(deps.dir, `${threadId}.json`);
  const read = (threadId: string): KeptTurn[] => {
    if (!THREAD_ID.test(threadId)) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(file(threadId), "utf8"));
      return Array.isArray(parsed) ? (parsed as KeptTurn[]) : [];
    } catch {
      return [];
    }
  };
  const write = (threadId: string, turns: readonly KeptTurn[]) => {
    mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(file(threadId), JSON.stringify(turns), { mode: 0o600 });
  };
  const drop = (threadId: string, turns: readonly KeptTurn[]) =>
    Promise.all(turns.map((turn) => deps.dropTurn(turn.botId, turn.cwd, turnKey(threadId, turn.turnId), turn.workspaceId)));

  return {
    /** Keep a settled turn; the oldest past the limit are let go. */
    async record(threadId: string, turn: KeptTurn): Promise<void> {
      if (!THREAD_ID.test(threadId)) return;
      const held = read(threadId).filter((kept) => kept.turnId !== turn.turnId);
      if (turn.files.length === 0) {
        await deps.dropTurn(turn.botId, turn.cwd, turnKey(threadId, turn.turnId), turn.workspaceId);
        return;
      }
      const all = [...held, turn].sort((a, b) => a.at - b.at);
      const out = all.slice(0, Math.max(0, all.length - keep));
      write(threadId, all.slice(-keep));
      await drop(threadId, out);
    },
    /** Mark files undone (Undo) or kept again (Redo). A turn no longer
     * kept is left alone. */
    setUndone(threadId: string, turnId: string, paths: readonly string[], undone: boolean): void {
      if (!THREAD_ID.test(threadId)) return;
      const held = read(threadId);
      const turn = held.find((kept) => kept.turnId === turnId);
      if (!turn) return;
      const now = new Set(turn.undone ?? []);
      for (const path of paths) {
        if (undone) now.add(path);
        else now.delete(path);
      }
      turn.undone = turn.files.map((file) => file.path).filter((path) => now.has(path));
      write(threadId, held);
    },
    /** Newest first. */
    list(threadId: string): KeptTurn[] {
      return read(threadId).sort((a, b) => b.at - a.at);
    },
    find(threadId: string, turnId: string): KeptTurn | undefined {
      return read(threadId).find((turn) => turn.turnId === turnId);
    },
    async dropThread(threadId: string): Promise<void> {
      if (!THREAD_ID.test(threadId)) return;
      const held = read(threadId);
      rmSync(file(threadId), { force: true });
      await drop(threadId, held);
    },
  };
}

export type TurnChanges = ReturnType<typeof createTurnChanges>;
