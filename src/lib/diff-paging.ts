// Diff paging (S-UI-4): how much of a diff the Changes tab draws at once,
// so a 5,000-line diff opens without freezing the window.
//
// The numbers come from a fixture-only spike: a generated unified diff
// (`diffFixture`), parsed and drawn by the Changes tab's DiffLines in
// happy-dom, three runs each, on an Apple silicon laptop (2026-12-17):
//
//   lines   bytes     parse    first draw   DOM nodes
//     200    11.5 KB   <1 ms     51 ms          961
//     400    23 KB     <1 ms     61 to 71 ms   1,921
//     800    46 KB     <1 ms    116 to 144 ms  3,845
//   1,600    92 KB     <1 ms    168 to 181 ms  7,693
//   5,000   288 KB     <1 ms    478 to 733 ms 24,045
//
// Parsing is never the cost; drawing is, about 0.1 ms and 5 nodes a line
// after a fixed ~50 ms. So the text comes whole and is drawn a page at a
// time: 400 lines first (well under the 100 ms a click should take), 400
// more per "Show more". A page ends at a hunk boundary when one is near, so
// a hunk is rarely cut in two. A real browser's layout adds to these and
// only the owner's eye can judge the feel; the bound on nodes holds anyway.
//
// A 5,000-line diff is larger than the turn diff's byte bound (256 KB,
// server/checkpoints.ts TURN_DIFF_MAX_BYTES), which says it was cut; the
// branch diff route allows WORKSPACE_FILE_DIFF_MAX_BYTES.

/** Lines drawn when a diff opens, and added by each "Show more". */
export const DIFF_PAGE_LINES = 400;
/** A page may run this far past DIFF_PAGE_LINES to end at a hunk's end. */
export const DIFF_PAGE_SLACK = 80;
/** What one file's branch diff may carry (the spike's 5,000 lines are 288 KB). */
export const WORKSPACE_FILE_DIFF_MAX_BYTES = 1024 * 1024;

const isHunkHeader = (text: string) => text.startsWith("@@");

/** How many lines to draw so that at least `want` are shown, ending at a
 * hunk boundary when one is within the slack. Never more than `total`. */
export function pageEnd(lines: readonly { text: string }[], want: number, slack = DIFF_PAGE_SLACK): number {
  if (want >= lines.length) return lines.length;
  const limit = Math.min(lines.length, want + slack);
  for (let index = want; index < limit; index++) {
    if (isHunkHeader(lines[index]!.text)) return index;
  }
  return want;
}

/** The first page's end, or one big enough to hold the line at `index`
 * (a link to "line 14" opens the diff with that line drawn). */
export function initialPageEnd(lines: readonly { text: string }[], index: number | null = null): number {
  const want = index === null ? DIFF_PAGE_LINES : Math.max(DIFF_PAGE_LINES, Math.ceil((index + 1) / DIFF_PAGE_LINES) * DIFF_PAGE_LINES);
  return pageEnd(lines, want);
}

/** The next page's end after `shown` lines. */
export const nextPageEnd = (lines: readonly { text: string }[], shown: number): number => pageEnd(lines, shown + DIFF_PAGE_LINES);

/** A unified diff of one file with `lines` lines after its header, in hunks
 * of 20 with a mix of added, removed and context lines. The spike's and the
 * tests' fixture. */
export function diffFixture(lines: number, path = "src/big.ts"): string {
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  let written = 0;
  let at = 1;
  while (written < lines) {
    out.push(`@@ -${at},14 +${at},14 @@ export function part${at}() {`);
    written++;
    for (let index = 0; index < 20 && written < lines; index++, written++) {
      out.push(index % 3 === 0 ? `+  const value${index} = compute(${index}, "an added line about as long as code is");`
        : index % 3 === 1 ? `-  const value${index} = compute(${index}, "a removed line");`
          : `   return value${index} + other${index};`);
    }
    at += 40;
  }
  return `${out.join("\n")}\n`;
}
