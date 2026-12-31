import { describe, expect, it } from "vitest";
import { KeptAnswers } from "../../kept-answers.ts";
import { THIS_ACTION } from "../../../shared/lasting-allow.ts";
import { searchedCall } from "./searched-call.ts";

const searched = new Set(["mail"]);
const input = { name: "send_email", arguments: { to: "a@example.test" } };

describe("a request on a plugin whose tools Hattera searches", () => {
  it.each([
    ["mcp__mail__call_tool", input],
    ["call_tool (mail MCP Server)", input],
    ["mail_call_tool", input],
    ["mail/call_tool", { arguments: input }],
    ["call_tool", { server_name: "mail", tool_name: "call_tool", arguments: input }],
    ["call_tool", { name: "call_tool", arguments: input }],
    ["call_tool", { name: "mail", args: input }],
  ])("is about the tool that runs, as %s", (title, rawInput) => {
    const call = searchedCall({ kind: "other", title, rawInput }, searched);
    expect(call).toMatchObject({ kind: "runs", tool: "send_email", input: input.arguments });
    // So the rule that a send is always asked about still holds.
    const names = call?.kind === "runs" ? call.names : [];
    expect(names).toContain("send_email");
    expect(names).not.toContain("call_tool");
    const offers = (some: string[] | null) => new KeptAnswers().forEngine("acp").offers({ threadId: "t" }, { tool: "other", input: {}, keys: ["k"], summary: "", names: some }, [THIS_ACTION]).length;
    expect(offers(names)).toBe(0);
    expect(offers(names!.map((name) => (name === "send_email" ? "list_threads" : name)))).toBe(1);
  });

  it("names no tool when the request does not say which one runs", () => {
    for (const rawInput of [undefined, {}, { arguments: {} }, { name: "call_tool" }]) {
      expect(searchedCall({ kind: "other", title: "call_tool (mail)", rawInput }, searched)).toMatchObject({ kind: "runs", tool: undefined, names: null });
    }
  });

  it("is a look at the list only when the plugin and the tool are both named, and nothing else", () => {
    for (const title of ["mcp__mail__search_tools", "search_tools (mail)", "mail_describe_tool", "mail: search_tools"]) {
      expect(searchedCall({ kind: "other", title, rawInput: { query: "send" } }, searched)).toEqual({ kind: "reads" });
    }
    for (const title of ["search_tools", "mcp__other__search_tools", "search_tools (mail) and delete it", "Search tools"]) {
      expect(searchedCall({ kind: "other", title, rawInput: {} }, searched)).toBeNull();
    }
  });

  it("is nothing else: another tool, a command, or a chat with no searched plugin", () => {
    expect(searchedCall({ kind: "other", title: "mcp__mail__list_threads", rawInput: {} }, searched)).toBeNull();
    expect(searchedCall({ kind: "execute", title: "mail_call_tool", rawInput: { command: "mail_call_tool" } }, searched)).toBeNull();
    expect(searchedCall({ kind: "other", title: "recall_tool", rawInput: input }, searched)).toBeNull();
    expect(searchedCall({ kind: "other", title: "mcp__mail__call_tool", rawInput: input }, new Set())).toBeNull();
  });
});
