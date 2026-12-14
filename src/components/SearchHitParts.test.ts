import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SearchHitName, SearchHitSnippet } from "./SearchHitParts";

describe("a search hit's parts (SB4)", () => {
  it("shows the snippet as plain words with the match marked", () => {
    const snippet = "Here is a full walkthrough of the change.\n\n## Summary The **parser** now";
    const html = renderToStaticMarkup(createElement(SearchHitSnippet, { hit: { snippet, matchStart: snippet.indexOf("walkthrough"), matchLength: 11 } }));
    expect(html).toContain("<mark");
    expect(html).toContain(">walkthrough</mark>");
    expect(html).not.toContain("##");
    expect(html).not.toContain("**");
  });

  it("gives the bot's name room before the conversation title", () => {
    const html = renderToStaticMarkup(createElement(SearchHitName, { name: "Pepper", task: "Please refactor the parser and explain the change" }));
    const name = html.match(/<span[^>]*data-hit-name[^>]*>/)![0];
    const task = html.match(/<span[^>]*data-hit-task[^>]*>/)![0];
    expect(name).toContain("shrink-0");
    expect(task).toContain("min-w-0");
    expect(task).toContain("truncate");
  });
});
