// What a start and a condition say in a line, with two invented apps.
import { expect, it } from "vitest";
import type { AppStart, OfferedStart } from "../../shared/routine-starts";
import { COMPARISONS } from "../../shared/routine-conditions";
import { readRoutineVersion } from "../../shared/routine-version";
import { COMPARISON_NAMES, conditionWords, lineWords, startWords } from "./routine-words";

const start: AppStart = { kind: "app", id: "a", app: "codehost", connection: "code:team", start: "request-opened" };
const offers = [{ app: "codehost", appName: "Code Host", connection: "code:team", start: "request-opened", words: "a request is opened", settings: [], looks: false, fields: [{ key: "author", words: "Author", kind: "text" }] },
  { app: "postbox", appName: "Postbox", connection: "post:mine", start: "mail-arrived", words: "a mail arrives", settings: [], looks: true, fields: [{ key: "at", words: "Sent", kind: "time" }] }] as OfferedStart[];

it("says any of several values, in the app's own word for the field", () => {
  expect(conditionWords({ field: "author", kind: "text", compare: "is", values: ["anna", "kofi", "noor"] }, { starts: [start], offers })).toBe("Author is anna, kofi, or noor");
  expect(conditionWords({ field: "author", kind: "text", compare: "is-empty" }, { starts: [start], offers })).toBe("Author is empty");
  // Nothing here knows the app now.
  expect(conditionWords({ field: "author", kind: "text", compare: "is", values: ["anna"] })).toBe("author is anna");
  expect(conditionWords({ field: "draft", kind: "yes-no", compare: "is", values: [false] })).toBe("draft is No");
  expect(conditionWords({ field: "at", kind: "time", compare: "more-than", values: [Date.UTC(2026, 11, 1, 12)] })).toContain("at is after Dec 1");
});

it("has a word for every comparison there is", () => {
  expect(Object.keys(COMPARISON_NAMES).sort()).toEqual([...new Set(Object.values(COMPARISONS).flat())].sort());
});

it("names a start by its app, also when the app cannot say more", () => {
  expect(startWords(start, offers)).toBe("Code Host: a request is opened");
  expect(startWords(start, [])).toBe("When something new happens in codehost");
  expect(startWords({ ...start, app: "" }, offers)).toBe("Choose an app and what has to happen there.");
});

it("shows what changed in a condition and in the limits, not only that one did", () => {
  const read = readRoutineVersion({ name: "Review", prompt: "Read it.", target: "bot", botId: "atlas", starts: [start], onlyIf: [{ field: "author", kind: "text", compare: "is", values: ["anna"] }], perDay: 5 }, { now: 0 });
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const names = { bots: [], groups: [] };
  expect(lineWords(read.version, "onlyIf", names)).toBe("author is anna");
  expect(lineWords(read.version, "after", names)).toBe("Reports go to a conversation of their own, at most 10 an hour, at most 5 a day");
});
