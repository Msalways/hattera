// C9: iOS Safari zooms the whole page when a text field under 16px takes
// focus. On touch screens every text field, and the message box's mention
// mirror that must keep the textarea's metrics, is drawn at 16px or more.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const start = css.indexOf("/* C9 touch text fields");
const block = css.slice(start, css.indexOf("\n}\n", start));

describe("text fields on touch screens", () => {
  it("draws text fields at 16px or more on a coarse pointer, outside any layer so it beats the size utilities", () => {
    expect(start).toBeGreaterThan(-1);
    expect(block).toContain("@media (pointer: coarse)");
    expect(block).toMatch(/textarea/);
    expect(block).toMatch(/input:not\(\[type="checkbox"\]/);
    expect(block).toMatch(/font-size:\s*max\(16px, 1em\)/);
    // every @layer block in the sheet starts after this rule, so it is unlayered
    expect(css.indexOf("@layer")).toBeGreaterThan(start);
  });

  it("keeps the mention mirror on the textarea's font size", () => {
    expect(block).toMatch(/\.mention-editor-mirror[^{]*\{[^}]*font-size:\s*16px/);
  });
});
