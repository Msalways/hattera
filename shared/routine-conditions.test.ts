// The first table is adapted from the tests of Activepieces (MIT),
// packages/server/engine/test/handler/conditions-evaluate.test.ts,
// third_party/activepieces/LICENSE.
import { describe, expect, it } from "vitest";

import {
  checkCondition, COMPARISONS, EVENT_FIELD_KINDS, firstUnmet, readCondition, type Comparison, type EventFieldKind, type EventValue, type RoutineCondition,
} from "./routine-conditions.ts";

const check = (kind: EventFieldKind, value: EventValue, compare: Comparison, ...values: (string | number | boolean)[]) =>
  checkCondition({ field: "f", kind, compare, ...(values.length ? { values } : {}) }, { f: value });
const at = (text: string) => Date.parse(text);

describe("comparisons", () => {
  it.each<[EventFieldKind, EventValue, Comparison, (string | number | boolean)[], "yes" | "no"]>([
    ["text", "Invoice 42", "contains", ["invoice"], "yes"],
    ["text", "Invoice 42", "contains", ["receipt"], "no"],
    ["text", "Invoice 42", "contains", ["receipt", "42"], "yes"],
    ["text", "Invoice 42", "does-not-contain", ["receipt"], "yes"],
    ["text", "Invoice 42", "does-not-contain", ["receipt", "invoice"], "no"],
    ["text", " Ready ", "is", ["ready"], "yes"],
    ["text", "ready", "is-not", ["draft", "ready"], "no"],
    ["text", "ready", "is-not", ["draft"], "yes"],
    ["text", "Re: plan", "starts-with", ["re:"], "yes"],
    ["text", "The plan", "starts-with", ["plan"], "no"],
    ["text", "", "is-empty", [], "yes"],
    ["text", null, "is-empty", [], "yes"],
    ["text", null, "contains", ["x"], "no"],
    ["text", null, "is-not-empty", [], "no"],
    ["number", 5, "is", [5], "yes"],
    ["number", 5, "more-than", [5], "no"],
    ["number", 6, "more-than", [5], "yes"],
    ["number", 4, "less-than", [5], "yes"],
    ["number", null, "less-than", [5], "no"],
    ["time", "2026-12-01T10:00:20Z", "is", [at("2026-12-01T10:00:00Z")], "yes"],
    ["time", "2026-12-01T10:01:20Z", "is", [at("2026-12-01T10:00:00Z")], "no"],
    ["time", "2026-12-02", "more-than", [at("2026-12-01")], "yes"],
    ["time", at("2026-11-30"), "less-than", [at("2026-12-01")], "yes"],
    ["yes-no", true, "is", [true], "yes"],
    ["yes-no", false, "is", [true], "no"],
    ["words", ["Bug", "urgent"], "includes", ["bug"], "yes"],
    ["words", ["Bug", "urgent"], "includes", ["bu"], "no"],
    ["words", ["Bug"], "does-not-include", ["feature", "bug"], "no"],
    ["words", [], "is-empty", [], "yes"],
    ["words", null, "is-empty", [], "yes"],
    ["words", ["a"], "is-not-empty", [], "yes"],
  ])("%s %j %s %j: %s", (kind, value, compare, values, outcome) => {
    expect(check(kind, value, compare, ...values)).toBe(outcome);
  });

  it("takes a person by the address, not by a name that anyone can choose", () => {
    const from = ["ada@inside.example <mallory@outside.example>"];
    expect(check("people", from, "includes", "ada@inside.example")).toBe("no");
    expect(check("people", from, "includes", "mallory@outside.example")).toBe("yes");
    expect(check("people", ["Ada <ada@inside.example>"], "includes", "ADA@inside.example")).toBe("yes");
    expect(check("people", ["Ada Lovelace"], "includes", "ada lovelace")).toBe("yes");
  });

  it("knows who is outside", () => {
    expect(check("people", ["ada@inside.example", "bo@team.inside.example"], "includes-outside", "inside.example")).toBe("no");
    expect(check("people", ["ada@inside.example", "eve@notinside.example"], "includes-outside", "inside.example")).toBe("yes");
    expect(check("people", ["Someone"], "includes-outside", "inside.example")).toBe("yes");
    expect(check("people", ["eve@other.example"], "includes-outside", "inside.example", "other.example")).toBe("no");
  });
});

