import { describe, expect, it } from "vitest";

import { readConnectionMessage, readNotification, toolFailed, type AcceptedMessage } from "./frame.ts";

const read = (message: unknown) => readConnectionMessage(typeof message === "string" ? message : JSON.stringify(message));
const accepted = (message: unknown): AcceptedMessage => {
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
      expect(accepted(request(method, { a: 1 }))).toMatchObject({ method, act: { kind: "other" }, params: '{"a":1}' });
    }
  });

  it("says itself which protocol is spoken here, whatever the app speaks", () => {
    expect(readConnectionMessage(JSON.stringify(request("server/discover", {})))).toMatchObject({ ok: false, id: "1", code: -32601 });
  });

  it("does not look inside a tool that is called call_tool", () => {
    expect(accepted(request("tools/call", { name: "call_tool", arguments: { name: "delete_all" } })).act).toEqual({ kind: "tool", name: "call_tool" });
  });
});

describe("what is sent on", () => {
  it("keeps every number as it was written, and the id", () => {
    const message = accepted('{"jsonrpc":"2.0","id":12345678901234567890,"method":"tools/call","params":{"name":"pay","arguments":{"account":98765432109876543210,"amount":1.0}}}');
    expect(message.id).toBe("12345678901234567890");
    expect(message.params).toBe('{"name":"pay","arguments":{"account":98765432109876543210,"amount":1.0}}');
  });

  it("holds only the fields the name was read from, so no other spelling of it travels along", () => {
    expect(accepted(request("tools/call", { name: "read", Name: "delete", arguments: { Name: "kept" }, _meta: { progressToken: 1 } })).params)
      .toBe('{"name":"read","arguments":{"Name":"kept"},"_meta":{"progressToken":1}}');
    expect(accepted(request("resources/read", { uri: "note://a", URI: "note://b" })).params).toBe('{"uri":"note://a"}');
    expect(accepted(request("prompts/get", { name: "a", NAME: "b", arguments: { x: "1" } })).params).toBe('{"name":"a","arguments":{"x":"1"}}');
  });

  it("is what was named, however the name is spelled or repeated", () => {
    const message = accepted('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","\\u006eame":"delete","arguments":{}}}');
    expect(message.act).toEqual({ kind: "tool", name: "delete" });
    expect(message.params).toBe('{"name":"delete","arguments":{}}');
  });

  it("can carry another progress token, in the place of the client's own", () => {
    for (const method of ["tools/call", "tasks/result"]) {
      const { progress } = accepted(`{"jsonrpc":"2.0","id":1,"method":"${method}","params":{"name":"a","_meta":{"x":1.0,"progressToken":12345678901234567890}}}`);
      expect(progress?.token).toBe("12345678901234567890");
      expect(progress?.paramsWith("ours")).toBe('{"name":"a","_meta":{"x":1.0,"progressToken":"ours"}}');
    }
    expect(accepted(request("tools/call", { name: "a", arguments: { _meta: { progressToken: 1 } } })).progress).toBeUndefined();
    // Only a string or a number is a token. Anything else would come back in
    // each notice of progress, unchecked.
    for (const token of ['{"a":]', "[1.]", "null", "1.2.3", "{}"]) {
      const odd = accepted(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","_meta":{"progressToken":${token}}}}`);
      expect([odd.progress, odd.params]).toEqual([undefined, `{"name":"a","_meta":{"progressToken":${token}}}`]);
    }
  });

  it("names the request a cancellation is about", () => {
    const about = (requestId: unknown) => accepted({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }).cancels;
    expect([about(5), about("5"), about({})]).toEqual(["number:5", "string:5", undefined]);
  });
});

describe("what is refused", () => {
  it("a list of requests, whole, even of one", () => {
    expect(read([request("tools/list"), request("tools/call", { name: "send" })])).toMatchObject({ ok: false, id: "null", code: -32600 });
    expect(read([request("tools/list")])).toMatchObject({ ok: false, id: "null", code: -32600 });
  });

  it("a call that does not say what it calls, by its own id", () => {
    for (const [method, params] of [["tools/call", undefined], ["tools/call", { name: "  " }], ["tools/call", { Name: "send" }], ["resources/read", { uri: 4 }], ["prompts/get", []]] as const) {
      expect(read(request(method, params))).toMatchObject({ ok: false, id: "1", code: -32602 });
    }
  });

  it("a call with no id, whose failure nobody would hear", () => {
    expect(read({ jsonrpc: "2.0", method: "tools/call", params: { name: "send" } })).toMatchObject({ ok: false, id: "null", code: -32600 });
    expect(read({ jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "send" } })).toMatchObject({ ok: false, id: "null", code: -32600 });
  });

  it("what is not a request at all", () => {
    expect(read("{")).toMatchObject({ ok: false, code: -32700 });
    expect(read('"text"')).toMatchObject({ ok: false, code: -32600 });
    expect(read({ id: 1, method: "tools/list" })).toMatchObject({ ok: false, code: -32600 });
    expect(read({ ...request("tools/list"), id: { a: 1 } })).toMatchObject({ ok: false, code: -32600 });
    expect(read({ jsonrpc: "2.0", id: 1, result: {} })).toMatchObject({ ok: false, code: -32600 });
  });
});

describe("what comes back", () => {
  it("names a notification, and gives progress the client's own token", () => {
    expect(readNotification('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}')).toEqual({ method: "notifications/tools/list_changed" });
    const { progress } = readNotification('{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"ours","progress":1.0}}')!;
    expect(progress?.token).toBe("ours");
    expect(progress?.lineWith("7")).toBe('{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":7,"progress":1.0}}');
    expect(readNotification("not json")).toBeUndefined();
  });

  it("says whether a tool failed only by the answer's own field", () => {
    expect(toolFailed('{"content":[],"isError":true}')).toBe(true);
    for (const result of ['{"content":[],"isError":false}', '{"structuredContent":{"isError":true}}', '{"content":[{"text":"\\"isError\\":true"}]}', "null"]) expect(toolFailed(result)).toBe(false);
  });
});

// Parsing one of these held the server up for 1.5 to 9 seconds. Measured with
// this reader: about 0.1 s. The limit leaves room for a slow test machine.
describe("a message of 30 MB does not hold the server up, whatever is in it", () => {
  const size = 30 * 1024 * 1024;
  const filled = (unit: string) => `[${unit.repeat(size / unit.length - 1)}${unit.replace(/,$/, "")}]`;
  it.each([
    ["numbers", () => filled("1.0,")], ["lists", () => filled("[],")], ["short strings", () => filled('"",')], ["wide text", () => filled('"漢",')],
    ["depth", () => "[".repeat(size / 2) + "]".repeat(size / 2)], ["a file", () => `"${"QUJD".repeat(size / 4)}"`],
  ])("%s", (_what, content) => {
    const inside = content();
    const text = Buffer.from(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send","arguments":${inside},"_meta":{"progressToken":1}}}`).toString();
    const result = Buffer.from(`{"content":${inside},"isError":true}`).toString();
    const start = performance.now();
    expect(accepted(text).progress!.paramsWith("ours").length).toBeGreaterThan(inside.length);
    const there = performance.now();
    expect(toolFailed(result)).toBe(true);
    const back = performance.now();
    expect(there - start).toBeLessThan(800);
    expect(back - there).toBeLessThan(800);
  });
});
