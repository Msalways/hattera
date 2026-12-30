// What a request leaves open, settled before the work starts: the list as a
// tool takes it, what a redo keeps of it, how the teammate and the checker read
// it, and that a checker can quote it as a line of the brief.
import { describe, expect, it } from "vitest";

import { checkQuote } from "./brief-quote.ts";
import { carriedOver, decisionLines, MAX_DECISIONS, newlySettled, parseDecisions, sentDecisions, withDecisions, type Decision } from "./decisions.ts";

const TIES: Decision = { open: "How rows that tie are sorted", decided: "The older row goes first", example: "Two rows of 3 May: the one added at 9:00, then the one added at 11:00" };
const ZONE: Decision = { open: "Which time zone the report uses", decided: "The reader's own, never the server's" };

describe("what a sender has to say is open", () => {
  it("is asked for every time; nothing open is an empty list", () => {
    expect(parseDecisions([])).toEqual({ ok: true, value: [] });
    for (const missing of [undefined, null]) expect(parseDecisions(missing)).toMatchObject({ ok: false, error: expect.stringContaining("When nothing is open, send an empty list") });
    // Only a tool asks for it: another caller of the server settled nothing.
    expect(sentDecisions(undefined)).toEqual({ ok: true, value: [] });
    expect(sentDecisions(null)).toMatchObject({ ok: false });
  });

  it("names what is open and what was decided, at most five, each once and short", () => {
    expect(parseDecisions([{ ...TIES, extra: 1 }, { open: " a ", decided: " b ", example: " " }])).toEqual({ ok: true, value: [TIES, { open: "a", decided: "b" }] });
    expect(parseDecisions("none")).toMatchObject({ ok: false });
    expect(parseDecisions([{ open: "a" }])).toMatchObject({ ok: false, error: expect.stringContaining("needs open") });
    expect(parseDecisions([TIES, { open: "how rows  that tie are sorted", decided: "The newer" }])).toMatchObject({ ok: false, error: expect.stringContaining("twice") });
    expect(parseDecisions([{ open: "a", decided: "b".repeat(501) }])).toMatchObject({ ok: false, error: expect.stringContaining("at most 500") });
    expect(parseDecisions(Array.from({ length: MAX_DECISIONS + 1 }, (_, i) => ({ open: `o${i}`, decided: "d" })))).toMatchObject({ ok: false, error: expect.stringContaining("split the work") });
  });
});

describe("what stays settled for a job that goes on", () => {
  it("keeps what was settled before; a point settled again takes the place of its earlier answer", () => {
    const newer = { open: "which time zone the  report uses", decided: "UTC" };
    expect(carriedOver([TIES, ZONE], [])).toEqual([TIES, ZONE]);
    expect(carriedOver([TIES, ZONE], [newer])).toEqual([TIES, newer]);
    expect(carriedOver(undefined, undefined)).toEqual([]);
  });

  it("knows a point that is settled now from one only said again", () => {
    expect(newlySettled([TIES], [TIES])).toEqual([]);
    expect(newlySettled([TIES], [{ ...TIES, decided: "The newer row goes first" }])).toHaveLength(1);
    expect(newlySettled([TIES], [TIES, ZONE])).toEqual([ZONE]);
    expect(newlySettled(undefined, undefined)).toEqual([]);
  });
});

describe("how it is read", () => {
  it("is one line a point, for the doer and the checker alike; nothing open adds nothing", () => {
    expect(decisionLines([TIES, ZONE])).toEqual([
      "Settled before the work starts, and binding for whoever does it and whoever checks it:",
      "- How rows that tie are sorted. Decided: The older row goes first. Example: Two rows of 3 May: the one added at 9:00, then the one added at 11:00.",
      "- Which time zone the report uses. Decided: The reader's own, never the server's.",
    ]);
    expect(decisionLines([])).toEqual([]);
    expect(withDecisions("Sort the report.", [])).toBe("Sort the report.");
    expect(withDecisions("Sort the report.", [ZONE])).toMatch(/^Sort the report\.\n\nSettled before[^]*Decided: The reader's own, never the server's\.\nIf something else can be read two ways, say so/);
  });

  it("can be quoted as a line of the brief: the whole line, what was decided, or its example", () => {
    const brief = { goal: "Sort the report.", doneCheck: "The report is sorted.", decisions: [TIES, ZONE] };
    for (const quote of [decisionLines([TIES])[1]!, "Decided: The older row goes first.", TIES.decided, TIES.example!, ZONE.decided]) expect(checkQuote(quote, [brief]), quote).toEqual({ ok: true });
    expect(checkQuote("The newer row goes first", [brief])).toEqual({ ok: false, miss: "not_found" });
    // A quote never turns a decision around.
    expect(checkQuote("the server's", [brief])).toMatchObject({ ok: false });
  });
});
