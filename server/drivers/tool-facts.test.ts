// SV-02: each engine family's native calls read into the same typed facts.
import { describe, expect, it } from "vitest";
import { acpToolFacts, acpToolResult, claudeToolFacts, codexToolFacts, codexToolResult, createCommandCalls, exitCodeIn, piToolFacts, shellResult } from "./tool-facts.ts";

describe("claudeToolFacts", () => {
  it("reads Claude Code's own tools and leaves the rest to their row", () => {
    expect(claudeToolFacts("Read", { file_path: "a.ts" })).toEqual({ type: "read", paths: ["a.ts"] });
    expect(claudeToolFacts("Write", { file_path: "draft.txt", content: "one\ntwo\n" })).toEqual({ type: "file_saved", path: "draft.txt", lines: 2 });
    expect(claudeToolFacts("MultiEdit", { file_path: "a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d\ne" }] }))
      .toMatchObject({ type: "edit", path: "a.ts", added: 3, removed: 2 });
    expect(claudeToolFacts("Task", { description: "Find the cart bug", subagent_type: "explore" })).toEqual({ type: "helper", task: "Find the cart bug", agent: "explore" });
    expect(claudeToolFacts("Glob", { pattern: "**/*.ts" })).toEqual({ type: "search", query: "**/*.ts" });
    expect(claudeToolFacts("WebFetch", { url: "https://example.test" })).toBeUndefined();
    expect(claudeToolFacts("Edit", { file_path: "a.ts" })).toBeUndefined();
  });

  it("reads the exit code a shell result reports", () => {
    expect(exitCodeIn("Exit code 2\nboom")).toBe(2);
    expect(exitCodeIn("Command exited with code 127")).toBe(127);
    expect(shellResult([{ type: "text", text: "all good" }], true)).toMatchObject({ exitCode: 0, tail: "all good" });
    expect(shellResult("boom", false)).toMatchObject({ exitCode: null });
  });

  it("gives a result only to a call that was a command", () => {
    const calls = createCommandCalls();
    calls.started("c1", { type: "command", command: "ls" });
    calls.started("r1", { type: "read", paths: ["a"] });
    expect(calls.result("r1", "text", true)).toBeUndefined();
    expect(calls.result("c1", "a\nb", true)).toMatchObject({ exitCode: 0, tail: "a\nb" });
    expect(calls.result("c1", "a", true)).toBeUndefined();
  });
});

describe("codexToolFacts", () => {
  it("reads a command with its cwd and its finished exit and output", () => {
    const item = { type: "commandExecution", command: "pnpm test", cwd: "/repo", aggregatedOutput: "FAIL x", exitCode: 1 };
    expect(codexToolFacts(item)).toEqual({ type: "command", command: "pnpm test", cwd: "/repo" });
    expect(codexToolResult(item)).toMatchObject({ exitCode: 1, failureLines: ["FAIL x"] });
  });

  it("reads a file change from its diff, naming the other files it touched", () => {
    const facts = codexToolFacts({ type: "fileChange", changes: [
      { path: "a.ts", kind: { type: "update" }, diff: "@@ -1,1 +1,1 @@\n-a\n+b" },
      { path: "new.ts", kind: { type: "add" }, diff: "x\ny\n" },
    ] });
    expect(facts).toMatchObject({ type: "edit", path: "a.ts", added: 3, removed: 1, otherPaths: ["new.ts"] });
  });
});

describe("acpToolFacts", () => {
  it("reads a call by its protocol kind", () => {
    expect(acpToolFacts({ kind: "read", locations: [{ path: "/w/a.ts" }] })).toEqual({ type: "read", paths: ["/w/a.ts"] });
    expect(acpToolFacts({ kind: "execute", rawInput: { command: ["npm", "test"] } })).toEqual({ type: "command", command: "npm test" });
    expect(acpToolFacts({ kind: "search", rawInput: { pattern: "todo" } })).toEqual({ type: "search", query: "todo" });
    expect(acpToolFacts({ kind: "think" })).toBeUndefined();
  });

  it("takes an edit's diff from the update that finished it", () => {
    const calls = createCommandCalls();
    expect(acpToolFacts({ kind: "edit", rawInput: {} })).toBeUndefined();
    expect(acpToolResult(calls, "e1", { status: "completed", content: [{ type: "diff", path: "a.ts", oldText: "a", newText: "b" }] }))
      .toMatchObject({ facts: { type: "edit", path: "a.ts", added: 1, removed: 1 } });
  });
});

describe("piToolFacts", () => {
  it("reads pi's built-in tools", () => {
    expect(piToolFacts("edit", { path: "a.ts", oldText: "a", newText: "b" })).toMatchObject({ type: "edit", added: 1, removed: 1 });
    expect(piToolFacts("bash", { command: "ls" })).toEqual({ type: "command", command: "ls" });
    expect(piToolFacts("custom_tool", {})).toBeUndefined();
  });
});
