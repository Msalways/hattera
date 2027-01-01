// The boards of helpers as hattera.db keeps them (0114).
import type { DatabaseSync } from "node:sqlite";

import { HELPER_BOARDS_KEPT } from "../../shared/api/helpers.ts";
import { helperLive, type HelperBoard, type HelperState, type HelperTask } from "../../shared/helpers.ts";
import { newId } from "../contracts.ts";
import type { TaskAsk } from "./plan.ts";

/** What a task has to show for itself so far. */
export type TaskResult = Pick<HelperTask, "looked" | "answer" | "missing" | "problem" | "model" | "tokens" | "costUsd" | "startedAt" | "endedAt">;
export interface StoredTask {
  ask: TaskAsk;
  state: HelperState;
  result: TaskResult;
  told: boolean;
}

export interface HelperStore {
  create(botId: string, threadId: string): string;
  board(id: string): HelperBoard | null;
  tasks(boardId: string): StoredTask[];
  forThread(threadId: string): HelperBoard[];
  /** Puts tasks on the board; one that was there is asked again in its place. */
  ask(boardId: string, tasks: readonly TaskAsk[]): void;
  update(boardId: string, name: string, state: HelperState, result: TaskResult): void;
  tell(boardId: string, names: readonly string[]): void;
  /** What was at work when Hattera stopped is not any more. */
  endLeftovers(problem: string): void;
  drop(threadId: string): void;
}

type BoardRow = { id: string; bot_id: string; thread_id: string; created_at: number; updated_at: number };
type TaskRow = { name: string; ask_json: string; state: HelperState; result_json: string; told: number };

export function createHelperStore(db: DatabaseSync, now: () => number = Date.now): HelperStore {
  const touch = (boardId: string) => db.prepare("UPDATE helper_boards SET updated_at = ? WHERE id = ?").run(now(), boardId);
  const tasks = (boardId: string): StoredTask[] =>
    (db.prepare("SELECT name, ask_json, state, result_json, told FROM helper_tasks WHERE board_id = ? ORDER BY position").all(boardId) as TaskRow[])
      .map((row) => ({ ask: JSON.parse(row.ask_json) as TaskAsk, state: row.state, result: JSON.parse(row.result_json) as TaskResult, told: Boolean(row.told) }));
  const view = (row: BoardRow): HelperBoard => {
    const stored = tasks(row.id);
    const started = new Map(stored.map((task) => [task.ask.name, helperLive(task.state) ? Infinity : task.result.startedAt ?? 0]));
    return {
      id: row.id, botId: row.bot_id, threadId: row.thread_id, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      tasks: stored.map(({ ask, state, result }) => ({
        name: ask.name, question: ask.question, after: ask.after, level: ask.level, state, ...result,
        ...(state === "done" && ask.after.some((name) => (started.get(name) ?? 0) > (result.startedAt ?? 0)) ? { outdated: true as const } : {}),
      })),
    };
  };
  return {
    create(botId, threadId) {
      const id = newId().slice(0, 8);
      const at = now();
      db.prepare("INSERT INTO helper_boards (id, bot_id, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, botId, threadId, at, at);
      db.prepare(`DELETE FROM helper_boards WHERE thread_id = ? AND id NOT IN
        (SELECT id FROM helper_boards WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`).run(threadId, threadId, HELPER_BOARDS_KEPT);
      return id;
    },
    board(id) {
      const row = db.prepare("SELECT * FROM helper_boards WHERE id = ?").get(id) as BoardRow | undefined;
      return row ? view(row) : null;
    },
    tasks,
    forThread: (threadId) => (db.prepare("SELECT * FROM helper_boards WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC").all(threadId) as BoardRow[]).map(view),
    ask(boardId, asks) {
      const next = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM helper_tasks WHERE board_id = ?");
      const put = db.prepare(`INSERT INTO helper_tasks (board_id, name, position, ask_json, state, result_json) VALUES (?, ?, ?, ?, 'waiting', '{"looked":[]}')
        ON CONFLICT (board_id, name) DO UPDATE SET ask_json = excluded.ask_json, state = 'waiting', result_json = excluded.result_json, told = 0`);
      for (const ask of asks) put.run(boardId, ask.name, Number((next.get(boardId) as { position: number }).position), JSON.stringify(ask));
      touch(boardId);
    },
    update(boardId, name, state, result) {
      db.prepare("UPDATE helper_tasks SET state = ?, result_json = ? WHERE board_id = ? AND name = ?").run(state, JSON.stringify(result), boardId, name);
      touch(boardId);
    },
    tell(boardId, names) {
      const told = db.prepare("UPDATE helper_tasks SET told = 1 WHERE board_id = ? AND name = ?");
      for (const name of names) told.run(boardId, name);
    },
    endLeftovers(problem) {
      const rows = db.prepare("SELECT board_id, name, result_json FROM helper_tasks WHERE state IN ('waiting', 'working')").all() as Array<{ board_id: string; name: string; result_json: string }>;
      for (const row of rows) this.update(row.board_id, row.name, "stopped", { ...(JSON.parse(row.result_json) as TaskResult), problem, endedAt: now() });
    },
    drop: (threadId) => void db.prepare("DELETE FROM helper_boards WHERE thread_id = ?").run(threadId),
  };
}
