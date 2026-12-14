// @vitest-environment happy-dom
// M8: a footnote reference scrolls to its own message's note and leaves the
// address alone (the app routes on it); the note's back link returns.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatMarkdown } from "./ChatMarkdown";

it("scrolls to the note in place and back again", () => {
  const scrolled: string[] = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) { scrolled.push(this.id); });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const text = "It works[^1].\n\n[^1]: Since version 2.";
  flushSync(() => root.render(createElement("div", null, createElement(ChatMarkdown, { text }), createElement(ChatMarkdown, { text }))));
  const before = location.href;
  const refs = container.querySelectorAll<HTMLAnchorElement>("sup a");
  const notes = container.querySelectorAll<HTMLLIElement>("section[data-footnotes] li");
  refs[1]!.click();
  expect(scrolled).toEqual([notes[1]!.id]);
  notes[1]!.querySelector<HTMLAnchorElement>("a")!.click();
  expect(scrolled[1]).toBe(refs[1]!.id);
  expect(location.href).toBe(before);
  flushSync(() => root.unmount());
  container.remove();
});
