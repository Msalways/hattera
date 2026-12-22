// SV-02: one typed event per step, in order, with who let it run, bounded and
// redacted; a tool no driver maps makes no event and keeps its row.
import { describe, expect, it } from "vitest";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ToolEvent } from "../../shared/tool-events.ts";
import { commandResult, createToolEvents, editFacts, publicRuntimeEvent, TOOL_EVENT_LIMITS, unifiedDiffFacts } from "./tool-events.ts";

const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123";
let clock = 1_000;
const base = (extra: Record<string, unknown>) => ({ eventId: `e${clock}`, provider: "fake", threadId: "t1", createdAt: "", turnId: "turn-1", ...extra }) as RuntimeEvent;

function fold(mode: ApprovalMode | undefined = "edits") {
  const sent: Array<{ botId: string; threadId: string; event: ToolEvent }> = [];
  const events = createToolEvents({
    emit: (botId, threadId, event) => sent.push({ botId, threadId, event }),
    botFor: (threadId) => (threadId === "t1" ? "pepper" : undefined),
    modeFor: () => mode,
    now: () => clock,
  });
  return { sent, handle: (event: RuntimeEvent) => events.handle(event) };
}

describe("createToolEvents", () => {
  it("sends a running event at the start and the finished one, with the duration, at the end", () => {
    const { sent, handle } = fold();
    handle(base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Bash", tool: { type: "command", command: "pnpm test" } }));
    clock += 250;
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c1", ok: false, result: commandResult("1 of 12 failed\nFAIL cart", 1) }));
    expect(sent.map(({ event }) => [event.id, event.status])).toEqual([["c1", "running"], ["c1", "failed"]]);
    expect(sent[1]).toMatchObject({ botId: "pepper", threadId: "t1", event: { type: "command", exitCode: 1, durationMs: 250, failureLines: ["1 of 12 failed", "FAIL cart"], allowedBy: { by: "mode", mode: "edits" } } });
  });

  it("credits the answer that let a step run, whether it came during the call or before it", () => {
    const { sent, handle } = fold("ask");
    handle(base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Edit", tool: editFacts("a.ts", "a", "b") }));
    handle(base({ type: "request.resolved", requestId: "r1", behavior: "allow", source: "user" }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c1", ok: true }));
    handle(base({ type: "request.resolved", requestId: "r2", behavior: "allow", source: "auto" }));
    handle(base({ type: "item.started", itemType: "tool", itemId: "c2", title: "Bash", tool: { type: "command", command: "ls" } }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c2", ok: true }));
    handle(base({ type: "item.started", itemType: "tool", itemId: "c3", title: "Read", tool: { type: "read", paths: ["a.ts"] } }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c3", ok: true }));
    const done = sent.filter(({ event }) => event.status !== "running").map(({ event }) => event.allowedBy);
    expect(done).toEqual([{ by: "answer", source: "user" }, { by: "answer", source: "auto" }, { by: "mode", mode: "ask" }]);
  });

  it("never credits a denial or a timeout", () => {
    const { sent, handle } = fold("ask");
    handle(base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Bash", tool: { type: "command", command: "rm -rf build" } }));
    handle(base({ type: "request.resolved", requestId: "r1", behavior: "deny", source: "user" }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c1", ok: false }));
    expect(sent.at(-1)!.event.allowedBy).toEqual({ by: "mode", mode: "ask" });
  });

  it("marks a step that never finished as stopped when its turn ends", () => {
    const { sent, handle } = fold();
    handle(base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Bash", tool: { type: "command", command: "sleep 100" } }));
    handle(base({ type: "turn.completed", ok: false }));
    expect(sent.at(-1)!.event).toMatchObject({ id: "c1", status: "stopped" });
    // nothing is left to stop on the next turn
    handle(base({ type: "turn.completed", ok: true }));
    expect(sent).toHaveLength(2);
  });

  it("makes no event for a tool no driver maps: its row is the whole story", () => {
    const { sent, handle } = fold();
    handle(base({ type: "item.started", itemType: "tool", itemId: "m1", title: "mcp__notes__save", input: "{}" }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "m1", ok: true, output: "saved" }));
    expect(sent).toEqual([]);
  });

  it("redacts every text an event carries before it is sent", () => {
    const { sent, handle } = fold();
    handle(base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Bash", tool: { type: "command", command: `curl -H "Authorization: Bearer ${SECRET}"` } }));
    handle(base({ type: "item.completed", itemType: "tool", itemId: "c1", ok: true, result: { exitCode: 0, tail: `export ANTHROPIC_API_KEY=${SECRET}` } }));
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(sent.at(-1)!.event.tail).toContain("ANTHROPIC_API_KEY=");
  });

  it("sends nothing for a thread whose bot is unknown", () => {
    const { sent, handle } = fold();
    handle({ ...base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Read", tool: { type: "read", paths: ["a"] } }), threadId: "gone" });
    expect(sent).toEqual([]);
  });
});

describe("the fact builders", () => {
  it("count an edit's lines whole and keep its hunks bounded", () => {
    const before = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const after = before.split("\n").map((line, i) => (i % 10 === 0 ? `${line} changed` : line)).join("\n");
    const edit = editFacts("big.ts", before, after);
    expect(edit).toMatchObject({ type: "edit", added: 20, removed: 20, hunksCut: true });
    expect(edit.hunks).toHaveLength(TOOL_EVENT_LIMITS.hunks);
    expect(edit.hunks.every((hunk) => hunk.lines.length <= TOOL_EVENT_LIMITS.hunkLines)).toBe(true);
  });

  it("read a small edit into one hunk with its context", () => {
    expect(editFacts("total.ts", "const a = 1;\nreturn a + b;\n}", "const a = 1;\nreturn a + c;\n}")).toEqual({
      type: "edit", path: "total.ts", added: 1, removed: 1,
      hunks: [{ lines: [" const a = 1;", "-return a + b;", "+return a + c;", " }"] }],
    });
  });

  it("read a unified diff with where each hunk sits", () => {
    const diff = "--- a/total.ts\n+++ b/total.ts\n@@ -3,2 +3,2 @@\n a\n-b\n+c\n@@ -40,1 +40,2 @@\n x\n+y";
    expect(unifiedDiffFacts("total.ts", diff)).toMatchObject({
      added: 2, removed: 1,
      hunks: [{ oldStart: 3, newStart: 3, lines: [" a", "-b", "+c"] }, { oldStart: 40, newStart: 40, lines: [" x", "+y"] }],
    });
  });

  it("keep a command's last lines and its failure lines", () => {
    const output = Array.from({ length: 50 }, (_, i) => (i === 7 ? "FAIL src/cart.test.ts" : `ok ${i}`)).join("\n");
    const result = commandResult(output, 1);
    expect(result.tail!.split("\n")).toHaveLength(TOOL_EVENT_LIMITS.tailLines);
    expect(result.failureLines).toEqual(["FAIL src/cart.test.ts"]);
  });

  it("leave the typed facts and a command's exact input out of the runtime frame", () => {
    const started = base({ type: "item.started", itemType: "tool", itemId: "c1", title: "Bash", input: "{}", tool: { type: "command", command: "ls" } });
    expect(publicRuntimeEvent(started)).toMatchObject({ title: "Bash", input: "{}", tool: undefined });
    const plain = base({ type: "item.started", itemType: "tool", itemId: "c2", title: "Bash" });
    expect(publicRuntimeEvent(plain)).toBe(plain);
    const ask = base({ type: "request.opened", requestType: "permission", tool: "Bash", summary: "ls", command: { command: "ls", cwd: "/" } });
    expect(publicRuntimeEvent(ask)).toMatchObject({ command: undefined });
    const edit = base({ type: "request.opened", requestType: "permission", tool: "Edit", summary: "{}", paths: ["/w/a.ts"] });
    expect(publicRuntimeEvent(edit)).toMatchObject({ paths: undefined });
  });
});
