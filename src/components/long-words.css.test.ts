// M2: an unbroken token (a long identifier, a hash, a run of underscores)
// ran past the bubble's right edge: the prose roots let words break nowhere.
// Both message bodies, markdown and plain text, break a word that cannot fit.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const rule = (selector: string) => new RegExp(`(^|\\n|,\\s*)${selector.replace(".", "\\.")}\\s*(,[^{]*)?\\{[^}]*overflow-wrap:\\s*break-word`);

it.each([".chat-md", ".chat-text"])("lets a long word break inside %s", (selector) => {
  expect(css).toMatch(rule(selector));
});
