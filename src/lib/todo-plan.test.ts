import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { currentPlanIds, isPlanTool, planItems } from "./todo-plan";

const plan = (id: string, todos: unknown, name = "TodoWrite"): Message =>
  ({ id, role: "bot", kind: "activity", at: 1, tool: { name, ok: true, input: JSON.stringify(todos) } });
const user = (id: string): Message => ({ id, role: "user", kind: "text", at: 1, text: "go" });

describe("the engine's task list", () => {
  it("reads Claude's todos and Codex's plan", () => {
    expect(planItems(plan("a", { todos: [{ content: "Read", status: "completed", activeForm: "Reading" }, { content: "Fix", status: "in_progress" }] })))
      .toEqual([{ text: "Read", status: "completed" }, { text: "Fix", status: "in_progress" }]);
    expect(planItems(plan("b", { plan: [{ step: "Test", status: "pending" }] }, "update_plan"))).toEqual([{ text: "Test", status: "pending" }]);
    expect(isPlanTool("mcp__x__update_plan")).toBe(true);
    expect(isPlanTool("Bash")).toBe(false);
  });
  it("reads no list from a cut preview or an unknown status", () => {
    expect(planItems({ tool: { name: "TodoWrite", input: '{"todos":[{"content":"x"' } })).toBeNull();
    expect(planItems(plan("c", { todos: [{ content: "x", status: "blocked" }] }))).toBeNull();
  });
  it("keeps each request's newest list", () => {
    const list = { todos: [{ content: "x", status: "pending" }] };
    expect([...currentPlanIds([user("u1"), plan("a", list), plan("b", list), user("u2"), plan("c", list)])]).toEqual(["b", "c"]);
  });
});
