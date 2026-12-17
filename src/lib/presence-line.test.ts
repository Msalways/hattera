import { describe, expect, it } from "vitest";
import type { Presence } from "../../shared/api/presence";
import { nowDoing, presenceLineText, presenceRing } from "./presence-line";

const presence = (extra: Partial<Presence>): Presence => ({ botId: "pepper", state: "working", since: 1, where: null, last: null, ...extra });

describe("sidebar presence (UI-20)", () => {
  it("picks one ring: needs you over working over failed, none when idle", () => {
    expect(presenceRing({ working: true, waiting: true, failed: false })).toBe("needs_you");
    expect(presenceRing({ working: true, waiting: false, failed: true })).toBe("working");
    expect(presenceRing({ working: false, waiting: false, failed: true })).toBe("failed");
    expect(presenceRing({ working: false, waiting: false, failed: false })).toBeNull();
  });

  it("words each kind of step in plain words, with file names rather than paths", () => {
    expect(presenceLineText({ kind: "tool", tool: "read", subject: "src/cart/total.ts, src/cart/total.test.ts" })).toBe("Reading total.ts, total.test.ts");
    expect(presenceLineText({ kind: "tool", tool: "edit", subject: "/repo/src/total.ts" })).toBe("Editing total.ts");
    expect(presenceLineText({ kind: "tool", tool: "command", subject: "pnpm test cart\nsecond line" })).toBe("Running pnpm test cart");
    expect(presenceLineText({ kind: "tool", tool: "search", subject: "cart total" })).toBe("Searching for \"cart total\"");
    expect(presenceLineText({ kind: "tool", tool: "helper", subject: "check other tests" })).toBe("Working with a helper: check other tests");
    expect(presenceLineText({ kind: "tool", tool: "file_saved", subject: "drafts/boiler-email.txt" })).toBe("Saving boiler-email.txt");
    expect(presenceLineText({ kind: "tool", tool: "other", subject: "WebFetch" })).toBe("Using WebFetch");
    expect(presenceLineText({ kind: "ask", text: "apply a one-line fix to total.ts?" })).toBe("Asks you: apply a one-line fix to total.ts?");
    expect(presenceLineText({ kind: "tool", tool: "command", subject: "x".repeat(200) })).toHaveLength(89);
  });

  it("says what the bot does only while the line tells the same story as the ring", () => {
    const tool = presence({ state: "working", line: { kind: "tool", tool: "command", subject: "pnpm test" } });
    expect(nowDoing("working", tool)).toBe("Running pnpm test");
    // the ring moved on before the next presence frame: no stale line
    expect(nowDoing(null, tool)).toBeNull();
    expect(nowDoing("needs_you", tool)).toBeNull();
    const ask = presence({ state: "needs_you", line: { kind: "ask", text: "Push to main?" } });
    expect(nowDoing("needs_you", ask)).toBe("Asks you: Push to main?");
    expect(nowDoing("working", ask)).toBeNull();
    // a failed turn keeps its last message as the preview; the ring says why
    expect(nowDoing("failed", presence({ state: "failed", line: { kind: "result", text: "rate limited" } }))).toBeNull();
    // a teammate's copy of presence has no line: the row keeps its own words
    expect(nowDoing("working", presence({ state: "working" }))).toBeNull();
    expect(nowDoing("working", null)).toBeNull();
  });
});
