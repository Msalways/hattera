import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DecisionRow } from "./decision-log.ts";
import { REFUSAL_KINDS, REFUSAL_WINDOW_MS, REFUSALS_WRITTEN, RefusalRepeats } from "./refusal-repeats.ts";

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

  it("bounds a bot that names something new every time", () => {
    for (let i = 0; i < 1_000; i += 1) repeats.record(refusal("a", `TOOL_${i}`), `TOOL_${i}`);
    repeats.record(refusal("b"), "x");
    vi.advanceTimersByTime(REFUSAL_WINDOW_MS);
    expect(rows.filter((row) => row.botId === "a")).toHaveLength(REFUSAL_KINDS + REFUSALS_WRITTEN + 1);
    expect(rows.at(-1)?.summary ?? "").toBe("977 more refused within a minute, of several kinds");
    expect(rows.some((row) => row.botId === "b")).toBe(true);
  });

  it("writes the count when the server stops", () => {
    for (let i = 0; i < 5; i += 1) repeats.record(refusal("a"), "x");
    repeats.flush();
    expect(rows.at(-1)?.summary).toMatch(/^2 more refused/);
  });
});
