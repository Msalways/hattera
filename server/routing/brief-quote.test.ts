// A review finding's `breaks` quote against the brief (A1): what counts as
// the same line, and what never verifies.
import { describe, expect, it } from "vitest";

import { checkQuote, CLAUSE_MIN_WORDS, normaliseQuote, QUOTE_MIN_WORDS, quoteInBriefs } from "./brief-quote.ts";

const BRIEF = {
  goal: "Release a waiting sibling when its chain ends, so that the lead is woken once for the whole group.",
  scopeIn: "The release path in `src/release.ts`.",
  scopeOut: "Any other release: only quota parks and owner pauses release a waiting sibling.",
  doneCheck: "The release tests pass,\nand the lead's wake is counted **once per group**.",
};

describe("normaliseQuote", () => {
  it("folds case, whitespace and line breaks, Unicode quotes and dashes, backticks and simple markdown", () => {
    expect(normaliseQuote("  The  Lead\r\nIS\tWoken ")).toBe("the lead is woken");
    expect(normaliseQuote("the \u201Cowner\u201D\u2019s pause \u2014 not \u2013 a quota\u2011park")).toBe("the \"owner\"'s pause - not - a quota-park");
    expect(normaliseQuote("call `release()` **once**, _never_ ~~twice~~")).toBe("call release() once, never twice");
    expect(normaliseQuote("# Heading\n> quoted\n- item one\n2. item two")).toBe("heading quoted item one item two");
    expect(normaliseQuote("see [the release notes](https://example.test/notes) first")).toBe("see the release notes first");
    expect(normaliseQuote("\uFF21BC full width")).toBe("abc full width");
  });
});

