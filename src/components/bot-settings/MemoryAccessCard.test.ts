import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const { MemoryAccessRows } = await import("./MemoryAccessCard");

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element).replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

describe("MemoryAccessRows (memory eval fix M8)", () => {
  it("shows each granted scope with where, how and whether sensitive facts are read", () => {
    const markup = render(createElement(MemoryAccessRows, {
      grants: [
        { audience: "owner", scope: "personal:owner", mode: "pinned", sensitive: true },
        { audience: "peer", scope: "project:tidepool", mode: "searchable", sensitive: false },
      ],
      busy: false, onChange: () => undefined,
    }));
    expect(markup).toContain('value="personal:owner"');
    expect(markup).toContain('value="project:tidepool"');
    expect(markup).toContain("Your conversations");
    expect(markup).toContain("Conversations with others");
    expect(markup).toContain("Always loaded");
    expect(markup).toContain("Sensitive facts");
    expect(markup.match(/type="checkbox" checked=""/g)).toHaveLength(1);
  });

  it("says plainly when the bot reads no memory", () => {
    expect(render(createElement(MemoryAccessRows, { grants: [], busy: false, onChange: () => undefined }))).toContain("Nothing: this bot reads no memory.");
  });
});
