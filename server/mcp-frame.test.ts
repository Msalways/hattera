import { describe, expect, it } from "vitest";

import { readAnswer } from "./mcp-frame.ts";

const stream = (...messages: unknown[]) => messages.map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`).join("");
const answer = { jsonrpc: "2.0", id: 7, result: { ok: true } };

describe("the answer in a response body", () => {
  it("is the message with the call's id, in JSON or among others in a stream", () => {
    expect(readAnswer(JSON.stringify(answer), 7)).toEqual(answer);
    const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
    expect(readAnswer(stream(progress, answer, progress), 7)).toEqual(answer);
    expect(readAnswer(`${stream(answer)}data: [DONE]\n\n`, 7)).toEqual(answer);
  });

  it("is never a request or a notification, whatever id it has", () => {
    const asks = { jsonrpc: "2.0", id: 7, method: "elicitation/create", params: {} };
    expect(readAnswer(stream(answer, asks), 7)).toEqual(answer);
    expect(readAnswer(stream(asks), 7)).toBeNull();
    expect(readAnswer(JSON.stringify(asks), 7)).toBeNull();
    expect(readAnswer(stream({ jsonrpc: "2.0", method: "notifications/message", error: { message: "no answer" } }), 7)).toBeNull();
  });

  it("is never the answer to another call", () => {
    for (const other of [{ ...answer, id: 8 }, { ...answer, id: "8" }, { ...answer, id: "07" }, { ...answer, id: null }, { jsonrpc: "2.0", result: {} }]) {
      expect(readAnswer(stream(other), 7), JSON.stringify(other)).toBeNull();
      expect(readAnswer(JSON.stringify(other), 7), JSON.stringify(other)).toBeNull();
    }
    expect(readAnswer(JSON.stringify({ jsonrpc: "2.0", id: 8, error: { code: -1, message: "other" } }), 7)).toBeNull();
  });

  it("may carry the call's id as text, or a text id as a number", () => {
    expect(readAnswer(JSON.stringify({ ...answer, id: "7" }), 7)).toEqual(answer);
    expect(readAnswer(stream({ ...answer, id: 7 }), "7")).toEqual({ ...answer, id: "7" });
    // The id as it was sent comes first.
    expect(readAnswer(stream(answer, { ...answer, id: "7", result: {} }), 7)).toEqual(answer);
  });

  it("is found in a list of messages", () => {
    const other = { ...answer, id: 8 };
    expect(readAnswer(JSON.stringify([other, answer]), 7)).toEqual(answer);
    expect(readAnswer(stream([other, answer]), 7)).toEqual(answer);
    expect(readAnswer(JSON.stringify([other]), 7)).toBeNull();
  });

  it.each(["\n", "\r\n", "\r"])("may run over several data lines of one event (line end %j)", (end) => {
    const lines = JSON.stringify(answer, null, 2).split("\n").map((line) => `data: ${line}`);
    const event = ["event: message", ...lines, "", "data: [DONE]", ""].join(end);
    expect(readAnswer(event, 7)).toEqual(answer);
    // Events with no blank line between them are still separate messages.
    expect(readAnswer([`data: ${JSON.stringify(answer)}`, 'data: {"jsonrpc":"2.0","method":"x"}'].join(end), 7)).toEqual(answer);
  });

  it("is an error without an id, from a server that could not read the call's id", () => {
    const error = { code: -32600, message: "Invalid request" };
    for (const refusal of [{ jsonrpc: "2.0", id: null, error }, { jsonrpc: "2.0", error }]) {
      expect(readAnswer(JSON.stringify(refusal), 7)).toEqual({ jsonrpc: "2.0", id: 7, error });
      expect(readAnswer(stream(refusal), 7)).toEqual({ jsonrpc: "2.0", id: 7, error });
      expect(readAnswer(stream(answer, refusal), 7)).toEqual(answer);
    }
  });

  it("is absent from an empty body, from one with no message, and for a notification", () => {
    for (const body of ["", " \n", "data: [DONE]", "data: {broken", "data: null", "[]"]) expect(readAnswer(body, 7), body).toBeNull();
    expect(readAnswer(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: 1 } }), undefined)).toBeNull();
  });
});
