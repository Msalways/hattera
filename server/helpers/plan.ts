// What a bot may ask of its helpers, checked whole before anything starts: a
// plan is data that Hattera reads, never a script it runs.
import { z } from "zod";
import { HELPER_TASKS_MAX, type HelperBoard, type HelperTask } from "../../shared/helpers.ts";
import { isLevel, type Level } from "../../shared/routing.ts";

export interface TaskAsk {
  name: string;
  question: string;
  form?: string;
  given?: string;
  files: string[];
  after: string[];
  level: Level;
}

const asked = z.object({
  name: z.string().trim().min(1).max(40),
  question: z.string().trim().min(1).max(4_000),
  form: z.string().trim().max(500).optional(),
  given: z.string().max(40_000).optional(),
  files: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  after: z.array(z.string().trim().min(1)).max(HELPER_TASKS_MAX).optional(),
  difficulty: z.string().optional(),
}).strict();

export type PlanRead = { ok: true; tasks: TaskAsk[] } | { ok: false; error: string };

/** The tasks as asked, or why none of them starts. `known`: the names already
 * on the board, which a new task may build on or ask again. */
export function readPlan(raw: unknown, known: readonly Pick<HelperTask, "name" | "after">[]): PlanRead {
  const parsed = z.array(asked).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const [index, ...field] = issue.path;
    return { ok: false, error: `tasks${typeof index === "number" ? `[${index}]` : ""}${field.length ? `.${field.join(".")}` : ""}: ${issue.message}` };
  }
  const tasks: TaskAsk[] = [];
  for (const { difficulty, files, after, form, given, ...task } of parsed.data) {
    if (difficulty !== undefined && !isLevel(difficulty)) return { ok: false, error: `"${task.name}" has an unknown difficulty ${difficulty}` };
    if (tasks.some((other) => other.name === task.name)) return { ok: false, error: `two tasks are named "${task.name}"` };
    tasks.push({ ...task, ...(form ? { form } : {}), ...(given ? { given } : {}), files: files ?? [], after: [...new Set(after ?? [])], level: isLevel(difficulty) ? difficulty : "easy" });
  }
  const all = new Map<string, readonly string[]>([...known, ...tasks].map((task) => [task.name, task.after]));
  if (all.size > HELPER_TASKS_MAX) return { ok: false, error: `a board holds at most ${HELPER_TASKS_MAX} tasks, and this would make ${all.size}` };
  for (const task of tasks) {
    const unknown = task.after.find((name) => !all.has(name));
    if (unknown !== undefined) return { ok: false, error: `"${task.name}" builds on "${unknown}", which is not on the board` };
  }
  const circle = circleIn(all);
  return circle ? { ok: false, error: `these tasks wait for each other: ${circle.join(", ")}` } : { ok: true, tasks };
}

/** The names in a circle of `after`, or null. */
function circleIn(after: ReadonlyMap<string, readonly string[]>): string[] | null {
  const open = new Map(after);
  for (let found = true; found;) {
    found = false;
    for (const [name, needs] of open) {
      if (needs.some((need) => open.has(need))) continue;
      open.delete(name);
      found = true;
    }
  }
  return open.size ? [...open.keys()] : null;
}

const WORDS: Record<HelperTask["state"], string> = {
  waiting: "waiting", working: "working", done: "answered", failed: "no answer", stopped: "stopped", skipped: "not started",
};

/** The board as its asker reads it: in full what it has not read yet, one line
 * for the rest. */
export function boardText(board: HelperBoard, fresh: ReadonlySet<string>): string {
  const live = board.tasks.filter((task) => task.state === "waiting" || task.state === "working");
  const parts = board.tasks.filter((task) => fresh.has(task.name)).map((task) => {
    const body = task.answer ?? task.problem ?? "";
    return `## ${task.name}: ${WORDS[task.state]}\n${body}${task.missing ? `\nNot found out: ${task.missing}` : ""}`;
  });
  const before = board.tasks.filter((task) => !fresh.has(task.name) && !live.includes(task));
  const outdated = board.tasks.filter((task) => task.outdated);
  return [
    `Board ${board.id}`,
    ...parts,
    ...(before.length ? [`Told before: ${before.map((task) => task.name).join(", ")}.`] : []),
    ...(outdated.length ? [`Built on an answer that has changed since: ${outdated.map((task) => task.name).join(", ")}. Ask again if it matters.`] : []),
    ...(live.length ? [`Still at work: ${live.map((task) => `${task.name} (${WORDS[task.state]})`).join(", ")}. Call run_helpers with this board and no tasks to wait for them; they stop when your turn ends.`] : []),
  ].join("\n\n");
}
