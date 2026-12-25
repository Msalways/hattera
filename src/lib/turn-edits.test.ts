import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { editTarget, isOpenEditApproval, openTurnEdits } from "./turn-edits";

const edit = (id: string, turnId: string | undefined, extra: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id, at: 1, role: "bot", kind: "options", turnId,
  card: { title: "Approval needed", subtitle: `{"file_path":"/work/${id}.ts","old_string":"a","new_string":"b"}`, options: ["Allow", "Deny"],
    requestId: `r-${id}`, requestType: "permission", tool: "Edit", ...extra },
});

describe("openTurnEdits", () => {
  it("groups two or more open edits of one turn, in the order they were asked", () => {
    const groups = openTurnEdits([edit("a", "t1"), edit("b", "t1"), edit("c", "t1"), edit("solo", "t2")]);
    expect(groups.get("a")?.cards.map((card) => card.id)).toEqual(["a", "b", "c"]);
    expect(groups.get("c")).toBe(groups.get("a"));
    // A single edit keeps the ordinary approval.
    expect(groups.has("solo")).toBe(false);
  });

  it("leaves out settled cards, commands, questions and cards with no turn", () => {
    const groups = openTurnEdits([
      edit("a", "t1"), edit("done", "t1", { answered: "allow" }), edit("cmd", "t1", { tool: "Bash" }),
      edit("q", "t1", { requestType: "question" }), edit("old", undefined),
    ]);
    expect(groups.size).toBe(0);
    expect(isOpenEditApproval(edit("w", "t1", { tool: "Write" }))).toBe(true);
    expect(isOpenEditApproval(edit("x", "t1", { expired: true }))).toBe(false);
  });
});

it("leaves out an edit its engine will not allow just once: Apply all is a one-time yes", () => {
  expect(isOpenEditApproval(edit("once", "t1", { allowOnce: false }))).toBe(false);
});

describe("editTarget", () => {
  it("reads the path from Claude's input, even cut short, else shows the summary", () => {
    expect(editTarget(edit("a", "t1"))).toBe("/work/a.ts");
    expect(editTarget(edit("a", "t1", { subtitle: '{"file_path":"/work/long.ts","old_string":"aaaa…' }))).toBe("/work/long.ts");
    expect(editTarget(edit("a", "t1", { subtitle: "Edit src/total.ts\n+1 -1" }))).toBe("Edit src/total.ts");
  });
});
