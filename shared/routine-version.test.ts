import { describe, expect, it } from "vitest";
import {
  canonical, changedFields, fieldOf, flatRoutine, MAX_STARTS, MAX_STEPS, readRoutineVersion, ROUTINE_FIELD_NAMES, ROUTINE_FIELDS, ROUTINE_TEXT_MAX,
  type RoutineField, type RoutineVersion,
} from "./routine-version.ts";

const now = Date.UTC(2026, 11, 1, 8);
const daily = { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3] };
const small = { name: "Morning brief", prompt: "Summarize the queue.", botId: "bot-a", schedule: daily };
const read = (raw: unknown, saved = false): RoutineVersion => {
  const result = readRoutineVersion(raw, { now, saved });
  if (!result.ok) throw new Error(result.problems.map((problem) => `${problem.field}: ${problem.code}`).join(", "));
  return result.version;
};
const problems = (raw: unknown, saved = false) => {
  const result = readRoutineVersion(raw, { now, saved });
  return result.ok ? [] : result.problems.map(({ field, code }) => `${field}:${code}`);
};

describe("the one shape of a routine", () => {
  it("reads the smallest routine and fills in what has a default", () => {
    expect(read(small)).toEqual({
      name: "Morning brief", when: [{ kind: "time", schedule: daily }], who: { botId: "bot-a" }, do: [{ text: "Summarize the queue." }],
      after: {}, more: { runOn: "maus", durationMinutes: 30 },
    });
  });

  it("reads what it wrote, in both forms", () => {
    const version = read({ ...small, level: "hard", continuity: true, overlap: "queue", timeoutMinutes: 45 });
    expect(read(version)).toEqual(version);
    expect(read(flatRoutine(version))).toEqual(version);
  });

  it("names every field that is wrong, not only the first", () => {
    expect(problems({ level: "huge", timeoutMinutes: 2 })).toEqual([
      "name:missing", "do:missing", "who.botId:missing", "who.level:invalid", "after.timeoutMinutes:invalid", "when:missing",
    ]);
  });

  it("refuses instructions that are too long, rather than cutting them", () => {
    expect(problems({ ...small, prompt: "x".repeat(ROUTINE_TEXT_MAX + 1) })).toEqual(["do:too-long"]);
    expect(problems({ ...small, prompt: "x".repeat(ROUTINE_TEXT_MAX) })).toEqual([]);
  });

  it("holds lists of starts and steps, one of each for now", () => {
    const version = read(small);
    expect(problems({ ...version, when: Array(MAX_STARTS + 1).fill(version.when[0]) })).toEqual(["when:too-many"]);
    expect(problems({ ...version, do: Array(MAX_STEPS + 1).fill(version.do[0]) })).toEqual(["do:too-many"]);
    expect(problems({ ...version, when: [{ kind: "app", schedule: daily }] })).toEqual(["when:invalid"]);
  });

  it("does not read a version that holds something it does not know", () => {
    const version = read(small);
    expect(problems({ ...version, onlyIf: ["it is raining"] }, true)).toEqual(["other:unknown"]);
    expect(problems({ ...version, after: { ...version.after, until: 5 } }, true)).toEqual(["other:unknown"]);
  });

  it("says what cannot go together at the field that gives way", () => {
    const room = { ...small, target: "room-goal", groupId: "room-a" };
    expect(problems(room)).toEqual([]);
    expect(problems({ ...room, groupId: "" })).toEqual(["who.groupId:missing"]);
    expect(problems({ ...room, runOn: "cloud", continuity: true, resultsThreadId: "thread-a" })).toEqual([
      "more.runOn:not-for-room", "after.continuity:not-for-room", "after.resultsThreadId:not-for-room",
    ]);
    expect(problems({ ...small, target: "somewhere" })).toEqual(["who.groupId:invalid"]);
    // A bot's routine has no room, whatever an earlier file left there.
    expect(read({ ...small, target: "bot", groupId: "stale" }).who).toEqual({ botId: "bot-a" });
  });

  it("reads a saved routine past one damaged detail, but never past what it cannot do without", () => {
    expect(read({ ...small, overlap: "sometimes", timeoutMinutes: 2, level: "huge", attachments: [{ id: 4 }] }, true)).toEqual(read(small));
    expect(problems({ ...small, schedule: { type: "sometimes" } }, true)).toEqual(["when:invalid"]);
  });
});

describe("the table of fields", () => {
  const set: { [F in RoutineField]?: unknown } = {
    name: "Another", do: "Do another thing.", when: { type: "daily", time: "10:00", weekdays: [5] }, "who.botId": "bot-b", "who.groupId": "room-a", "who.level": "easy",
    "more.runOn": "cloud", "more.attachments": [{ id: "a", kind: "file", name: "a.txt", path: "/tmp/a.txt", size: 1 }], "more.durationMinutes": 60,
    "after.timeoutMinutes": 20, "after.overlap": "queue", "after.continuity": true, "after.resultsThreadId": "thread-a",
  };
  const base = { ...small };
  const withValue = (field: RoutineField, value: unknown) => ({ ...base, ...(field === "who.groupId" ? { target: "room-goal" } : {}), [ROUTINE_FIELDS[field].flat]: value });
  const plain = read(base);

  it.each(ROUTINE_FIELD_NAMES)("does with %s what its line says", (field) => {
    const line = ROUTINE_FIELDS[field];
    if (line.setBy === "hattera") {
      expect(line).toMatchObject({ covered: false, tool: null, line: null });
      return;
    }
    // Every field a person decides counts as a change, and what was turned on covers it.
    expect(line.covered).toBe(true);
    expect(changedFields(plain, read(withValue(field, set[field])))).toEqual([field]);

    const outcome = (raw: unknown) => {
      const result = readRoutineVersion(raw, { now });
      if (!result.ok) return "refused";
      const value = fieldOf(result.version, field);
      return value === undefined ? "not set" : "default";
    };
    const { [line.flat as "name"]: _left, ...without } = base;
    expect(outcome(without)).toBe(line.leftOut);
    if (field !== "who.groupId") expect(outcome(withValue(field, null))).toBe(line.empty);
    expect(outcome(withValue(field, field === "do" || field === "name" || field === "who.botId" || field === "who.groupId" || field === "after.resultsThreadId" ? 42 : "no such thing"))).toBe(line.unknown);
  });

  it("gives every field its own name", () => {
    const names = ROUTINE_FIELD_NAMES.map((field) => ROUTINE_FIELDS[field].flat);
    expect(new Set(names).size).toBe(names.length);
  });

  it("compares by value, however the keys stand", () => {
    expect(canonical({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(canonical({ a: [{ c: 2, d: 1 }], b: 1 }));
    expect(changedFields(plain, { ...plain, madeFrom: { by: "bot" } })).toEqual([]);
  });
});
