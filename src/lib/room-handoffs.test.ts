// UI-32: deriving a room's helper rows from its request and result lines.
import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { handoffTask, roomHandoffs } from "./room-handoffs";

const names: Record<string, string> = { a: "Ada Bot", b: "Bea" };
const nameOf = (id: string) => names[id];
const request = (id: string, botIds: string[], text: string): Message =>
  ({ id: `req-${id}`, role: "bot", kind: "text", at: 1, text, from: { botId: "lead", name: "Lead", color: "green" }, roomRequest: { id, phase: "request", botIds } });
const result = (requestId: string, botId: string, status?: "completed" | "failed" | "cancelled", ok = true): Message =>
  ({ id: `res-${requestId}-${botId}-${status}`, role: "bot", kind: "activity", at: 2, from: { botId, name: names[botId]!, color: "blue" },
    tool: { name: "x", ok }, roomRequest: { id: `${requestId}-${botId}`, phase: "result", requestId, ...(status ? { status } : {}) } });

describe("room handoffs", () => {
  it("strips the leading @names, names with spaces included, and nothing else", () => {
    expect(handoffTask("@Ada Bot @Bea give one risk @Bea", ["Ada Bot", "Bea"])).toBe("give one risk @Bea");
    expect(handoffTask("give one risk", ["Ada Bot"])).toBe("give one risk");
  });

  it("gives each asked bot a row, settled by its own result for that request only", () => {
    const messages = [request("r1", ["a", "b"], "@Ada Bot @Bea review"), result("r1", "a", "completed"), result("other", "b", "completed"), result("r1", "b", "failed")];
    const { byRequest, folded } = roomHandoffs(messages, nameOf);
    expect(byRequest.get("r1")!.helpers.map((helper) => [helper.name, helper.status])).toEqual([["Ada Bot", "done"], ["Bea", "failed"]]);
    expect(byRequest.get("r1")!.task).toBe("review");
    // A result for a request not on screen stays a line of its own.
    expect([...folded]).toEqual(["res-r1-a-completed", "res-r1-b-failed"]);
  });

  it("reads a result without a status from whether it went well", () => {
    const { byRequest } = roomHandoffs([request("r1", ["a", "b"], "go"), result("r1", "a", undefined, true), result("r1", "b", undefined, false)], nameOf);
    expect(byRequest.get("r1")!.helpers.map((helper) => helper.status)).toEqual(["done", "failed"]);
  });

  it("falls back to the bot id for a bot no longer in the room", () => {
    const { byRequest } = roomHandoffs([request("r1", ["gone"], "@gone tidy up")], nameOf);
    expect(byRequest.get("r1")!.helpers[0]).toMatchObject({ name: "gone", status: "working" });
    expect(byRequest.get("r1")!.task).toBe("tidy up");
  });
});
