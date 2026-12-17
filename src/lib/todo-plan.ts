// The engine's own task list (K1): Claude's TodoWrite, Codex's update_plan.
// Read from the call's recorded input, so it is exactly what the engine said;
// a preview cut short reads as no list, and the call keeps its ordinary row.
import type { Message } from "@/state/store";

export type PlanStatus = "pending" | "in_progress" | "completed";
export interface PlanItem { text: string; status: PlanStatus }

const PLAN_TOOLS = /^(todowrite|todo_write|update_plan)$/i;

function bare(name: string): string {
  const parts = name.split("__");
  return (parts[parts.length - 1] ?? name).trim();
}

/** Whether a tool call is the engine's task list. */
export function isPlanTool(name: string | undefined): boolean {
  return Boolean(name && PLAN_TOOLS.test(bare(name)));
}

function status(value: unknown): PlanStatus | null {
  return value === "pending" || value === "in_progress" || value === "completed" ? value : null;
}

/** The list a plan call set, or null when its input does not say one. */
export function planItems(message: Pick<Message, "tool">): PlanItem[] | null {
  const tool = message.tool;
  if (!tool || !isPlanTool(tool.name) || !tool.input?.trimStart().startsWith("{")) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(tool.input); } catch { return null; }
  const fields = parsed as Record<string, unknown>;
  const list = Array.isArray(fields.todos) ? fields.todos : Array.isArray(fields.plan) ? fields.plan : null;
  if (!list?.length) return null;
  const items: PlanItem[] = [];
  for (const entry of list) {
    const item = entry as Record<string, unknown>;
    const text = typeof item.content === "string" ? item.content : typeof item.step === "string" ? item.step : null;
    const state = status(item.status);
    if (!text || !state) return null;
    items.push({ text, status: state });
  }
  return items;
}

/** The plan rows still current: each request's newest list. An earlier list
 * of the same request is superseded by the later one and is not drawn. */
export function currentPlanIds(messages: readonly Message[]): Set<string> {
  const current = new Set<string>();
  let latest: string | undefined;
  const close = () => {
    if (latest) current.add(latest);
    latest = undefined;
  };
  for (const message of messages) {
    if (message.role === "user" && !message.steered && !message.aside) close();
    else if (message.kind === "activity" && isPlanTool(message.tool?.name) && planItems(message)) latest = message.id;
  }
  close();
  return current;
}
