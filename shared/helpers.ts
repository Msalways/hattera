// Helpers: short-lived readers a bot asks during its turn (server/helpers/).
// A board is one plan of theirs: tasks, some of which build on the answers of
// others. What the right bar shows and what the server keeps.
import type { Level } from "./routing.ts";

/** waiting: for a free place or for the tasks it builds on. skipped: a task it
 * builds on has no answer. */
export const HELPER_STATES = ["waiting", "working", "done", "failed", "stopped", "skipped"] as const;
export type HelperState = (typeof HELPER_STATES)[number];
export const helperLive = (state: HelperState): boolean => state === "waiting" || state === "working";

/** Tasks on one board at most, and how many work at once. */
export const HELPER_TASKS_MAX = 12;
export const HELPERS_AT_ONCE = 3;

export interface HelperTask {
  name: string;
  question: string;
  /** The tasks whose answers it is given. */
  after: string[];
  level: Level;
  state: HelperState;
  /** What it looked at, oldest first, in words: "read src/app.ts". */
  looked: string[];
  answer?: string;
  /** What it could not find out. */
  missing?: string;
  /** Why it has no answer: failed, stopped or skipped. */
  problem?: string;
  /** A task it builds on was answered again after it. */
  outdated?: true;
  /** The model it ran on; absent before it starts. */
  model?: { instanceId: string; model: string; variant?: string };
  tokens?: { input: number; output: number; cachedInput?: number };
  costUsd?: number;
  startedAt?: number;
  endedAt?: number;
}

export interface HelperBoard {
  id: string;
  botId: string;
  threadId: string;
  createdAt: number;
  updatedAt: number;
  tasks: HelperTask[];
}
