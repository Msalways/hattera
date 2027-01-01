// A review finding's `breaks` quote, checked against the brief (A1). A
// reviewer may call a defect against the brief minor; the quote makes the
// claim auditable, and Hattera, not the reviewer, decides whether it holds.
//
// The quote is matched only against what the work was asked to do: each
// brief's goal, in scope, out of scope, done check and what was settled
// with it (decisions.ts; for a review group, every member brief), and each
// owner's standing rule the reviewed
// work was given with its brief (benchmark fix F2c). Never against the
// result text or the diff, which the reviewed work wrote itself. Each field is matched on its own,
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
import { decisionLine } from "./decisions.ts";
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

/** What a quote is checked against: a brief's goal, scope, done check,
 * what matters and decisions. */
export type QuoteBrief = Pick<DelegateBrief, "goal" | "scopeIn" | "scopeOut" | "doneCheck" | "matters" | "decisions">;

/** An owner's standing rule the reviewed work's brief carried (benchmark
 * fix F2c), checked as one whole field of its own: a reviewer quotes it as
 * it quotes a line of the brief. */
export const ruleQuoteBrief = (rule: string): QuoteBrief => ({ goal: rule, doneCheck: "" });

/** The brief fields a quote may come from; a decision's line, and what was
 * decided and its example on their own. */
export const quoteTargets = (brief: QuoteBrief): string[] =>
  [brief.goal, brief.scopeIn, brief.scopeOut, brief.doneCheck, ...(brief.matters ?? []), ...(brief.decisions ?? []).flatMap((found) => [decisionLine(found), found.decided, found.example])].filter((field): field is string => typeof field === "string" && field.trim().length > 0);

/** A line that starts a list item, a heading or a block quote. */
const ITEM_LINE = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/;
/** A sentence ends at . ! or ? and a space, except after an abbreviation. */
const SENTENCE_END = /(?<!\b(?:e\.g|i\.e|etc|vs|cf|viz|incl|approx|resp|al|fig|ca)\.)(?<=[.!?])\s+/;
/** Words that, dropped from the front of a quote, turn its meaning around
 * or narrow it: not, no, never, without, cannot, only, none, nor, neither,
 * unless, except, and any contraction ending in n't. */
const NEGATION = /(?:^|\s)(?:not|no|never|without|cannot|only|none|nor|neither|unless|except|\w+n't)(?=\s|$)/u;

/** The verification rule in words, the same in every text a reviewer
 * reads (the tool schema, the submit_result guidance, the review bundle
 * and a refusal), so the guidance says exactly what the matcher does. */
export const QUOTE_RULE = "A breaks quote is checked against the brief's goal, scope, done check, what matters and decisions, and each of the owner's standing rules the work was given (as listed with your own brief, unless recorded since), ignoring case, spacing, line breaks, quote marks, dashes, backticks and markdown. "
  + "It verifies when it is: a whole field, list item or sentence, at any length (a whole sentence always verifies); "
  + "a whole run of adjacent clauses of one sentence, of at least 3 words (clauses split at a comma, semicolon or colon, a dash between spaces, and a parenthetical); "
  + "or the last 5 or more words of one clause, ending where the clause ends, that drop no negation from the clause's front "
  + "(not, no, never, without, cannot, only, none, nor, neither, unless, except, or a word ending in n't).";

/** Why a quote did not verify. */
export type QuoteMiss = "not_found" | "clause_too_short" | "tail_too_short" | "dropped_negation" | "fragment";

/** Each miss in words, for the reviewer's refusal. */
export const QUOTE_MISS_TEXT: Record<QuoteMiss, string> = {
  not_found: "not found in the brief",
  clause_too_short: "a run of clauses under 3 words that is not a whole sentence",
  tail_too_short: "the end of a clause under 5 words",
  dropped_negation: "drops a negation from the front of its clause",
  fragment: "stops inside its clause or crosses a clause or sentence boundary",
};
/** The most telling miss first, when a quote is found in several places. */
const MISS_ORDER: readonly QuoteMiss[] = ["dropped_negation", "clause_too_short", "tail_too_short", "fragment", "not_found"];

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
 * the tail of one of its clauses (see checkQuote): null when it is, else
 * the most telling reason it is not, or not_found when it is not there. */
function inSentence(core: string, sentence: Sentence): QuoteMiss | null {
  const { text, starts, ends } = sentence;
  const misses: QuoteMiss[] = [];
  for (let at = text.indexOf(core); at !== -1; at = text.indexOf(core, at + 1)) {
    const end = at + core.length;
    if (isWordChar(text[at - 1]) || isWordChar(text[end])) continue;
    if (starts.has(at) && ends.has(end)) {
      if ((at === 0 && end === text.length) || wordCount(core) >= CLAUSE_MIN_WORDS) return null;
      misses.push("clause_too_short");
      continue;
    }
    // A tail: within one clause, ending where it ends, and it keeps any
    // negation of its line.
    const inside = [...starts, ...ends].some((point) => point > at && point < end);
    if (!ends.has(end) || inside) {
      misses.push("fragment");
      continue;
    }
    const clauseStart = Math.max(...[...starts].filter((point) => point <= at));
    if (NEGATION.test(text.slice(clauseStart, at))) misses.push("dropped_negation");
    else if (wordCount(core) < QUOTE_MIN_WORDS) misses.push("tail_too_short");
    else return null;
  }
  return MISS_ORDER.find((miss) => misses.includes(miss)) ?? "not_found";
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

/** Checks `quote` against `briefs` (A1), each field on its own, after
 * normalisation (QUOTE_RULE says it in words): verified when it is the
 * whole field, a list item or paragraph, or a sentence, at any length; a
 * whole run of adjacent clauses of one sentence of at least
 * CLAUSE_MIN_WORDS words; or at least QUOTE_MIN_WORDS whole words that end
 * where their clause ends, the clause's requirement without its lead-in
 * ("the lead is woken once for the whole group" of "so that the lead is
 * woken once for the whole group"), unless the lead-in holds a negation the
 * quote drops. Otherwise the most telling reason it is not. */
export function checkQuote(quote: string, briefs: ReadonlyArray<QuoteBrief>): { ok: true } | { ok: false; miss: QuoteMiss } {
  const core = quoteCore(quote);
  const misses: QuoteMiss[] = [];
  if (wordCount(core)) {
    for (const brief of briefs) {
      for (const field of quoteTargets(brief)) {
        const { paragraphs, sentences } = briefSentences(field);
        if ([normaliseQuote(field), ...paragraphs].some((unit) => trimUnit(unit) === core)) return { ok: true };
        for (const sentence of sentences) {
          const miss = inSentence(core, sentence);
          if (miss === null) return { ok: true };
          misses.push(miss);
        }
      }
    }
  }
  return { ok: false, miss: MISS_ORDER.find((miss) => misses.includes(miss)) ?? "not_found" };
}

/** Whether `quote` verifies against `briefs` (checkQuote). */
export const quoteInBriefs = (quote: string, briefs: ReadonlyArray<QuoteBrief>): boolean =>
  checkQuote(quote, briefs).ok;
