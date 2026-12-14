import { describe, expect, it } from "vitest";
import { plainSnippet } from "./search-snippet";

const hit = (snippet: string, word: string) => ({ snippet, matchStart: snippet.indexOf(word), matchLength: word.length });

describe("plainSnippet (SB4)", () => {
  it("reads a hit's snippet as plain words, the match still marked", () => {
    const parts = plainSnippet(hit("Here is a full walkthrough of the change.\n\n## Summary The **parser** now handles `nested` lists", "walkthrough"));
    expect(parts).toEqual({ before: "Here is a full ", match: "walkthrough", after: " of the change. Summary The parser now handles nested lists" });
  });

  it("keeps the match when it sits inside markup", () => {
    expect(plainSnippet(hit("The **parser** now", "parser"))).toEqual({ before: "The ", match: "parser", after: " now" });
    expect(plainSnippet(hit("see [the docs](https://example.com/docs) here", "docs"))).toEqual({ before: "see the ", match: "docs", after: " here" });
  });

  it("falls back to each side on its own when the match was in markup that reads as nothing", () => {
    const parts = plainSnippet(hit("open [link](https://example.com/parser) and **go**", "parser"));
    expect(parts.match).toBe("parser");
    expect(parts.before).toBe("open link ");
    expect(parts.after).toBe(") and go");
  });
});
