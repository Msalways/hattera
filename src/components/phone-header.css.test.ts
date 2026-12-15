// QW-4: the Hattera skin's phone header (styles.css). The chat header shows
// the bot's face and name, never the brand logo the chips used to overlap,
// and the menu button takes the navigation ink only over that dark chat
// header: over the light team map or room header a light button was
// invisible, leaving no way back to the menu.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A Windows checkout may hand the stylesheet over with CRLF line endings;
// the rules below are matched by their LF line structure.
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const phone = css.slice(css.indexOf("@media (max-width: 767px) {\n  [data-skin=\"hattera\"] [data-hattera-chat-header]"));
const block = phone.slice(0, phone.indexOf("\n}\n"));

describe("the Hattera skin's phone header", () => {
  it("keeps the bot's identity in the chat header and draws no brand logo", () => {
    expect(block).not.toMatch(/\[data-chathead-identity\][^{]*\{[^}]*display:\s*none/);
    expect(css).not.toContain("hattera-mobile-brand");
  });

  it("keeps the header one row in every skin, the name taking the free width", () => {
    expect(block).toMatch(/\n  \[data-chathead-row\] \{ flex-wrap: nowrap; \}/);
    expect(block).toMatch(/\n  \[data-chathead-identity\] \{[^}]*flex: 1 1 auto/);
  });

  it("lightens the menu button only beside the dark chat header", () => {
    const rule = /([^\n{}]*\[data-mobile-menu\][^{]*)\{[^}]*color:\s*var\(--nav-ink\)/.exec(block);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain(":has(~ * [data-hattera-chat-header])");
  });
});
