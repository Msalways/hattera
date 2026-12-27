import { describe, expect, it } from "vitest";

import { mcpLine } from "../mcp-frame.ts";
import { readConnectionMessage, type ConnectionMessage } from "./frame.ts";

const read = (message: unknown) => readConnectionMessage(typeof message === "string" ? message : JSON.stringify(message));
const accepted = (message: unknown): Extract<ConnectionMessage, { ok: true }> => {
  const result = read(message);
  if (!result.ok) throw new Error(result.message);
  return result;
};
const request = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });

describe("what a message asks of a connection", () => {
  it.each([
    [request("tools/call", { name: "send_message", arguments: {} }), { kind: "tool", name: "send_message" }],
    [request("resources/read", { uri: "note://today" }), { kind: "resource", name: "note://today" }],
    [request("prompts/get", { name: "weekly review" }), { kind: "prompt", name: "weekly review" }],
    [request("tools/list"), { kind: "listing" }],
    [request("resources/templates/list"), { kind: "listing" }],
    [request("initialize", { protocolVersion: "2025-06-18" }), { kind: "handshake" }],
    [{ jsonrpc: "2.0", method: "notifications/initialized" }, { kind: "notification" }],
  ])("%j", (message, act) => {
    expect(accepted(message).act).toEqual(act);
  });

  it("passes on a method it does not know, and does not take it for one it does", () => {
    for (const method of ["tasks/result", "contacts/list", "Tools/Call", "constructor"]) {
      expect(accepted(request(method, { a: 1 }))).toMatchObject({ method, act: { kind: "other" }, params: { a: 1 } });
    }
  });

  it("does not look inside a tool that is called call_tool", () => {
    expect(accepted(request("tools/call", { name: "call_tool", arguments: { name: "delete_all" } })).act).toEqual({ kind: "tool", name: "call_tool" });
  });
});

describe("what is sent on", () => {
  it("keeps every number as it was written, and the id", () => {
    const message = accepted('{"jsonrpc":"2.0","id":12345678901234567890,"method":"tools/call","params":{"name":"pay","arguments":{"account":98765432109876543210,"amount":1.0}}}');
    expect(mcpLine(message.id)).toBe("12345678901234567890");
    expect(mcpLine(message.exactParams)).toBe('{"name":"pay","arguments":{"account":98765432109876543210,"amount":1.0}}');
  });

  it("holds only the fields the name was read from, so no other spelling of it travels along", () => {
    expect(accepted(request("tools/call", { name: "read", Name: "delete", arguments: { Name: "kept" }, _meta: { progressToken: 1 } })).exactParams)
      .toEqual({ name: "read", arguments: { Name: "kept" }, _meta: { progressToken: 1 } });
    expect(accepted(request("resources/read", { uri: "note://a", URI: "note://b" })).exactParams).toEqual({ uri: "note://a" });
    expect(accepted(request("prompts/get", { name: "a", NAME: "b", arguments: { x: "1" } })).exactParams).toEqual({ name: "a", arguments: { x: "1" } });
  });
});

describe("what is refused", () => {
  it("a list of requests, whole, even of one", () => {
    expect(read([request("tools/list"), request("tools/call", { name: "send" })])).toMatchObject({ ok: false, id: null, code: -32600 });
    expect(read([request("tools/list")])).toMatchObject({ ok: false, id: null, code: -32600 });
  });

  it("a call that does not say what it calls, by its own id", () => {
    for (const [method, params] of [["tools/call", undefined], ["tools/call", { name: "  " }], ["tools/call", { Name: "send" }], ["resources/read", { uri: 4 }], ["prompts/get", []]] as const) {
      expect(read(request(method, params))).toMatchObject({ ok: false, id: 1, code: -32602 });
    }
  });

  it("a call with no id, whose failure nobody would hear", () => {
    expect(read({ jsonrpc: "2.0", method: "tools/call", params: { name: "send" } })).toMatchObject({ ok: false, id: null, code: -32600 });
    expect(read({ jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "send" } })).toMatchObject({ ok: false, id: null, code: -32600 });
  });

  it("what is not a request at all", () => {
    expect(read("{")).toMatchObject({ ok: false, code: -32700 });
    expect(read('"text"')).toMatchObject({ ok: false, code: -32600 });
    expect(read({ jsonrpc: "2.0", id: 1, result: {} })).toMatchObject({ ok: false, code: -32600 });
  });
});
