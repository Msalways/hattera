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
// when it is a whole field, list item or sentence at any length, so a short
// line such as "No schema changes." counts; or a whole run of adjacent
// clauses of one sentence of at least CLAUSE_MIN_WORDS words, so a single
// word of a list ("json" of "csv, json, and xml") does not; or the tail of
// one clause of at least QUOTE_MIN_WORDS words that ends where the clause
// ends and drops no negation, since a few common words are found in almost
// any brief and a cut-off fragment drops what the line requires.
import type { DelegateBrief } from "./delegate.ts";

/** The fewest words the tail of a clause verifies with. */
export const QUOTE_MIN_WORDS = 5;
/** The fewest words a run of clauses that is not a whole sentence verifies
 * with. */
export const CLAUSE_MIN_WORDS = 3;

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
/** A sentence ends at . ! or ? and a space, except after an abbreviation. */
const SENTENCE_END = /(?<!\b(?:e\.g|i\.e|etc|vs|cf|viz|incl|approx|resp|al|fig|ca)\.)(?<=[.!?])\s+/;
/** Words that, dropped from the front of a quote, turn its meaning around. */
const NEGATION = /(?:^|\s)(?:not|no|never|without|cannot|can't|don't|doesn't|mustn't|shouldn't|won't|n't)(?=\s|$)/;

const wordCount = (value: string) => value.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** One sentence and where its clauses start and end: at , ; or : before a
 * space, a dash between spaces, and a parenthetical (a "(" after a space
 * or at the start, so a call such as release() is no split). */
interface Sentence {
  text: string;
  starts: Set<number>;
  ends: Set<number>;
}

function sentenceOf(raw: string): Sentence {
  const text = trimUnit(raw);
  const starts = new Set([0]);
  const ends = new Set([text.length]);
  const skip = (at: number) => {
    let next = at;
    while (next < text.length && /[\s,;:]/.test(text[next]!)) next += 1;
    return next;
  };
  for (const match of text.matchAll(/[,;:](?=\s)/g)) {
    ends.add(match.index);
    starts.add(skip(match.index + 1));
  }
  for (const match of text.matchAll(/\s+-\s+/g)) {
    ends.add(match.index);
    starts.add(match.index + match[0].length);
  }
  for (const match of text.matchAll(/(^|\s)\(([^()]*)\)/g)) {
    const open = match.index + match[1]!.length;
    const close = open + 1 + match[2]!.length;
    ends.add(match.index);
    starts.add(open + 1);
    ends.add(close);
    starts.add(skip(close + 1));
  }
  return { text, starts, ends };
}

/** Whether `core` is a whole run of adjacent clauses of the sentence, or
 * the tail of one of its clauses (see quoteInBriefs). */
function inSentence(core: string, sentence: Sentence): boolean {
  const { text, starts, ends } = sentence;
  for (let at = text.indexOf(core); at !== -1; at = text.indexOf(core, at + 1)) {
    const end = at + core.length;
    if (isWordChar(text[at - 1]) || isWordChar(text[end])) continue;
    if (starts.has(at) && ends.has(end)) {
      if ((at === 0 && end === text.length) || wordCount(core) >= CLAUSE_MIN_WORDS) return true;
      continue;
    }
    if (!ends.has(end) || wordCount(core) < QUOTE_MIN_WORDS) continue;
    // A tail: within one clause, and it keeps any negation of its line.
    const inside = [...starts, ...ends].some((point) => point > at && point < end);
    const clauseStart = Math.max(...[...starts].filter((point) => point <= at));
    if (!inside && !NEGATION.test(text.slice(clauseStart, at))) return true;
  }
  return false;
}

/** One field's paragraphs (a list item, or lines a wrap joins) and
 * sentences, normalised. */
export function briefSentences(field: string): { paragraphs: string[]; sentences: Sentence[] } {
  const blocks: string[][] = [];
  for (const line of field.split(/\r\n|\r|\n/)) {
    if (!line.trim()) blocks.push([]);
    else if (ITEM_LINE.test(line) || blocks.length === 0) blocks.push([line]);
    else blocks.at(-1)!.push(line);
  }
  const paragraphs = blocks.filter((block) => block.length).map((block) => normaliseQuote(block.join("\n")));
  return { paragraphs, sentences: paragraphs.flatMap((paragraph) => paragraph.split(SENTENCE_END)).map(sentenceOf).filter((sentence) => sentence.text) };
}

/** Whether `quote` is a line of one of `briefs` (A1), after normalisation,
 * in one brief field:
 * - the whole field, a list item or paragraph, or a sentence, at any
 *   length;
 * - a whole run of adjacent clauses of one sentence, at least
 *   CLAUSE_MIN_WORDS words;
 * - or at least QUOTE_MIN_WORDS whole words that end where their clause
 *   ends: the clause's requirement without its lead-in ("the lead is woken
 *   once for the whole group" of "so that the lead is woken once for the
 *   whole group"), unless the lead-in holds a negation the quote drops.
 * A fragment that stops inside its clause, or runs across a clause or
 * sentence boundary without being a whole run, does not verify: it is no
 * line the brief states. */
export function quoteInBriefs(quote: string, briefs: ReadonlyArray<Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck">>): boolean {
  const core = quoteCore(quote);
  if (!wordCount(core)) return false;
  return briefs.some((brief) => quoteTargets(brief).some((field) => {
    const { paragraphs, sentences } = briefSentences(field);
    if ([normaliseQuote(field), ...paragraphs].some((unit) => trimUnit(unit) === core)) return true;
    return sentences.some((sentence) => inSentence(core, sentence));
  }));
}
