import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { ResultsDestination } from "./ResultsDestination";

const bot = {
  id: "pepper", projects: [{ id: "management", name: "OMB management" }],
  tasks: [
    { threadId: "main", title: "Everyday chat" },
    { threadId: "health", title: "Fleet health", projectId: "management" },
    { threadId: "execution", title: "Internal run", routineRunId: "run-1" },
  ],
} as Bot;

describe("routine result destination", () => {
  it("offers the main conversation or another visible one, grouped by folder", () => {
    const html = renderToStaticMarkup(createElement(ResultsDestination, { bot, value: null, onChange: vi.fn() }));
    expect(html).toContain("Send the results to");
    expect(html).toContain('value="" selected=""');
    expect(html).toContain("main conversation");
    expect(html).toContain('label="OMB management"');
    expect(html).toContain("Fleet health");
    expect(html).toContain("Everyday chat");
    expect(html).not.toContain("Internal run");
  });

  it("shows a conversation that is gone instead of silently choosing another", () => {
    const html = renderToStaticMarkup(createElement(ResultsDestination, { bot, value: "deleted-or-foreign", onChange: vi.fn() }));
    expect(html).toContain("A conversation that is gone");
    expect(html).toContain('value="deleted-or-foreign" disabled="" selected=""');
  });
});
