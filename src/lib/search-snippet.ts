// A search hit's snippet is the stored message text around the match, so a
// reply's Markdown came with it ("## Summary The **parser** ..."). Lists read
// it as plain words, the way the sidebar previews a message (plain-preview),
// with the match still marked (SB4).
import { plainPreviewText } from "./plain-preview";

const OPEN = "";
const CLOSE = "";

export interface SnippetParts { before: string; match: string; after: string }

/** The snippet in three plain parts: before the match, the match, after. */
export function plainSnippet(hit: { snippet: string; matchStart: number; matchLength: number }): SnippetParts {
  const { snippet, matchStart, matchLength } = hit;
  const rawBefore = snippet.slice(0, matchStart);
  const rawMatch = snippet.slice(matchStart, matchStart + matchLength);
  const rawAfter = snippet.slice(matchStart + matchLength);
  // Mark the match, read the whole snippet as plain text, and find the
  // marks again: Markdown around and across the match reads as it should.
  const plain = plainPreviewText(unfold(`${rawBefore}${OPEN}${rawMatch}${CLOSE}${rawAfter}`));
  const open = plain.indexOf(OPEN);
  const close = plain.indexOf(CLOSE);
  if (open >= 0 && close > open && plain.indexOf(OPEN, open + 1) < 0) {
    return { before: plain.slice(0, open), match: plain.slice(open + 1, close), after: plain.slice(close + 1) };
  }
  // The match was inside markup that reads as nothing (a link's address):
  // each side on its own, the match as typed.
  return {
    before: spaced(unfold(rawBefore.replace(/\[([^\]]*)\]\([^)]*$/, "$1 "))),
    match: rawMatch,
    after: spaced(unfold(rawAfter)),
  };
}

/** The server folds a snippet's whitespace to single spaces, so the line
 * starts plainPreviewText reads a heading or a table row by are gone. The
 * marks still in the text are read here: a heading's hashes, a table's rule
 * and the pipes between its cells. */
function unfold(text: string): string {
  return text
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?\s*)?/g, " ")
    .replace(/\s*\|\s*/g, " ");
}

/** plainPreviewText, keeping one space where the text had space at an end:
 * a part's edge is the match's edge, and its space is part of the reading. */
function spaced(text: string): string {
  const plain = plainPreviewText(text);
  const lead = /^\s/.test(text) && plain ? " " : "";
  const tail = /\s$/.test(text) && plain ? " " : "";
  return `${lead}${plain}${tail}`;
}
