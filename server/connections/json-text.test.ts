import { describe, expect, it } from "vitest";

import { jsonFields } from "./json-text.ts";

/** What the reader finds, parsed: to compare with JSON.parse. */
const read = (text: string) => {
  const fields = jsonFields(text);
  return fields && Object.fromEntries([...fields].map(([name, { start, end }]) => [name, JSON.parse(text.slice(start, end))]));
};

describe("reading fields out of JSON text", () => {
  it.each([
    "{}", " { } ", '{"a":1}', '{"a":-1.5e+10,"b":true,"c":null,"d":""}\n',
    '{"a":"}","b":{"c":"]\\"}"},"d":[[{}],"\\\\"],"e":1}',
    '{"a":1,"a":2}', '{"\\u0061":1,"a b":2,"":3}', '{"a":"\\\\","b":"\\\\\\"","c":"é漢\u2028"}',
    '{ "a" : [ 1 , { "a" : 2 } ] , "b" : { "a" : 3 } }', '{"__proto__x":1,"constructor":2}',
  ])("finds in %s what JSON.parse finds", (text) => {
    expect(read(text)).toEqual(JSON.parse(text));
  });

  it("finds what JSON.parse finds in made-up objects", () => {
    // a fixed sequence, so a failure can be repeated
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const strings = ["", "a", 'q"', "\\", "\\\"", "{", "]", ",", ":", "\n\u2028", "é漢😀"];
    const make = (depth: number): unknown => {
      const kind = next(depth > 3 ? 4 : 6);
      if (kind === 0) return next(1000) / 8 - 50;
      if (kind === 1) return strings[next(strings.length)] + strings[next(strings.length)];
      if (kind < 4) return [true, false, null][next(3)];
      const items = Array.from({ length: next(5) }, () => make(depth + 1));
      return kind === 4 ? items : Object.fromEntries(items.map((item) => [strings[next(strings.length)] + next(9), item]));
    };
    for (let round = 0; round < 2_000; round += 1) {
      const value = Object.fromEntries(Array.from({ length: next(6) }, (_, index) => [strings[next(strings.length)] + index, make(0)]));
      const text = JSON.stringify(value, null, next(3));
      expect(read(text), text).toEqual(value);
    }
  });

  it("reads the fields of a field only where asked, and only of an object", () => {
    const text = '{"params":{"_meta":{"t":1},"params":{"x":1}},"other":{"y":1}}';
    const params = jsonFields(text, { params: { _meta: {} } })!.get("params")!;
    expect([...params.fields!.keys()]).toEqual(["_meta", "params"]);
    expect(params.fields!.get("_meta")!.fields!.has("t")).toBe(true);
    expect(params.fields!.get("params")!.fields).toBeUndefined();
    expect(jsonFields('{"params":[1]}', { params: {} })!.get("params")!.fields).toBeUndefined();
  });

  it.each(["", "[]", "1", '"{}"', "{", '{"a"', '{"a":', '{"a":1', '{"a":1,}', '{"a" 1}', '{a:1}', '{"a":1}{}', '{"a":1} x', '{"a":"x}', '{"a":[1}', '{"a\n":1}', '{"a":1 "b":2}'])("refuses %s", (text) => {
    expect(jsonFields(text)).toBeUndefined();
  });

  it("refuses more fields than a message can have", () => {
    const many = (count: number) => `{${Array.from({ length: count }, (_, index) => `"${index}":1`).join(",")}}`;
    expect(jsonFields(many(10_000))?.size).toBe(10_000);
    expect(jsonFields(many(10_001))).toBeUndefined();
  });
});
