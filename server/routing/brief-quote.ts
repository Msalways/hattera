// A review finding's `breaks` quote, checked against the brief (A1). A
// reviewer may call a defect against the brief minor; the quote makes the
// claim auditable, and Hattera, not the reviewer, decides whether it holds.
//
// The quote is matched only against what the work was asked to do: each
// brief's goal, in scope, out of scope and done check (for a review
// group, every member brief). Never against the result text or the diff,
// which the reviewed work wrote itself. Each field is matched on its own,
// so a quote never verifies by joining the end of one field to the start
// of the next.
//
// Both sides are normalised the same way: case, whitespace and line
// breaks, Unicode quotes and dashes, backticks, and simple markdown
// (emphasis, headings, block quotes, list markers, links). A quote shorter
// than QUOTE_MIN_WORDS words never verifies: a few common words would be
// found in almost any brief.
import type { DelegateBrief } from "./delegate.ts";

/** The fewest words a `breaks` quote verifies with. */
export const QUOTE_MIN_WORDS = 5;

const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u00B4]/g;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g;
const DASHES = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g;

/** One brief text, or one quote, in the form the two are compared in. */
export function normaliseQuote(value: string): string {
  return value
    .normalize("NFKC")
    // Markdown links keep their text.
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split(/\r\n|\r|\n/)
    // Per line: headings, block quotes and list markers.
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, ""))
    .join(" ")
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, "\"")
    .replace(DASHES, "-")
    // Code and emphasis marks: dropped the same way on both sides, so the
    // words still line up.
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The quote as it is matched: normalised, without the quote marks,
 * ellipses and end punctuation a reviewer puts around a quotation. */
function quoteCore(quote: string): string {
  let core = normaliseQuote(quote);
  for (let before = ""; before !== core;) {
    before = core;
    core = core.replace(/^["'\s]+|["'\s]+$/g, "").replace(/^(?:\.\.\.|\u2026)\s*|\s*(?:\.\.\.|\u2026)$/g, "").replace(/[.,;:!?]+$/, "").trim();
  }
  return core;
}

/** The brief fields a quote may come from. */
export const quoteTargets = (brief: Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck">): string[] =>
  [brief.goal, brief.scopeIn, brief.scopeOut, brief.doneCheck].filter((field): field is string => typeof field === "string" && field.trim().length > 0);

/** Whether `quote` is a line of one of `briefs` (A1): at least
 * QUOTE_MIN_WORDS words, found word for word, after normalisation, in one
 * brief field. A word is matched whole: a quote that starts or ends inside
 * a brief word does not verify. */
export function quoteInBriefs(quote: string, briefs: ReadonlyArray<Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck">>): boolean {
  const core = quoteCore(quote);
  if (core.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word)).length < QUOTE_MIN_WORDS) return false;
  return briefs.some((brief) => quoteTargets(brief).some((field) => {
    const target = normaliseQuote(field);
    for (let at = target.indexOf(core); at !== -1; at = target.indexOf(core, at + 1)) {
      const before = target[at - 1];
      const after = target[at + core.length];
      if ((before === undefined || !/[\p{L}\p{N}]/u.test(before)) && (after === undefined || !/[\p{L}\p{N}]/u.test(after))) return true;
    }
    return false;
  }));
}
