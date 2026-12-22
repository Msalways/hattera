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
// (emphasis, headings, block quotes, list markers, links). A quote verifies
// when it is a whole unit of a field (the field, a list item, a sentence or
// a clause) at any length, so a short line such as "No schema changes."
// counts; a quote from inside a clause needs QUOTE_MIN_WORDS words and must
// end where its clause ends, since a few common words would be found in
// almost any brief and a cut-off fragment drops what the line requires.
import type { DelegateBrief } from "./delegate.ts";

/** The fewest words a quote from inside a clause verifies with. */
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

/** A unit or a quote without the quote marks, ellipses and end
 * punctuation around it. */
function trimUnit(value: string): string {
  let core = value.trim();
  for (let before = ""; before !== core;) {
    before = core;
    core = core.replace(/^["'\s]+|["'\s]+$/g, "").replace(/^(?:\.\.\.|\u2026)\s*|\s*(?:\.\.\.|\u2026)$/g, "").replace(/[.,;:!?]+$/, "").trim();
  }
  return core;
}

/** The quote as it is matched: normalised and trimmed. */
const quoteCore = (quote: string): string => trimUnit(normaliseQuote(quote));

/** The brief fields a quote may come from. */
export const quoteTargets = (brief: Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck">): string[] =>
  [brief.goal, brief.scopeIn, brief.scopeOut, brief.doneCheck].filter((field): field is string => typeof field === "string" && field.trim().length > 0);

/** A line that starts a list item, a heading or a block quote. */
const ITEM_LINE = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/;

/** One field's whole units, normalised and trimmed: the field, its list
 * items and paragraphs (a wrapped line goes on with the one before), their
 * sentences, and the sentences' clauses (split at , ; : a dash between
 * spaces, and parentheses). */
export function briefUnits(field: string): { units: Set<string>; clauses: string[] } {
  const blocks: string[][] = [];
  for (const line of field.split(/\r\n|\r|\n/)) {
    if (!line.trim()) blocks.push([]);
    else if (ITEM_LINE.test(line) || blocks.length === 0) blocks.push([line]);
    else blocks.at(-1)!.push(line);
  }
  const paragraphs = blocks.filter((block) => block.length).map((block) => normaliseQuote(block.join("\n")));
  const sentences = paragraphs.flatMap((paragraph) => paragraph.split(/(?<=[.!?])\s+/));
  const clauses = sentences.flatMap((sentence) => sentence.split(/(?<=[,;:])\s+|\s+-\s+|\s*[()]\s*/)).map(trimUnit).filter(Boolean);
  const units = new Set([normaliseQuote(field), ...paragraphs, ...sentences].map(trimUnit).filter(Boolean));
  for (const clause of clauses) units.add(clause);
  return { units, clauses };
}

const wordCount = (value: string) => value.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Whether `quote` is a line of one of `briefs` (A1), after normalisation,
 * in one brief field:
 * - a whole unit of it (the field, a list item or paragraph, a sentence or
 *   a clause), at any length; or
 * - at least QUOTE_MIN_WORDS whole words that end where their clause ends:
 *   the clause's requirement, without its lead-in ("the lead is woken once
 *   for the whole group" of "so that the lead is woken once for the whole
 *   group").
 * A fragment that stops inside its clause, or runs across a clause or
 * sentence boundary without being a whole unit, does not verify: it is no
 * line the brief states. */
export function quoteInBriefs(quote: string, briefs: ReadonlyArray<Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck">>): boolean {
  const core = quoteCore(quote);
  if (!wordCount(core)) return false;
  return briefs.some((brief) => quoteTargets(brief).some((field) => {
    const { units, clauses } = briefUnits(field);
    if (units.has(core)) return true;
    return wordCount(core) >= QUOTE_MIN_WORDS && clauses.some((clause) => clause.endsWith(` ${core}`));
  }));
}
