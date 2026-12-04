import { describe, expect, it } from "vitest";
import { withRetryHint } from "./retry-hint";

describe("withRetryHint", () => {
  it("adds a recovery step to a bare server message", () => {
    expect(withRetryHint("Could not reach the server")).toBe("Could not reach the server. Check your connection, then try again.");
    expect(withRetryHint("Server error.")).toBe("Server error. Check your connection, then try again.");
  });
  it("leaves a message that already says what to do", () => {
    expect(withRetryHint("Please try again in a minute.")).toBe("Please try again in a minute.");
    expect(withRetryHint("Retry later")).toBe("Retry later.");
    expect(withRetryHint("Please try again")).toBe("Please try again.");
  });
  it("falls back to the hint alone for an empty message", () => {
    expect(withRetryHint("  ")).toBe("Check your connection, then try again.");
  });
});
