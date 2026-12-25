import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DecisionRow } from "./decision-log.ts";
import { REFUSAL_WINDOW_MS, REFUSALS_WRITTEN, RefusalRepeats } from "./refusal-repeats.ts";

describe("RefusalRepeats", () => {
  let rows: Omit<DecisionRow, "at">[];
  let repeats: RefusalRepeats;
  const refusal = (botId: string, tool = "tools/call") => ({
    threadId: "t", botId, tool, summary: "the call named no tool", decision: "auto-denied" as const, source: "connector-scope" as const, rule: "one-request",
  });
  beforeEach(() => {
    vi.useFakeTimers();
    rows = [];
    repeats = new RefusalRepeats((row) => rows.push(row));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("writes the first few, then one row saying how many more", () => {
    for (let i = 0; i < 500; i += 1) repeats.record(refusal("a"), "nameless");
    expect(rows).toHaveLength(REFUSALS_WRITTEN);
    vi.advanceTimersByTime(REFUSAL_WINDOW_MS);
    expect(rows).toHaveLength(REFUSALS_WRITTEN + 1);
    expect(rows.at(-1)).toMatchObject({ botId: "a", decision: "auto-denied", summary: "497 more refused within a minute: the call named no tool" });
    // A new minute starts over.
    repeats.record(refusal("a"), "nameless");
    expect(rows).toHaveLength(REFUSALS_WRITTEN + 2);
  });

  it("adds no row when nothing was left out, and counts each bot and kind apart", () => {
    for (const bot of ["a", "b"]) for (const kind of ["x", "y"]) for (let i = 0; i < REFUSALS_WRITTEN; i += 1) repeats.record(refusal(bot), kind);
    vi.advanceTimersByTime(REFUSAL_WINDOW_MS);
    expect(rows).toHaveLength(4 * REFUSALS_WRITTEN);
  });

  it("always writes the first refusal of a kind, however many kinds there are", () => {
    for (let i = 0; i < 50; i += 1) for (let again = 0; again < 9; again += 1) repeats.record(refusal("a", `tool_${i}`));
    expect(new Set(rows.map((row) => row.tool)).size).toBe(50);
    expect(rows).toHaveLength(50 * REFUSALS_WRITTEN);
  });

  it("tells refusals apart by what the row cannot show in full", () => {
    for (const to of ["a@x", "b@x"]) for (let i = 0; i < 9; i += 1) repeats.record(refusal("a", "GMAIL_SEND_EMAIL"), to);
    expect(rows).toHaveLength(2 * REFUSALS_WRITTEN);
  });

  it("writes the count when the server stops", () => {
    for (let i = 0; i < 5; i += 1) repeats.record(refusal("a"), "x");
    repeats.flush();
    expect(rows.at(-1)?.summary).toMatch(/^2 more refused/);
  });
});
