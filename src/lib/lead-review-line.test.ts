// The line an approval card shows about the lead (SV-12).
import { describe, expect, it } from "vitest";
import { leadReviewLine } from "./lead-review-line";

describe("leadReviewLine", () => {
  it("says what the lead suggests, why it could not review, or that only the owner may approve", () => {
    expect(leadReviewLine(undefined)).toBeNull();
    expect(leadReviewLine({ outcome: "unsure", leadId: "p", leadName: "Pepper", recommendation: "deny", reason: "it touches billing" }))
      .toBe("Pepper isn't sure and suggests denying it: it touches billing");
    expect(leadReviewLine({ outcome: "failed", leadId: "p", leadName: "Pepper", failure: "timeout" }))
      .toBe("Pepper didn't answer in time, so this one is yours to decide.");
    expect(leadReviewLine({ outcome: "hard_stop", stop: "destructive" })).toBe("Only you can approve this: it deletes something that can't be restored.");
    expect(leadReviewLine({ outcome: "hard_stop", stop: "outbound" })).toBe("Only you can approve this: it sends something outside.");
  });
});
