// Which answers may hold from now on, by the input a tool says it takes.
import { describe, expect, it } from "vitest";

import { answerKey } from "./tool-input.ts";

const text = { type: "string" };
const input = (properties: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ type: "object", properties, ...over });
const name = (properties: Record<string, unknown>, args?: Record<string, unknown>, over?: Record<string, unknown>) => answerKey("file_card", input(properties, over), args)?.name;

describe("an answer that holds from now on", () => {
  it("is about the tool, where the input says all there is", () => {
    for (const properties of [{}, { title: text, count: { type: "integer" }, tags: { type: "array", items: text } }, { url: text, query: text, country_code: text },
      { card: { type: "object", properties: { title: text } } }, { labels: { type: "object" } }, { due: { anyOf: [text, { type: "null" }] } }]) {
      expect(name(properties), JSON.stringify(properties)).toBe("file_card");
    }
    expect(name({ title: text }, { title: "a" }, { additionalProperties: false })).toBe("file_card");
  });

  it("is not given where the input is missing, open or cannot be read", () => {
    for (const bad of [undefined, null, true, "text", [], {}, { type: "object" }, { properties: [] }, input({}, { additionalProperties: true }), input({}, { additionalProperties: {} }),
      input({}, { additionalProperties: text }), input({}, { patternProperties: { a: text } }), input({ a: "text" }), input({ a: { $ref: "https://example.com/a" } }), input({ a: { $ref: "#/$defs/a" } }), input({ a: { anyOf: 1 } }),
      input({ a: { $ref: "#/$defs/a" } }, { $defs: { a: { $ref: "#/$defs/a" } } }), input({ a: { $ref: "#/$defs/a" } }, { $defs: { a: input({ next: { $ref: "#/$defs/a" } }) } })]) {
      expect(answerKey("file_card", bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(name({ title: text }, { title: "a", other: 1 })).toBeUndefined();
    for (const args of ["text", 7, null, []]) expect(answerKey("file_card", input({}), args)).toBeUndefined();
  });

  it("is not given for text that is an instruction, at any depth", () => {
    for (const field of ["sql", "jql", "graphqlQuery", "code", "source_code", "script", "command", "cmd", "python_code", "expression", "filterExpr", "shell", "bash", "javascript", "eval_text", "snippet", "statement", "statements", "endpoint", "webhook_url", "callback"]) {
      expect(name({ [field]: text }), field).toBeUndefined();
      expect(name({ [field]: { anyOf: [text, { type: "null" }] } }), field).toBeUndefined();
      expect(name({ steps: { type: "array", items: input({ [field]: { type: "array", items: text } }) } }), field).toBeUndefined();
      expect(name({ [field]: { type: "boolean" } }), field).toBe("file_card");
    }
    expect(name({ step: { $ref: "#/$defs/step" } }, {}, { $defs: { step: input({ sql: text, next: { $ref: "#/$defs/step" } }) } })).toBeUndefined();
    expect(name({ query: { ...text, description: "A SQL query" } })).toBeUndefined();
    expect(name({ query: text, variables: { type: "object" } })).toBeUndefined();
    for (const address of ["path", "url", "uri"]) expect(name({ method: { enum: ["GET", "POST"] }, [address]: text }, { method: "GET" }), address).toBeUndefined();
  });

  it("is not given for a call that is passed on", () => {
    const anything = [{ type: "object" }, {}, true, { type: "object", properties: {}, additionalProperties: true }, { type: "array" }, { type: ["object", "null"] }];
    for (const open of anything) {
      for (const field of ["action", "operation", "tool_slug", "toolName", "method", "function"]) expect(name({ [field]: text, data: open }, { [field]: "a" }), `${field} ${JSON.stringify(open)}`).toBeUndefined();
    }
    for (const field of ["arguments", "args", "kwargs", "params", "parameters"]) {
      for (const open of [...anything, text]) expect(name({ id: text, [field]: open }), `${field} ${JSON.stringify(open)}`).toBeUndefined();
    }
    expect(name({ id: text, params: input({ title: text }) })).toBe("file_card");
    expect(name({ calls: { type: "array", items: input({ action: { enum: ["a", "b"] } }) } })).toBeUndefined();
  });

  it("is given for each operation of a tool that names it", () => {
    const action = { type: "string", enum: ["create", "delete"] };
    expect(name({ action, data: { type: "object" } }, { action: "create" })).toBe('["file_card",["action","create"]]');
    expect(name({ action }, { action: "delete" })).toBe('["file_card",["action","delete"]]');
    for (const field of ["operation", "op", "method", "tool", "function", "procedure", "command", "cmd", "action_name", "tool_slug", "actionId", "operation_type", "function_key"]) {
      expect(name({ [field]: action }, { [field]: "create" }), field).toBe(`["file_card",["${field}","create"]]`);
    }
    expect(name({ action })).toBe('["file_card",["action",null]]');
    expect(name({ action, method: { const: "x" } }, { action: "create", method: "x" })).toBe('["file_card",["action","create"],["method","x"]]');
    expect(name({ action: text }, { action: "anything" })).toBe('["file_card",["action","anything"]]');
    expect(name({ action: text }, { action: 7 })).toBeUndefined();
    for (const other of ["CREATE", "archive", 1, ["create"]]) expect(name({ action }, { action: other })).toBeUndefined();
  });

  it("ends when the shape changes, and not when only its explanations or their order do", () => {
    const key = (value: object, tool = "file_card") => answerKey(tool, value)?.input;
    const one = key(input({ title: { ...text, maxLength: 9 }, due: text }));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(key({ properties: { due: { ...text, description: "When" }, title: { title: "Title", maxLength: 9, type: "string" } }, type: "object", description: "A card" })).toBe(one);
    for (const other of [input({ title: { ...text, maxLength: 10 }, due: text }), input({ title: { ...text, maxLength: 9 } }), input({ title: { ...text, maxLength: 9 }, due: text }, { required: ["due"] }),
      input({ title: { ...text, maxLength: 9 }, due: text, description: text })]) expect(key(other), JSON.stringify(other)).not.toBe(one);
    expect(key(input({ title: { ...text, maxLength: 9 }, due: text }), "file_box")).not.toBe(one);
  });
});
