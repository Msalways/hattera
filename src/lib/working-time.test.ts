import { describe, expect, it } from "vitest";
import { formatElapsed } from "./working-time";

// formatElapsed delegates to the shared formatDuration (display-format.ts).
describe("formatElapsed", () => {
  it("counts seconds below a minute", () => {
    expect(formatElapsed(0)).toBe("0 sec");
    expect(formatElapsed(42_000)).toBe("42 sec");
  });

  it("uses the two largest units, never 65m 00s", () => {
    expect(formatElapsed(60_000)).toBe("1 min");
    expect(formatElapsed(125_000)).toBe("2 min 5 sec");
    expect(formatElapsed(3_900_000)).toBe("1 hr 5 min");
  });

  it("clamps clock skew to zero instead of going negative", () => {
    expect(formatElapsed(-5_000)).toBe("0 sec");
  });
});
