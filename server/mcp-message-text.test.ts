import { describe, expect, it } from "vitest";

import { isJson, oneLine, textField, textMessages } from "./mcp-message-text.ts";

const parses = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };

describe("what is JSON", () => {
  const samples = [
    "", " ", "null", " true ", "false", "nul", "0", "-0", "01", "-", "1.", ".5", "1.5e+3", "1e", "1E5", "+1", "NaN", "0x1", "1 2",
    '""', '"a', '"\\u00e9\\n"', '"\\u00g9"', '"\\x"', '"\t"', '"\\"', "'a'", '"\u2028"',
    "[]", "[ ]", "[1,]", "[,1]", "[1 2]", "[1,2", "[[],{}]", "[}", '{"a":[}]}', "]",
    "{}", "{ }", '{"a":1}', '{"a" : [1 , {"b" : null}] , "c":"d"}', '{"a":1,}', '{"a"}', '{"a":}', "{a:1}", '{"a":1 "b":2}', '{,"a":1}', '{"a":1}}', '{1:2}',
  ];
  it("is what JSON.parse takes", () => {
    for (const text of samples) expect([text, isJson(text)]).toEqual([text, parses(text)]);
  });

  it("is what JSON.parse takes, also when a character of it is changed", () => {
    const whole = '{"a":[1,-2.5e-7,{"b":"c\\n\\u00e9 \\"d\\""}],"e":{},"f":[true,false,null,[[]]]}';
    const marks = [..."{}[],:\"\\ 0-.eEtu\n", ""];
    for (let at = 0; at < whole.length; at += 1) {
      for (const mark of marks) {
        for (const kept of [0, 1]) {
          const text = whole.slice(0, at) + mark + whole.slice(at + kept);
          if (isJson(text) !== parses(text)) expect([text, isJson(text)]).toEqual([text, parses(text)]);
        }
      }
    }
  });

  it("ends at a depth no real message has", () => {
    const nested = (depth: number) => `${"[".repeat(depth)}1${"]".repeat(depth)}`;
    expect(isJson(nested(1_000))).toBe(true);
    expect(isJson(nested(1_001))).toBe(false);
    expect(isJson(nested(10_000_000))).toBe(false);
  });
});

describe("the messages in a text", () => {
  it("are read without building what may be large, one or several at once", () => {
    const result = '{"n":[12345678901234567890,\n1.50],"s":"\u2028"}';
    const kept = '{"n":[12345678901234567890, 1.50],"s":"\\u2028"}';
    expect(textMessages(` {"jsonrpc":"2.0","id":7,"result":${result}} `)).toEqual([{ id: 7, result: kept }]);
    const notice = '{"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1.0}}';
    expect(textMessages(`[${notice}, {"id":"a","result":1}, {"id":[1],"error":{"code":-32602,"message":"no","data":[[]]}}]`)).toEqual([
      { method: "notifications/progress", line: notice }, { id: "a", result: "1" }, { id: {}, error: { code: -32602, message: "no" } },
    ]);
    expect(textMessages('{"id":1,"error":"broken"}')).toEqual([{ id: 1, error: { code: undefined, message: undefined } }]);
    // A list is read as JSON.parse reads it, and only its objects are messages.
    expect(textMessages(`[7, "a", null, [${notice}], {"id":1,"result":2}, true]`)).toEqual([{ id: 1, result: "2" }]);
    for (const broken of ['[{"id":1,"result":2},]', '[{"id":1,"result":2}', '[{"id":1,"result":2} {"id":2}]', '[{"id":1,"result":2}] 1', "[]"]) expect(textMessages(broken)).toEqual([]);
    for (const none of ["", "7", '"a"', '{"id":1,"result":[}]}', '{"id":1,"result":[1.]}']) expect(textMessages(none)).toEqual([]);
  });

  it("are one line each, with every value as it was", () => {
    const text = '{\r\n  "a": "b\\nc\u2029",\n  "d": [1.0]\n}';
    expect(oneLine(text)).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(JSON.parse(oneLine(text))).toEqual(JSON.parse(text));
    expect(textField('{"protocolVersion":"2025-06-18","x":1}', "protocolVersion")).toBe("2025-06-18");
    expect(textField('{"x":1}', "x")).toBeUndefined();
  });
});
