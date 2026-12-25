import { describe, expect, it } from "vitest";
import { lastNonReceipt } from "./receipts";

describe("lastNonReceipt", () => {
  it("looks past a turn's receipts and a room's line that a helper answered, to the answer itself", () => {
    const answer = { kind: "text", text: "Built CSV" };
    expect(lastNonReceipt([answer, { kind: "activity", roomRequest: { repliedHere: true as const } }, { kind: "digest" }])).toBe(answer);
    // Any other result line is news of its own.
    const failed = { kind: "activity", roomRequest: {} };
    expect(lastNonReceipt([answer, failed])).toBe(failed);
  });
});
