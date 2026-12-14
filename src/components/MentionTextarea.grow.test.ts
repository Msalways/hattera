// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MentionTextarea } from "./MentionTextarea";

// happy-dom does no layout: the draft's height is whatever scrollHeight says.
let contentHeight = 0;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => contentHeight);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("grows with the draft past six lines, leaving the cap to CSS, and shrinks back when it empties", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const inputRef = createRef<HTMLTextAreaElement>();
  const render = (value: string) => flushSync(() => root.render(createElement(MentionTextarea, {
    inputRef, peers: [], value, onChange: () => {}, style: { lineHeight: "24px" },
  })));
  contentHeight = 24 * 14;
  render("line\n".repeat(14));
  // fourteen lines are 336px; the old JS cap stopped at six (144px)
  expect(inputRef.current!.style.height).toBe("336px");
  contentHeight = 24;
  render("");
  expect(inputRef.current!.style.height).toBe("24px");
  flushSync(() => root.unmount());
});
