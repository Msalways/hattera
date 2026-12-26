import { describe, expect, it } from "vitest";
import { LEVELS, type PoolEntry, type PoolGroups, type PoolKey } from "../../shared/routing";
import { firstInLine, fitGroups, goesTo, placeOf, putModel, stepFrom } from "./model-groups";

// "a:x" is model x in account a: every case mixes three accounts. A setup is
// written as its levels, hardest first.
const key = (name: string): PoolKey => ({ instanceId: name.split(":")[0]!, model: name.split(":")[1]!, variant: "" });
const setupOf = (...levels: string[]): PoolGroups =>
  Object.fromEntries(LEVELS.map((level, at) => [level, (levels[at] ?? "").split(" ").filter(Boolean).map(key)])) as PoolGroups;
const text = (value: PoolGroups) => LEVELS.map((level) => value[level].map((item) => `${item.instanceId}:${item.model}`).join(" "));
const setup = setupOf("", "a:big b:big", "a:mid c:mid", "b:small", "");

describe("models by level", () => {
  it("moves a model within a level, into another, and out of all", () => {
    expect(text(putModel(setup, key("b:big"), { group: "hard", at: 0 }))).toEqual(["", "b:big a:big", "a:mid c:mid", "b:small", ""]);
    expect(text(putModel(setup, key("b:big"), { group: "normal", at: 1 }))).toEqual(["", "a:big", "a:mid b:big c:mid", "b:small", ""]);
    expect(text(putModel(setup, key("c:new"), { group: "very_easy", at: 99 }))).toEqual(["", "a:big b:big", "a:mid c:mid", "b:small", "c:new"]);
    expect(text(putModel(setup, key("a:mid"), null))).toEqual(["", "a:big b:big", "c:mid", "b:small", ""]);
  });

  it("steps over a level's edge into the next one, also an empty one, and stops at the ends", () => {
    expect(stepFrom(setup, placeOf(setup, key("b:big"))!, 1)).toEqual({ group: "normal", at: 0 });
    expect(stepFrom(setup, placeOf(setup, key("a:mid"))!, -1)).toEqual({ group: "hard", at: 2 });
    expect(stepFrom(setup, placeOf(setup, key("a:big"))!, -1)).toEqual({ group: "extra_hard", at: 0 });
    expect(stepFrom(setup, { group: "extra_hard", at: 0 }, -1)).toBeNull();
    expect(stepFrom(setup, { group: "very_easy", at: 0 }, 1)).toBeNull();
  });

  it("says where an empty level's work goes: the next harder one that is not empty, else the next easier", () => {
    expect(goesTo(setup, "very_easy")).toBe("easy");
    expect(goesTo(setup, "extra_hard")).toBe("hard");
    expect(goesTo(setupOf("a:big", "", "", "b:small"), "normal")).toBe("extra_hard");
    expect(goesTo(setup, "hard")).toBe("hard");
    expect(goesTo(setupOf(), "normal")).toBeNull();
  });

  it("says who takes the work: the next in the level, then a harder one, then an easier one", () => {
    const now = (...out: string[]) => (item: PoolKey) => !out.includes(`${item.instanceId}:${item.model}`);
    expect(firstInLine(setup, "normal", now("a:mid"))).toEqual(key("c:mid"));
    expect(firstInLine(setup, "normal", now("a:mid", "c:mid"))).toEqual(key("a:big"));
    expect(firstInLine(setup, "normal", now("a:mid", "c:mid", "a:big", "b:big"))).toEqual(key("b:small"));
    expect(firstInLine(setup, "very_easy", now())).toEqual(key("b:small"));
    expect(firstInLine(setup, "hard", () => false)).toBeNull();
    expect(firstInLine(setupOf(), "normal", now())).toBeNull();
  });

  it("drops models that are gone or removed", () => {
    const entries = [{ ...key("a:big"), whyNot: null }, { ...key("c:mid"), whyNot: "removed" }, { ...key("b:small"), whyNot: "unavailable" }] as PoolEntry[];
    expect(text(fitGroups(setup, { entries }))).toEqual(["", "a:big", "", "b:small", ""]);
  });
});
