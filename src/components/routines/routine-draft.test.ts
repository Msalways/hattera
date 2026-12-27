import { describe, expect, it } from "vitest";
import type { Routine } from "@/lib/routines";
import { ROUTINE_TEXT_MAX } from "../../../shared/routine-version";
import { draftOf, newDraft, readDraft, rebase, type RoutineDraft } from "./routine-draft";

const now = new Date(2026, 8, 7, 8).getTime();
const at = now + 3_600_000;
const blank = newDraft({ at, botId: "scout" });
const filled: RoutineDraft = { ...blank, name: "Brief", text: "Read the news." };
const read = (draft: RoutineDraft) => {
  const answer = readDraft(draft, now);
  if ("problems" in answer) throw new Error(JSON.stringify(answer.problems));
  return answer;
};
const lines = (draft: RoutineDraft) => { const answer = readDraft(draft, now); return "problems" in answer ? answer.problems.map((problem) => problem.line) : []; };

describe("a routine in its form", () => {
  it("says which lines are still missing, all at once", () => {
    expect(lines({ ...blank, botId: "", when: { ...blank.when, time: "" } })).toEqual(expect.arrayContaining(["name", "do", "who", "when"]));
    expect(lines(filled)).toEqual([]);
    expect(lines({ ...filled, groupId: "" })).toEqual(["who"]);
  });

  it("refuses instructions that are too long, and does not cut them", () => {
    const answer = readDraft({ ...filled, text: "x".repeat(ROUTINE_TEXT_MAX + 1) }, now);
    expect(answer).toMatchObject({ problems: [{ line: "do", words: expect.stringContaining(String(ROUTINE_TEXT_MAX)) }] });
  });

  it("leaves behind what a room does not take", () => {
    const draft: RoutineDraft = { ...filled, groupId: "team", when: { ...filled.when, repeat: "daily" }, runOn: "cloud", continuity: true, resultsThreadId: "thread",
      attachments: [{ id: "a", name: "a.txt", path: "/a.txt", kind: "file" } as unknown as RoutineDraft["attachments"][number]] };
    expect(read(draft).input).toMatchObject({ target: "room-goal", groupId: "team", runOn: "maus", continuity: false, resultsThreadId: null, attachments: [] });
  });

  it("lets only one that repeats remember the last run", () => {
    expect(read({ ...filled, continuity: true }).input.continuity).toBe(false);
    expect(read({ ...filled, continuity: true, when: { ...filled.when, repeat: "daily" } }).input.continuity).toBe(true);
  });

  it("opens a saved routine and reads the same routine back", () => {
    const routine = {
      id: "r", name: "Brief", prompt: "Read the news.", target: "bot", botId: "scout", runOn: "maus", enabled: true, level: "hard",
      schedule: { type: "cron", expression: "15 9-17/2 * * 1-5", timeZone: "America/New_York" }, durationMinutes: 30, timeoutMinutes: 25,
      overlap: "queue", continuity: true, resultsThreadId: "thread", createdAt: 1, updatedAt: 1, nextRunAt: null,
    } as unknown as Routine;
    const draft = draftOf(routine, at);
    const answer = readDraft({ ...draft, name: "Renamed" }, now, { routine, draft });
    if ("problems" in answer) throw new Error(JSON.stringify(answer.problems));
    expect(answer.input).toMatchObject({ name: "Renamed", prompt: routine.prompt, botId: "scout", level: "hard", schedule: routine.schedule,
      timeoutMinutes: 25, overlap: "queue", continuity: true, resultsThreadId: "thread" });
  });
});

describe("one that starts from an app", () => {
  it("is saved with a new name after it ran, without the conversation Hattera opened for its results", () => {
    const starts = [{ kind: "app", id: "mail", app: "postbox", start: "mail-arrived", connection: "post:mine" }];
    const routine = {
      id: "r", name: "Mail", prompt: "Read it.", target: "bot", botId: "scout", runOn: "maus", enabled: true, confined: true, starts,
      resultsThreadId: "hatteras-own", durationMinutes: 30, createdAt: 1, updatedAt: 1, nextRunAt: null,
    } as unknown as Routine;
    const draft = draftOf(routine, at);
    const answer = readDraft({ ...draft, name: "Renamed" }, now, { routine, draft });
    if ("problems" in answer) throw new Error(JSON.stringify(answer.problems));
    expect(answer.input).toMatchObject({ name: "Renamed", resultsThreadId: null });
  });
});

describe("a change on top of someone else's", () => {
  it("keeps what the person changed and takes the rest", () => {
    const theirs = { ...filled, text: "Read the papers.", level: "hard" as const };
    expect(rebase({ ...filled, name: "Mine" }, filled, theirs)).toEqual({ ...theirs, name: "Mine" });
    expect(rebase({ ...filled, text: "Mine" }, filled, theirs)).toEqual({ ...theirs, text: "Mine" });
    expect(rebase(filled, filled, theirs)).toEqual(theirs);
  });

  it("never mixes the room of one with the bot of the other", () => {
    const mine = { ...filled, groupId: "team", botId: "atlas" };
    expect(rebase(mine, filled, { ...filled, botId: "pepper", resultsThreadId: "pepper-news" })).toMatchObject({ groupId: "team", botId: "atlas", resultsThreadId: null });
  });
});
