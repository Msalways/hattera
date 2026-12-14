import { describe, expect, it } from "vitest";
import type { ToolEvent } from "../../shared/tool-events";
import { allowedLabel, commandOutcome, eventLine, systemNote } from "./event-lines";

const base = { id: "c1", startedAt: 1, status: "done" as const };

describe("an event line in plain words", () => {
  it("names a read by its files", () => {
    expect(eventLine({ ...base, type: "read", paths: ["src/app.ts"] }).text).toBe("Read src/app.ts");
    expect(eventLine({ ...base, type: "read", paths: ["total.ts", "total.test.ts"] }).text).toBe("Read total.ts and total.test.ts");
    expect(eventLine({ ...base, type: "read", paths: ["a.ts", "b.ts", "c.ts", "d.ts"] }).text).toBe("Read a.ts and 3 more");
  });

  it("names a command by its first line and says how a test run ended", () => {
    const failed: ToolEvent = { ...base, type: "command", command: "pnpm test\n--watch=false", status: "failed", exitCode: 1,
      tail: " FAIL  src/total.test.ts > adds quantity\n Tests  1 failed | 11 passed (12)", failureLines: [" FAIL  src/total.test.ts > adds quantity"] };
    const line = eventLine(failed);
    expect(line.text).toBe("Ran pnpm test");
    expect(line.outcome).toBe("1 of 12 failed");
    expect(line.tone).toBe("danger");
    expect(eventLine({ ...base, type: "command", command: "ls" }).outcome).toBeUndefined();
  });

  it("gives an edit its counts and a failed search its failure", () => {
    const edit = eventLine({ ...base, type: "edit", path: "src/total.ts", added: 1, removed: 1, hunks: [] });
    expect(edit.text).toBe("Edited src/total.ts");
    expect(edit.counts).toEqual({ added: 1, removed: 1 });
    const search = eventLine({ ...base, type: "search", query: "cart total", status: "failed" });
    expect(search.text).toBe("Searched for \"cart total\"");
    expect(search.outcome).toBe("failed");
  });

  it("says a step is under way while it runs, and stopped when its turn ended first", () => {
    expect(eventLine({ ...base, type: "command", command: "pnpm build", status: "running" }).text).toBe("Running pnpm build");
    expect(eventLine({ ...base, type: "read", paths: ["a.ts"], status: "running" }).text).toBe("Reading a.ts");
    expect(eventLine({ ...base, type: "edit", path: "a.ts", added: 0, removed: 0, hunks: [], status: "stopped" }).outcome).toBe("stopped");
  });

  it("names a helper by its task, and a saved file by its name", () => {
    expect(eventLine({ ...base, type: "helper", task: "check other tests that use total()", agent: "Hazel" }).text).toBe("Hazel: check other tests that use total()");
    expect(eventLine({ ...base, type: "helper", task: "look around" }).text).toBe("Helper: look around");
    expect(eventLine({ ...base, type: "file_saved", path: "drafts/boiler-email-draft.txt", lines: 12 }).text).toBe("Saved boiler-email-draft.txt");
  });
});

describe("how a step was allowed", () => {
  it("names who let it run", () => {
    expect(allowedLabel({ ...base, type: "edit", path: "a", added: 1, removed: 0, hunks: [], allowedBy: { by: "mode", mode: "edits" } })).toBe("auto-accepted");
    expect(allowedLabel({ ...base, type: "command", command: "rm x", allowedBy: { by: "answer", source: "user" } })).toBe("you approved");
    expect(allowedLabel({ ...base, type: "command", command: "rm x", allowedBy: { by: "answer", source: "auto" } })).toBe("approved by review");
    expect(allowedLabel({ ...base, type: "command", command: "ls", allowedBy: { by: "mode", mode: "full" } })).toBe("ran without asking");
    expect(allowedLabel({ ...base, type: "command", command: "ls", allowedBy: { by: "mode", mode: "custom" } })).toBe("allowed by config.toml");
  });

  it("stays quiet where nothing had to be allowed or nothing is known", () => {
    expect(allowedLabel({ ...base, type: "read", paths: ["a"], allowedBy: { by: "mode", mode: "edits" } })).toBeNull();
    expect(allowedLabel({ ...base, type: "command", command: "ls", allowedBy: { by: "mode", mode: "ask" } })).toBeNull();
    expect(allowedLabel({ ...base, type: "command", command: "ls" })).toBeNull();
    expect(allowedLabel({ ...base, type: "edit", path: "a", added: 1, removed: 0, hunks: [], status: "failed", allowedBy: { by: "mode", mode: "edits" } })).toBeNull();
  });
});

describe("a command's outcome", () => {
  it("reads common test runners' summaries", () => {
    const outcome = (tail: string) => commandOutcome({ ...base, type: "command", command: "x", status: "failed", exitCode: 1, tail });
    expect(outcome("Tests:       2 failed, 10 passed, 12 total")).toBe("2 of 12 failed");
    expect(outcome("==== 1 failed, 4 passed in 0.3s ====")).toBe("1 of 5 failed");
    expect(outcome("something broke")).toBe("failed, exit 1");
  });
});

describe("system notes", () => {
  it("shortens the fresh session note and keeps the engine's words for details", () => {
    const text = "Claude Code could not reopen this conversation's session, so it went on in a new one started from the chat; results of earlier tool calls did not carry over.";
    expect(systemNote(text)).toEqual({ short: "Started a fresh session; earlier tool results were not carried over.", detail: text });
    expect(systemNote("Using another model")).toBeNull();
  });
});