describe("quoteInBriefs", () => {
  it("finds a line of the goal, scope out or done check, written as a reviewer quotes it", () => {
    expect(quoteInBriefs("the lead is woken once for the whole group", [BRIEF])).toBe(true);
    expect(quoteInBriefs("\u201COnly quota parks and owner pauses release a waiting sibling.\u201D", [BRIEF])).toBe(true);
    expect(quoteInBriefs("...the lead's wake is counted once per group", [BRIEF])).toBe(true);
    expect(quoteInBriefs("the release path in src/release.ts", [BRIEF])).toBe(true);
    // A wrapped line goes on with the one before: the sentence is one.
    expect(quoteInBriefs("The release tests pass, and the lead\u2019s wake is counted once per group.", [BRIEF])).toBe(true);
  });

  it("verifies a whole field, sentence, list item or clause at any length", () => {
    const brief = { goal: "Add the export button.", scopeOut: "No schema changes.", doneCheck: "- The button shows\n- Exports are CSV\n\nKeep it fast; no new deps." };
    expect(quoteInBriefs("No schema changes.", [brief])).toBe(true);
    expect(quoteInBriefs("exports are csv", [brief])).toBe(true);
    expect(quoteInBriefs("no new deps", [brief])).toBe(true);
    expect(quoteInBriefs("keep it fast", [brief])).toBe(true);
    expect(quoteInBriefs("Any other release", [BRIEF])).toBe(true);
    // Part of a short line is no line.
    expect(quoteInBriefs("schema changes", [brief])).toBe(false);
  });

  it(`needs at least ${QUOTE_MIN_WORDS} words, ending where the clause ends, for a quote from inside a clause`, () => {
    expect(quoteInBriefs("woken once", [BRIEF])).toBe(false);
    expect(quoteInBriefs("once for the whole group", [BRIEF])).toBe(true);
    expect(quoteInBriefs("for the whole group", [BRIEF])).toBe(false);
    // A fragment that stops inside its clause drops what the line requires.
    expect(quoteInBriefs("so that the lead is", [BRIEF])).toBe(false);
    expect(quoteInBriefs("is woken once for the", [BRIEF])).toBe(false);
    // Punctuation is no word.
    expect(quoteInBriefs("woken once - - -", [BRIEF])).toBe(false);
  });

  it("does not verify a fragment across a clause or sentence boundary, a part word, or a join of two fields", () => {
    expect(quoteInBriefs("its chain ends, so that the lead is woken once for the whole group", [BRIEF])).toBe(false);
    expect(quoteInBriefs("release tests pass, and the lead's wake", [BRIEF])).toBe(false);
    expect(quoteInBriefs("ead is woken once for the whole group", [BRIEF])).toBe(false);
    expect(quoteInBriefs("for the whole group. The release path", [BRIEF])).toBe(false);
  });

  it(`takes a run of clauses at ${CLAUSE_MIN_WORDS} words or more, never one word of a list, and reads e.g. as no sentence end`, () => {
    const brief = { goal: "Support csv, json, and xml exports.", scopeIn: "Add tests.", doneCheck: "Small files, e.g. under a megabyte, export at once." };
    expect(quoteInBriefs("json", [brief])).toBe(false);
    expect(quoteInBriefs("csv, json", [brief])).toBe(false);
    expect(quoteInBriefs("and xml exports", [brief])).toBe(true);
    expect(quoteInBriefs("Add tests.", [brief])).toBe(true);
    // One sentence: "e.g." does not end it.
    expect(quoteInBriefs("Small files, e.g. under a megabyte, export at once.", [brief])).toBe(true);
    expect(quoteInBriefs("e.g. under a megabyte", [brief])).toBe(true);
  });

  it("verifies quotes of code-style lines: a call is no parenthetical, and a run of clauses counts whole", () => {
    const brief = {
      goal: "Use the v2.1 API: call release() once per group.",
      scopeOut: "Do not change the public API signature of release().",
      doneCheck: "The worker must call release() exactly once per group (see the tests), and log it.",
    };
    expect(quoteInBriefs("call release() once per group", [brief])).toBe(true);
    expect(quoteInBriefs("Use the v2.1 API: call release() once per group", [brief])).toBe(true);
    expect(quoteInBriefs("Do not change the public API signature of release().", [brief])).toBe(true);
    expect(quoteInBriefs("call release() exactly once per group", [brief])).toBe(true);
    expect(quoteInBriefs("see the tests", [brief])).toBe(true);
    expect(quoteInBriefs("the worker must call release() exactly once per group (see the tests)", [brief])).toBe(true);
  });

  it("refuses a tail that drops a negation of its clause", () => {
    const brief = { goal: "The lead must not be woken twice for the same group.", scopeOut: "Never write to the shared ledger from a slice.", doneCheck: "tests pass" };
    expect(quoteInBriefs("be woken twice for the same group", [brief])).toBe(false);
    expect(quoteInBriefs("not be woken twice for the same group", [brief])).toBe(true);
    expect(quoteInBriefs("write to the shared ledger from a slice", [brief])).toBe(false);
    expect(quoteInBriefs("never write to the shared ledger from a slice", [brief])).toBe(true);
  });

  it("says why a quote failed: a short run of clauses, a dropped negation, a short tail, a fragment, or not found", () => {
    const brief = { goal: "Export to CSV; no JSON.", scopeOut: "The worker isn\u2019t allowed to wake the lead twice.", doneCheck: "the export tests pass for every format" };
    expect(checkQuote("no JSON", [brief])).toEqual({ ok: false, miss: "clause_too_short" });
    expect(checkQuote("Export to CSV; no JSON.", [brief])).toEqual({ ok: true });
    expect(checkQuote("allowed to wake the lead twice", [brief])).toEqual({ ok: false, miss: "dropped_negation" });
    expect(checkQuote("isn't allowed to wake the lead twice", [brief])).toEqual({ ok: true });
    expect(checkQuote("for every format", [brief])).toEqual({ ok: false, miss: "tail_too_short" });
    expect(checkQuote("the export tests pass", [brief])).toEqual({ ok: false, miss: "fragment" });
    expect(checkQuote("the export streams every row", [brief])).toEqual({ ok: false, miss: "not_found" });
    // Lead-ins that narrow a line count as negations too.
    const only = { goal: "Only the owner may accept a review that breaks the brief.", doneCheck: "x" };
    expect(checkQuote("the owner may accept a review that breaks the brief", [only])).toEqual({ ok: false, miss: "dropped_negation" });
  });

  it("does not verify a quote that is not in the brief, or a brief with no such field", () => {
    expect(quoteInBriefs("the lead must never be woken twice", [BRIEF])).toBe(false);
    expect(quoteInBriefs("the lead is woken once for the whole group", [])).toBe(false);
    expect(quoteInBriefs("the lead is woken once for the whole group", [{ goal: "Something else entirely for the team", doneCheck: "it works" }])).toBe(false);
  });

  it("checks a review group's quote against the union of its member briefs", () => {
    const parts = [
      { goal: "Write part a's records in the shared record format", doneCheck: "part a works" },
      { goal: "Read the records part a writes", doneCheck: "every record part b reads round-trips through part a" },
    ];
    expect(quoteInBriefs("part a's records in the shared record format", parts)).toBe(true);
    expect(quoteInBriefs("part b reads round-trips through part a", parts)).toBe(true);
    expect(quoteInBriefs("part a works", parts)).toBe(true);
    expect(quoteInBriefs("part b writes records in its own format", parts)).toBe(false);
  });
});
