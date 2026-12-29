import { describe, expect, it } from "vitest";
import {
  appStarts, canonical, changedFields, fieldOf, flatRoutine, isConfined, MAX_STARTS, MAX_STEPS, readRoutineVersion, ROUTINE_FIELD_NAMES, ROUTINE_FIELDS, ROUTINE_TEXT_MAX, timeOf, travellingRoutine,
  type RoutineField, type RoutineVersion,
} from "./routine-version.ts";

const now = Date.UTC(2026, 11, 1, 8);
const daily = { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3] };
const small = { name: "Morning brief", prompt: "Summarize the queue.", botId: "bot-a", schedule: daily };
const mail = { kind: "app" as const, id: "mail", app: "postbox", start: "mail-arrived", connection: "invented:mine" };
const request = { kind: "app" as const, id: "request", app: "codehost", start: "request-opened", connection: "invented:theirs", settings: { project: "web" }, everyMinutes: 15 };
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

  it("holds up to three starts, one of them a time, and one step for now", () => {
    const version = read(small);
    const several = Array.from({ length: MAX_STARTS + 1 }, (_, at) => ({ ...mail, id: `mail-${at}`, settings: { folder: `f${at}` } }));
    expect(problems({ ...version, when: several })).toEqual(["when:too-many"]);
    expect(problems({ ...version, when: several.slice(1) })).toEqual([]);
    expect(problems({ ...version, when: [version.when[0], version.when[0]] })).toEqual(["when:too-many"]);
    expect(problems({ ...version, do: Array(MAX_STEPS + 1).fill(version.do[0]) })).toEqual(["do:too-many"]);
    expect(problems({ ...version, when: [{ kind: "app", schedule: daily }] })).toEqual(["when:invalid"]);
  });

  it("does not read a version that holds something it does not know", () => {
    const version = read(small);
    expect(problems({ ...version, where: "outside" }, true)).toEqual(["other:unknown"]);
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

describe("a routine that starts from an app", () => {
  const app = { ...small, schedule: undefined, starts: [mail] };
  const titled = { field: "subject", kind: "text", compare: "contains", values: ["invoice"] };

  it("reads what it wrote, in both forms", () => {
    const version = read({ ...app, starts: [mail, request], onlyIf: [titled], perHour: 3, perDay: 20 });
    expect(version).toMatchObject({ when: [mail, request], onlyIf: [titled], after: { perHour: 3, perDay: 20 } });
    expect(read(version)).toEqual(version);
    expect(flatRoutine(version)).toMatchObject({ starts: [mail, request], onlyIf: [titled], perHour: 3, perDay: 20 });
    expect(flatRoutine(version)).not.toHaveProperty("schedule");
    expect(read(flatRoutine(version))).toEqual(version);
    expect(isConfined(version)).toBe(true);
    expect(isConfined(read(small))).toBe(false);
  });

  it("gives a start without a name the same one, with or without a time", () => {
    const { id: _id, ...unnamed } = mail;
    const names = (flat: object) => appStarts(read({ ...app, onlyIf: [{ field: "subject", kind: "text", compare: "is-not-empty", start: "start-1" }], starts: [unnamed, { ...unnamed, app: "codehost" }], ...flat })).map(({ id }) => id);
    expect(names({})).toEqual(["start-1", "start-2"]);
    expect(names({ schedule: small.schedule })).toEqual(["start-1", "start-2"]);
  });

  it("may have a time as well", () => {
    const version = read({ ...small, starts: [mail] });
    expect(timeOf(version)).toEqual(daily);
    expect(appStarts(version)).toEqual([mail]);
    expect(isConfined(version)).toBe(true);
    expect(read(flatRoutine(version))).toEqual(version);
  });

  it("says what does not go with such a start", () => {
    expect(problems({ ...app, runOn: "cloud", continuity: true, resultsThreadId: "thread-a" })).toEqual([
      "more.runOn:not-from-app", "after.continuity:not-from-app", "after.resultsThreadId:not-from-app",
    ]);
    expect(problems({ ...app, attachments: [{ id: "a", kind: "file", name: "a.txt", path: "/tmp/a.txt", size: 1 }] })).toEqual(["more.attachments:not-from-app"]);
    expect(problems({ ...app, target: "room-goal", groupId: "room-a" })).toEqual(["when:not-for-room"]);
    expect(problems({ ...app, starts: [mail, { ...mail, id: "again" }] })).toEqual(["when:invalid"]);
    expect(problems({ ...app, starts: [mail, { ...request, id: mail.id }] })).toEqual(["when:invalid"]);
    expect(problems({ ...app, starts: [] })).toEqual(["when:missing"]);
  });

  it("refuses conditions that could not be held against anything", () => {
    expect(problems({ ...small, onlyIf: [titled] })).toEqual(["onlyIf:invalid"]);
    expect(problems({ ...small, starts: [mail], onlyIf: [titled] })).toEqual(["onlyIf:invalid"]);
    expect(problems({ ...small, starts: [mail], onlyIf: [{ ...titled, start: "mail" }] })).toEqual([]);
    expect(problems({ ...app, onlyIf: [{ ...titled, start: "elsewhere" }] })).toEqual(["onlyIf:invalid"]);
    expect(problems({ ...app, onlyIf: Array(11).fill(titled) })).toEqual(["onlyIf:too-many"]);
  });

  it("never runs without a condition it once had, however the file was damaged", () => {
    expect(problems({ ...read({ ...app, onlyIf: [titled] }), onlyIf: [{ ...titled, compare: "rhymes" }] }, true)).toEqual(["onlyIf:invalid"]);
    expect(problems({ ...read(app), onlyIf: "all of it" }, true)).toEqual(["onlyIf:invalid"]);
  });

  it("is confined by what Hattera gets for it, also when it starts only by its time", () => {
    const today = { app: "calendar", connection: "cal:mine", read: "today", args: { days: { value: 1 } } };
    const about = { app: "codehost", connection: "code:team", read: "files", args: { request: { field: "number" } } };
    const version = read({ ...small, reads: [today] });
    expect(version.do).toEqual([{ text: small.prompt, reads: [today] }]);
    expect(isConfined(version)).toBe(true);
    expect(read(version)).toEqual(version);
    expect(read(flatRoutine(version))).toEqual(version);
    expect(changedFields(read(small), version)).toEqual(["do"]);
    expect(travellingRoutine(flatRoutine(version)).reads).toEqual([{ app: "calendar", read: "today", args: { days: { value: 1 } } }]);
    expect(problems({ ...small, reads: [today], runOn: "cloud", continuity: true, resultsThreadId: "thread-a" })).toEqual([
      "more.runOn:not-from-app", "after.continuity:not-from-app", "after.resultsThreadId:not-from-app",
    ]);
    expect(problems({ ...small, reads: [today], target: "room-goal", groupId: "room-a" })).toEqual(["do:not-for-room"]);
    expect(problems({ ...small, reads: [about] })).toEqual(["do:invalid"]);
    expect(problems({ ...app, reads: [about, today] })).toEqual([]);
    expect(problems({ ...app, reads: Array(4).fill(today) })).toEqual(["do:too-many"]);
    for (const wrong of [{ ...today, read: "" }, { ...today, more: 1 }, { ...today, args: { days: 1 } }, { ...today, args: { days: { field: "a", value: 1 } } }, { ...today, args: { days: { value: { a: 1 } } } }]) {
      expect(problems({ ...app, reads: [wrong] })).toEqual(["do:invalid"]);
      // A saved one is not run without what it once had.
      expect(problems({ ...version, do: [{ text: "x", reads: [wrong] }] }, true)).toEqual(["do:invalid"]);
    }
  });

  it("travels without the connection, which is only known here", () => {
    const sent = travellingRoutine(flatRoutine(read({ ...app, onlyIf: [titled] })));
    expect(sent).toMatchObject({ starts: [{ kind: "app", id: "mail", app: "postbox", start: "mail-arrived" }], onlyIf: [titled] });
    expect(JSON.stringify(sent)).not.toContain(mail.connection);
  });
});

describe("the table of fields", () => {
  const set: { [F in RoutineField]?: unknown } = {
    name: "Another", do: "Do another thing.", when: { type: "daily", time: "10:00", weekdays: [5] }, "who.botId": "bot-b", "who.groupId": "room-a", "who.level": "easy",
    "more.runOn": "cloud", "more.attachments": [{ id: "a", kind: "file", name: "a.txt", path: "/tmp/a.txt", size: 1 }], "more.durationMinutes": 60,
    "after.timeoutMinutes": 20, "after.overlap": "queue", "after.continuity": true, "after.resultsThreadId": "thread-a",
    onlyIf: [{ field: "subject", kind: "text", compare: "is-empty" }], "after.perHour": 3, "after.perDay": 30,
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
    const start = field === "onlyIf" ? { schedule: undefined, starts: [mail] } : {};
    expect(changedFields(read({ ...base, ...start }), read({ ...withValue(field, set[field]), ...start }))).toEqual([field]);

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
