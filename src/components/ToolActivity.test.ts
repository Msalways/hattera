import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ToolActivity } from "./ToolActivity";

describe("ToolActivity", () => {
  it("starts collapsed with an accessible status and escaped input/output", () => {
    const html = renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Bash", ok: true, input: "echo hi", output: "<script>unsafe()</script>" } }));
    expect(html).toContain("<details");
    expect(html).not.toContain(" open=");
    expect(html).toContain("Bash · Done · Tool details");
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("echo hi");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });
  it("distinguishes running, failed, cancelled and unrecorded output", () => {
    const render = (ok: boolean | undefined, turnActive = true) => renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Read", ok }, turnActive }));
    expect(render(undefined)).toContain("Waiting for the tool to finish");
    expect(render(undefined)).toContain("Running");
    // an ended turn alone does not prove a cancellation
    expect(render(undefined, false)).toContain("No result");
    expect(render(undefined, false)).not.toContain("Cancelled");
    expect(render(undefined, false)).not.toContain("Running");
    expect(renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Read" }, turnState: "cancelled" }))).toContain("Cancelled");
    expect(render(false)).toContain("Failed");
    // S3: a failure with nothing recorded says it failed without a message
    expect(render(false)).toContain("It failed without a message.");
    expect(render(false)).not.toContain("No output was recorded");
    expect(render(true)).toContain("No output was recorded");
  });
  it("shows a duration only when one was measured, and never for a running call", () => {
    const render = (tool: Parameters<typeof ToolActivity>[0]["tool"]) => renderToStaticMarkup(createElement(ToolActivity, { tool }));
    expect(render({ name: "Bash", ok: true, durationMs: 2400 })).toContain("· 2 sec");
    expect(render({ name: "Bash", ok: true })).not.toContain("tool-duration");
    // under 0.1s and zero are not worth showing: never "0 sec"
    expect(render({ name: "Bash", ok: true, durationMs: 0 })).not.toContain("tool-duration");
    expect(render({ name: "Bash", ok: true, durationMs: 40 })).not.toContain("tool-duration");
    expect(render({ name: "Bash", ok: true, durationMs: 40 })).not.toContain("0 sec");
    expect(render({ name: "Bash", durationMs: 900 })).not.toContain("tool-duration");
  });
  it("offers a diff for an edit, or says it is unavailable", () => {
    const withDiff = renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Edit", ok: true, input: "src/a.ts", output: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new" } }));
    expect(withDiff).toContain('data-testid="tool-diff"');
    expect(withDiff).toContain("+new");
    const without = renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Edit", ok: true, input: "src/a.ts" } }));
    expect(without).toContain("Diff unavailable");
    expect(renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Bash", ok: true } }))).not.toContain("Diff unavailable");
  });
  it("puts the status right after the step, not at the far edge (S4)", () => {
    const html = renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Grep", ok: false, input: "{\"pattern\":\"TODO\"}" } }));
    const summary = html.slice(html.indexOf("<summary"), html.indexOf("</summary>"));
    const status = summary.match(/<span[^>]*data-testid="tool-status"[^>]*>/)![0];
    expect(status).not.toContain("ml-auto");
    // the target no longer stretches to push the status away
    expect(summary).not.toMatch(/data-testid="tool-target"[^>]*flex-1|flex-1[^>]*data-testid="tool-target"/);
    expect(summary.indexOf("Grep")).toBeLessThan(summary.indexOf("Failed"));
  });
  it("keeps the tool name whole on one line beside a long command, which is cut instead of wrapped", () => {
    const command = "cd /Users/me/work/plotbook-bench && find . -iname \"*test*\" -not -path \"./node_modules/*\" && echo --- && cat package.json && echo --- && git log --oneline -15 && echo --- && git status";
    const html = renderToStaticMarkup(createElement(ToolActivity, { tool: { name: "Bash", ok: false, summary: command, input: JSON.stringify({ command }) } }));
    const summary = html.slice(html.indexOf("<summary"), html.indexOf("</summary>"));
    const name = summary.match(/<span[^>]*data-testid="tool-name"[^>]*>/)![0];
    const target = summary.match(/<span[^>]*data-testid="tool-target"[^>]*>/)![0];
    // the name may not shrink (that is what stacked "Bash" one letter per line)
    expect(name).toContain("shrink-0");
    expect(name).not.toContain("overflow-wrap");
    // the command stays on one line, cut with an ellipsis, full text on hover
    expect(target).toContain("truncate");
    expect(target).not.toContain("overflow-wrap");
    expect(target).toContain(`title="${command.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"`);
    // the full command is still in Input when the row is opened
    expect(html.slice(html.indexOf("</summary>"))).toContain("plotbook-bench");
  });
});
