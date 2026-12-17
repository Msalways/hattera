import { describe, expect, it } from "vitest";
import { isFileEditTool } from "../shared/approval-mode.ts";
import type { OptionCardData } from "../shared/wire.ts";
import { isOpenEditCard, readTurnAnswerRequest, selectTurnEditCards, type TurnCardMessage } from "./turn-approvals.ts";

const edit = (requestId: string, more: Partial<OptionCardData> = {}): OptionCardData => ({
  title: "Approval needed", subtitle: `Edit ${requestId}.ts`, options: ["Allow", "Deny"],
  requestId, requestType: "permission", tool: "Edit", ...more,
});
const message = (id: string, turnId: string | undefined, card?: OptionCardData): TurnCardMessage => ({ id, turnId, card });

describe("isFileEditTool", () => {
  it("knows each engine's file-edit tool and nothing else", () => {
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "edit", "mcp__ogb__Write"]) expect(isFileEditTool(tool)).toBe(true);
    for (const tool of ["Bash", "shell", "WebFetch", "send_email", "", undefined]) expect(isFileEditTool(tool)).toBe(false);
  });
});

describe("selectTurnEditCards", () => {
  const transcript = [
    message("m1", "t1", edit("r1")),
    message("m2", "t1", edit("r2", { tool: "Write" })),
    message("m3", "t1", edit("r3")),
    // A fourth edit of the same turn, raised after the owner clicked.
    message("m4", "t1", edit("r4")),
  ];

  it("answers exactly the cards the owner saw, never one raised after the click", () => {
    const picked = selectTurnEditCards(transcript, "t1", ["r1", "r2", "r3"]);
    expect(picked.answer).toEqual([
      { requestId: "r1", messageId: "m1" },
      { requestId: "r2", messageId: "m2" },
      { requestId: "r3", messageId: "m3" },
    ]);
    expect(picked.answer.map((card) => card.requestId)).not.toContain("r4");
    expect(picked.skipped).toEqual([]);
  });

  it("skips settled cards, other turns, non-edit approvals and unknown ids, with why", () => {
    const picked = selectTurnEditCards([
      message("a", "t1", edit("answered", { answered: "Allow" })),
      message("b", "t1", edit("dismissed", { dismissed: true })),
      message("c", "t1", edit("expired", { expired: true })),
      message("d", "t2", edit("elsewhere")),
      message("e", "t1", edit("command", { tool: "Bash" })),
      message("f", "t1", edit("question", { requestType: "question", tool: undefined })),
      message("g", "t1", edit("ok")),
    ], "t1", ["answered", "dismissed", "expired", "elsewhere", "command", "question", "nowhere", "ok"]);
    expect(picked.answer).toEqual([{ requestId: "ok", messageId: "g" }]);
    expect(picked.skipped).toEqual([
      { requestId: "answered", reason: "settled" },
      { requestId: "dismissed", reason: "settled" },
      { requestId: "expired", reason: "settled" },
      { requestId: "elsewhere", reason: "other-turn" },
      { requestId: "command", reason: "not-edit" },
      { requestId: "question", reason: "not-edit" },
      { requestId: "nowhere", reason: "missing" },
    ]);
  });

  it("does not take a card with no turn for a card of the named turn", () => {
    expect(selectTurnEditCards([message("m", undefined, edit("r"))], "t1", ["r"]).skipped).toEqual([{ requestId: "r", reason: "other-turn" }]);
  });
});

describe("isOpenEditCard", () => {
  it("is false for a structured question even when its tool looks like an edit", () => {
    expect(isOpenEditCard(edit("r", { questionRequest: { version: 1, questions: [] } }))).toBe(false);
    expect(isOpenEditCard(edit("r"))).toBe(true);
    expect(isOpenEditCard(undefined)).toBe(false);
  });
});

describe("readTurnAnswerRequest", () => {
  it("accepts a turn, a verdict and the named cards, once each", () => {
    expect(readTurnAnswerRequest({ turnId: "t1", behavior: "deny", requestIds: ["a", "b", "a"] }))
      .toEqual({ turnId: "t1", behavior: "deny", requestIds: ["a", "b"] });
  });

  it("refuses anything else with a 400", () => {
    for (const body of [
      null, [], "x",
      { behavior: "allow", requestIds: ["a"] },
      { turnId: "t", behavior: "answer", requestIds: ["a"] },
      { turnId: "t", behavior: "allow", requestIds: [] },
      { turnId: "t", behavior: "allow", requestIds: [1] },
      { turnId: "t", behavior: "allow", requestIds: Array.from({ length: 101 }, (_, i) => `r${i}`) },
    ]) {
      expect(() => readTurnAnswerRequest(body)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});