describe("what cannot be compared", () => {
  it("never counts as true, for any comparison there is", () => {
    for (const kind of EVENT_FIELD_KINDS) for (const compare of COMPARISONS[kind]) {
      const condition: RoutineCondition = { field: "missing", kind, compare, values: [kind === "yes-no" ? true : kind === "number" || kind === "time" ? 1 : "x.example"] };
      expect(checkCondition(condition, { other: "x" })).toBe("unknown");
      // An object is of no kind.
      expect(checkCondition(condition, { missing: { a: 1 } as unknown as string })).toBe("unknown");
    }
  });
  it("refuses a comparison nobody here knows, and names such as constructor", () => {
    expect(checkCondition({ field: "f", kind: "text", compare: "matches" as Comparison, values: ["."] }, { f: "x" })).toBe("unknown");
    expect(checkCondition({ field: "f", kind: "text", compare: "constructor" as Comparison, values: ["."] }, { f: "x" })).toBe("unknown");
    expect(checkCondition({ field: "constructor", kind: "text", compare: "is-not", values: ["x"] }, {})).toBe("unknown");
    expect(checkCondition({ field: "f", kind: "text", compare: "contains" }, { f: "x" })).toBe("unknown");
  });
});

it("holds only when all conditions of that start do", () => {
  const conditions: RoutineCondition[] = [
    { field: "title", kind: "text", compare: "contains", values: ["plan"] },
    { field: "draft", kind: "yes-no", compare: "is", values: [false], start: "requests" },
  ];
  expect(firstUnmet(conditions, "requests", { title: "The plan", draft: false })).toBeNull();
  expect(firstUnmet(conditions, "requests", { title: "The plan", draft: true })).toEqual({ at: 1, outcome: "no" });
  expect(firstUnmet(conditions, "mail", { title: "The plan" })).toBeNull();
  expect(firstUnmet(conditions, "requests", { title: "The plan" })).toEqual({ at: 1, outcome: "unknown" });
  expect(firstUnmet([], "mail", {})).toBeNull();
});

describe("reading a condition", () => {
  it("puts it into its normal form", () => {
    expect(readCondition({ field: " from ", kind: "people", compare: "includes-outside", values: ["@Inside.Example"] }))
      .toEqual({ field: "from", kind: "people", compare: "includes-outside", values: ["inside.example"] });
    expect(readCondition({ field: "size", kind: "number", compare: "is", values: "5" })).toEqual({ field: "size", kind: "number", compare: "is", values: [5] });
    expect(readCondition({ field: "title", kind: "text", compare: "is-empty", start: null })).toEqual({ field: "title", kind: "text", compare: "is-empty" });
  });
  it.each([
    [null], [{}], ["it is raining"],
    [{ field: "f", kind: "colour", compare: "is", values: ["x"] }],
    [{ field: "f", kind: "words", compare: "is-not", values: ["x"] }],
    [{ field: "f", kind: "text", compare: "contains" }],
    [{ field: "f", kind: "text", compare: "contains", values: [""] }],
    [{ field: "f", kind: "text", compare: "is-empty", values: ["x"] }],
    [{ field: "f", kind: "number", compare: "is", values: ["many"] }],
    [{ field: "f", kind: "yes-no", compare: "is", values: ["yes"] }],
    [{ field: "f", kind: "people", compare: "includes-outside", values: ["nowhere"] }],
    [{ field: "f", kind: "text", compare: "is", values: Array.from({ length: 21 }, (_, n) => `v${n}`) }],
    [{ field: "f", kind: "text", compare: "is", values: ["x"], or: true }],
  ])("refuses %j", (raw) => {
    expect(() => readCondition(raw)).toThrow(/^[A-Z]/);
  });
});
