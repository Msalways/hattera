import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { JumpToLatest } from "./JumpToLatest";

describe("Jump to latest (S7)", () => {
  it("is a small round arrow named in its tooltip, clear of the message box", () => {
    const html = renderToStaticMarkup(createElement(JumpToLatest, { onClick: () => {}, dockHeight: 94 }));
    expect(html).toContain('aria-label="Jump to latest messages"');
    expect(html).toContain('title="Jump to latest"');
    expect(html).toContain("size-8");
    expect(html).toContain("bottom:98px");
    // no wide text pill over the transcript
    expect(html.replace(/<[^>]+>/g, "")).toBe("");
  });
});
