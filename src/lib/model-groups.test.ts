import { describe, expect, it } from "vitest";
import { LEVELS, type PoolEntry, type PoolGroups, type PoolKey } from "../../shared/routing";
import { firstInLine, fitGroups, goesTo, groupsOf, placeOf, placeToReturn, putModel, stacksOf, stepFrom, type Stacks } from "./model-groups";

// "a:x" is model x in account a: every case mixes three accounts. A setup is
// written as its levels, hardest first.
const key = (name: string): PoolKey => ({ instanceId: name.split(":")[0]!, model: name.split(":")[1]!, variant: "" });
const setupOf = (...levels: string[]): PoolGroups =>
  Object.fromEntries(LEVELS.map((level, at) => [level, (levels[at] ?? "").split(" ").filter(Boolean).map(key)])) as PoolGroups;
const text = (value: PoolGroups | Stacks) => LEVELS.map((level) => value[level].flat().map((item) => `${item.instanceId}:${item.model}`).join(" "));
const setup = setupOf("", "a:big b:big", "a:mid c:mid", "b:small", "");
const stacks = stacksOf(setup, []);

describe("models by level", () => {
  it("moves a model within a level, into another, and out of all", () => {
    expect(text(putModel(stacks, key("b:big"), { group: "hard", at: 0 }))).toEqual(["", "b:big a:big", "a:mid c:mid", "b:small", ""]);
    expect(text(putModel(stacks, key("b:big"), { group: "normal", at: 1 }))).toEqual(["", "a:big", "a:mid b:big c:mid", "b:small", ""]);
    expect(text(putModel(stacks, key("c:new"), { group: "very_easy", at: 99 }))).toEqual(["", "a:big b:big", "a:mid c:mid", "b:small", "c:new"]);
    expect(text(putModel(stacks, key("a:mid"), null))).toEqual(["", "a:big b:big", "c:mid", "b:small", ""]);
  });

  it("steps over a level's edge into the next one, also an empty one, and stops at the ends", () => {
    expect(stepFrom(stacks, placeOf(stacks, key("b:big"))!, 1)).toEqual({ group: "normal", at: 0 });
    expect(stepFrom(stacks, placeOf(stacks, key("a:mid"))!, -1)).toEqual({ group: "hard", at: 2 });
    expect(stepFrom(stacks, placeOf(stacks, key("a:big"))!, -1)).toEqual({ group: "extra_hard", at: 0 });
    expect(stepFrom(stacks, { group: "extra_hard", at: 0 }, -1)).toBeNull();
    expect(stepFrom(stacks, { group: "very_easy", at: 0 }, 1)).toBeNull();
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

describe("older versions behind a newer one", () => {
  // a:v1 and a:v2 stand behind a:v3 in Hard; b:v1 is older than b:v2, but in another level.
  const older = (name: string, than: string | null) => ({ ...key(name), olderThan: than === null ? null : key(than) });
  const entries = [older("a:v3", null), older("a:v2", "a:v3"), older("a:v1", "a:v2"), older("b:v2", null), older("b:v1", "b:v2")];
  const withOlder = stacksOf(setupOf("", "a:v3 a:v2 a:v1 b:v2", "c:mid", "b:v1"), entries);

  it("are one row with it, only right behind it in the same level", () => {
    expect(withOlder.hard.map((stack) => stack.map((item) => item.model))).toEqual([["v3", "v2", "v1"], ["v2"]]);
    expect(placeOf(withOlder, key("b:v2"))).toEqual({ group: "hard", at: 1 });
    expect(placeOf(withOlder, key("a:v1"))).toBeNull();
    expect(placeOf(withOlder, key("b:v1"))).toEqual({ group: "easy", at: 0 });
  });

  it("go along when it moves, take its place when it leaves, and can move away alone", () => {
    expect(text(putModel(withOlder, key("a:v3"), { group: "normal", at: 1 }))).toEqual(["", "b:v2", "c:mid a:v3 a:v2 a:v1", "b:v1", ""]);
    expect(text(putModel(withOlder, key("a:v3"), null))).toEqual(["", "a:v2 a:v1 b:v2", "c:mid", "b:v1", ""]);
    expect(text(putModel(withOlder, key("a:v1"), { group: "easy", at: 0 }))).toEqual(["", "a:v3 a:v2 b:v2", "c:mid", "a:v1 b:v1", ""]);
  });

  it("go back right behind it when a move is undone", () => {
    const back = placeToReturn(withOlder, key("a:v1"))!;
    const undone = putModel(putModel(withOlder, key("a:v1"), null), key("a:v1"), back);
    expect(text(stacksOf(groupsOf(undone), entries))).toEqual(text(withOlder));
    expect(stacksOf(groupsOf(undone), entries).hard).toHaveLength(2);
  });
});
