// S-UI-4: the diff paging numbers, on the spike's fixture. A page is 400
// lines, ends at a hunk boundary when one is near, and a jump to a line
// draws enough pages to hold it.
import { describe, expect, it } from "vitest";
import { DIFF_PAGE_LINES, DIFF_PAGE_SLACK, diffFixture, initialPageEnd, nextPageEnd, pageEnd } from "./diff-paging";

const linesOf = (diff: string) => diff.replace(/\n$/, "").split("\n").slice(3).map((text) => ({ text }));

describe("diff paging (S-UI-4)", () => {
  it("the fixture has the lines asked for, in hunks", () => {
    const lines = linesOf(diffFixture(5_000));
    expect(lines).toHaveLength(5_000);
    expect(lines.filter((line) => line.text.startsWith("@@")).length).toBe(Math.ceil(5_000 / 21));
  });

  it("draws 400 lines first, ending at a hunk boundary within the slack", () => {
    const lines = linesOf(diffFixture(5_000));
    const end = initialPageEnd(lines);
    expect(end).toBeGreaterThanOrEqual(DIFF_PAGE_LINES);
    expect(end).toBeLessThan(DIFF_PAGE_LINES + DIFF_PAGE_SLACK);
    expect(lines[end]!.text.startsWith("@@")).toBe(true);
  });

  it("Show more adds a page; the last page stops at the end", () => {
    const lines = linesOf(diffFixture(5_000));
    let shown = initialPageEnd(lines);
    let pages = 1;
    while (shown < lines.length) {
      const next = nextPageEnd(lines, shown);
      expect(next).toBeGreaterThan(shown);
      shown = next;
      pages++;
    }
    expect(shown).toBe(5_000);
    // Pages end at the hunk boundary after 400 (hunks of 21 lines): 420 each.
    expect(pages).toBe(12);
  });

  it("a small diff is one page", () => {
    const lines = linesOf(diffFixture(120));
    expect(initialPageEnd(lines)).toBe(120);
  });

  it("without a hunk boundary near, a page ends at exactly the page size", () => {
    const lines = Array.from({ length: 1_000 }, (_, index) => ({ text: index === 0 ? "@@ -1 +1 @@" : `+line ${index}` }));
    expect(pageEnd(lines, 400)).toBe(400);
  });

  it("a jump to a line far down draws enough pages to hold it", () => {
    const lines = linesOf(diffFixture(5_000));
    const end = initialPageEnd(lines, 2_345);
    expect(end).toBeGreaterThan(2_345);
    expect(end).toBeLessThanOrEqual(2_400 + DIFF_PAGE_SLACK);
  });
});
