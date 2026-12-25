import { describe, expect, it } from "vitest";
import { KeptAnswers } from "../../kept-answers.ts";
import { THIS_ACTION } from "../../../shared/lasting-allow.ts";
import { acpToolNames } from "./tool-name.ts";

const engine = new KeptAnswers().forEngine("acp");
/** Whether a request like this may be given a lasting yes. */
const mayLast = (toolCall: Record<string, unknown>) =>
  engine.offers({ threadId: "t" }, { tool: "other", input: {}, keys: ["k"], summary: "", names: acpToolNames(toolCall) }, [THIS_ACTION]).length > 0;

describe("the tool an ACP request names", () => {
  it.each([
    "mcp__mail__send_email", "mcp:mail/send_email", "mcp.mail.send_email", "mcp: mail send_email", "mail__send_email", "mail/send_email",
    "mail: send_email", "send_email (mail)", "send_email (mail MCP Server)", "send_email", "mcp__composio__GMAIL_SEND_EMAIL", "Send an email to Ada",
  ])("is a send as %s, so it gets no lasting yes", (title) => {
    expect(mayLast({ kind: "other", title, rawInput: { to: "a" } })).toBe(false);
    expect(mayLast({ kind: "fetch", title, rawInput: { url: "https://mail.example" } })).toBe(false);
  });

  it.each(["mcp:mail/list_threads", "list_threads (mail)", "mail__list_threads", "list_threads"])("is not one as %s", (title) => {
    expect(mayLast({ kind: "other", title, rawInput: {} })).toBe(true);
  });

  it("is read from the input when the title is only a sentence", () => {
    expect(mayLast({ kind: "other", title: "Working on it", rawInput: { tool_name: "list_threads" } })).toBe(true);
    expect(mayLast({ kind: "other", title: "Working on it", rawInput: { tool_name: "send_email" } })).toBe(false);
  });

  it("is unknown when nothing names it, which gets no lasting yes", () => {
    for (const toolCall of [{ kind: "other", title: "Run a tool", rawInput: { a: 1 } }, { kind: "execute", title: "Do the thing" }, {}, { title: "" }]) {
      expect(acpToolNames(toolCall)).toBeNull();
      expect(mayLast(toolCall)).toBe(false);
    }
  });

  it("is the kind for a native action, whatever its file or command is called", () => {
    expect(mayLast({ kind: "execute", title: "git commit -m post", rawInput: { command: "git commit -m post" } })).toBe(true);
    expect(mayLast({ kind: "execute", title: "`npm test`", rawInput: { command: "npm test" } })).toBe(true);
    expect(mayLast({ kind: "edit", title: "Edit src/post.ts", rawInput: { file_path: "/work/src/post.ts" } })).toBe(true);
    expect(mayLast({ kind: "edit", title: "post.ts", locations: [{ path: "/work/post.ts" }] })).toBe(true);
    expect(mayLast({ kind: "fetch", title: "Fetch https://example.com/post", rawInput: { url: "https://example.com/post" } })).toBe(true);
    expect(mayLast({ kind: "execute", title: "mcp:mail/send_email", rawInput: { command: "x" } })).toBe(false);
  });
});
