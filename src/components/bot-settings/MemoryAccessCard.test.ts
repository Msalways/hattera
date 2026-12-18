import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const { MemoryAccessRows, scopeLabel } = await import("./MemoryAccessCard");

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
    expect(markup).toContain("Your personal memory");
    expect(markup).toContain("Project tidepool");
    expect(markup).toContain("Your conversations");
    expect(markup).toContain("Conversations with others");
    expect(markup).toContain("Always loaded");
    expect(markup).toContain("Sensitive facts");
    expect(markup.match(/type="checkbox" checked=""/g)).toHaveLength(1);
  });

  it("names each scope in plain words and keeps the raw scope only as a tooltip or detail", () => {
    const markup = render(createElement(MemoryAccessRows, {
      grants: [
        { audience: "owner", scope: "project:{project}", mode: "searchable", sensitive: false },
        { audience: "owner", scope: "role:{role}", mode: "searchable", sensitive: false },
        { audience: "owner", scope: "run:{run}", mode: "searchable", sensitive: false },
        { audience: "owner", scope: "work_prefs:owner", mode: "pinned", sensitive: false },
        { audience: "owner", scope: "project:tidepool", mode: "searchable", sensitive: false },
      ],
      projectNames: new Map([["tidepool", "Tidepool"]]),
      busy: false, onChange: () => undefined,
    }));
    for (const name of ["This bot's project", "Its role's notes", "The current run", "Your work preferences", "Project Tidepool"]) expect(markup).toContain(name);
    // The raw form is never the text the owner reads: only a title or the scope id detail.
    for (const raw of ["project:{project}", "role:{role}", "run:{run}", "work_prefs:owner", "project:tidepool"]) {
      expect(markup).toContain(`title="${raw}"`);
      expect(markup).not.toContain(`>${raw}<`);
    }
    expect(markup).toContain("Scope id");
  });

  it("gives every scope kind a plain name, and falls back to the raw scope only for one it cannot read", () => {
    const names = new Map([["harbor", "Harbor"]]);
    expect(scopeLabel("personal:owner", names)).toBe("Your personal memory");
    expect(scopeLabel("work_prefs:owner", names)).toBe("Your work preferences");
    expect(scopeLabel("project:{project}", names)).toBe("This bot's project");
    expect(scopeLabel("project:harbor", names)).toBe("Project Harbor");
    expect(scopeLabel("project:*", names)).toBe("Every project");
    expect(scopeLabel("role:{role}", names)).toBe("Its role's notes");
    expect(scopeLabel("role:builder", names)).toBe("Notes of the builder role");
    expect(scopeLabel("run:{run}", names)).toBe("The current run");
    expect(scopeLabel("peer:{peer}", names)).toBe("The other person's own memory");
    expect(scopeLabel("peer:*", names)).toBe("Every peer's memory");
    expect(scopeLabel("legacy:*", names)).toBe("Old memory notes of every bot");
    expect(scopeLabel("weird", names)).toBe("weird");
  });

  it("says plainly when the bot reads no memory", () => {
    expect(render(createElement(MemoryAccessRows, { grants: [], busy: false, onChange: () => undefined }))).toContain("Nothing: this bot reads no memory.");
  });
});
