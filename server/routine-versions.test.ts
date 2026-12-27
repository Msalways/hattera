import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MAX_PAST_VERSIONS } from "../shared/routine-version.ts";
import type { RoutineHoldReason, RoutineInput } from "../shared/routines.ts";
import { changeRoutineFromScreen, previewRoutineTimes, routineChangeAsked, RoutineManager, type RoutineManagerOptions } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const FIXTURE = join(import.meta.dirname, "fixtures", "routines.v1.json");
const start = Date.UTC(2026, 11, 1, 8);
const MINUTE = 60_000;

function harness(seed?: string) {
  const dir = mkdtempSync(join(tmpdir(), "routine-versions-"));
  dirs.push(dir);
  const file = join(dir, "routines.json");
  if (seed) copyFileSync(seed, file);
  let now = start, thread = 0, level: Exclude<RoutineHoldReason, "changed"> | null = null;
  const missing = new Set<string>();
  const started: string[] = [], held: string[] = [];
  const options: RoutineManagerOptions = {
    file, now: () => now, emit: () => {},
    botState: (id) => missing.has(id) ? "missing" : "ready",
    goalState: () => "ready",
    createTask: () => ({ threadId: `thread-${++thread}` }),
    startTurn: async (_bot, _thread, prompt) => { started.push(prompt); },
    levelProblem: () => level,
    onRoutineHeld: (routine, words) => held.push(`${routine.name}: ${words}`),
  };
  const manager = new RoutineManager(options);
  return {
    dir, file, options, manager, started, held, missing,
    at: async (value: number, target = manager) => { now = value; await target.tick(); },
    level: (value: typeof level) => { level = value; },
    disk: () => JSON.parse(readFileSync(file, "utf8")),
    one: (target = manager) => target.listRoutines()[0]!,
  };
}
const hourly = { type: "interval" as const, everyMinutes: 60, anchorAt: start };
const input = (extra: Partial<RoutineInput> = {}): RoutineInput => ({ name: "Queue", prompt: "First", botId: "bot-a", schedule: hourly, ...extra });
const person = { by: "person" as const };

describe("turning a routine on", () => {
  it("arrives off unless the person or their bot says on", async () => {
    const h = harness();
    expect(h.manager.create(input())).toMatchObject({ enabled: false, nextRunAt: null, neverOn: true });
    expect(() => h.manager.create(input({ enabled: true }))).toThrow(/turn a routine on/);
    expect(h.manager.listRoutines()).toHaveLength(1);
    expect(h.manager.create(input({ enabled: true }), person)).toMatchObject({ enabled: true, switchedOn: { by: "person", at: start } });
    expect(h.manager.create(input({ enabled: true }), { by: "bot" })).toMatchObject({ enabled: true, switchedOn: { by: "bot" } });
  });

  it("keeps what is on running while a change nobody approved waits beside it", async () => {
    const h = harness();
    const { id } = h.manager.create(input({ enabled: true }), person);
    const waiting = h.manager.update(id, { prompt: "Second" })!;
    expect(waiting).toMatchObject({ enabled: true, prompt: "First", proposed: { do: [{ text: "Second" }] } });
    await h.at(start + 60 * MINUTE);
    expect(h.started).toEqual(["First"]);

    expect(changeRoutineFromScreen(h.manager, id, { proposed: "use" })).toMatchObject({ prompt: "Second", pastVersions: 1 });
    expect(h.one()).not.toHaveProperty("proposed");
    h.manager.update(id, { prompt: "Third" });
    expect(changeRoutineFromScreen(h.manager, id, { proposed: "drop" })).toMatchObject({ prompt: "Second", pastVersions: 1 });
    expect(h.one()).not.toHaveProperty("proposed");
    expect(changeRoutineFromScreen(h.manager, id, { proposed: "use" })).toBeNull();
  });

  it("uses the person's change at once, and keeps the time of the next run when only the words change", () => {
    const h = harness();
    const made = h.manager.create(input({ enabled: true }), person);
    expect(h.manager.update(made.id, { prompt: "Second" }, person)).toMatchObject({ prompt: "Second", nextRunAt: made.nextRunAt, pastVersions: 1 });
    // Changed while off: it waits for being turned on, and that is the version that runs.
    h.manager.update(made.id, { enabled: false }, person);
    expect(h.manager.update(made.id, { prompt: "Third" }, person)).toMatchObject({ enabled: false, prompt: "Third" });
    expect(h.manager.update(made.id, { enabled: true }, person)).toMatchObject({ enabled: true, prompt: "Third", pastVersions: 2 });
  });

  it("leaves the routine as it was when a change is refused", () => {
    const h = harness();
    const made = h.manager.create(input({ enabled: true }), person);
    for (const patch of [{ prompt: "" }, { level: "huge" as never }, { schedule: { type: "interval" as const, everyMinutes: 60, anchorAt: start, endsAt: start - 1 } }]) {
      expect(() => h.manager.update(made.id, patch, person)).toThrow();
      expect(h.one()).toEqual(made);
    }
  });

  it("goes back to an earlier version, and forward again", () => {
    const h = harness();
    const { id } = h.manager.create(input({ enabled: true }), person);
    h.manager.update(id, { prompt: "Second", level: "hard" }, person);
    const [first] = h.manager.pastVersions(id)!;
    expect(first).toMatchObject({ version: { do: [{ text: "First" }] }, switchedOn: { by: "person", at: start } });
    // Checked before it is done as if its fields had been typed in.
    expect(routineChangeAsked(h.manager, id, { goBackTo: first!.until })).toMatchObject({ prompt: "First", botId: "bot-a", target: "bot" });
    expect(changeRoutineFromScreen(h.manager, id, { goBackTo: first!.until })).toMatchObject({ enabled: true, prompt: "First", pastVersions: 2 });
    expect(h.one()).not.toHaveProperty("level");
    const [second] = h.manager.pastVersions(id)!;
    expect(changeRoutineFromScreen(h.manager, id, { goBackTo: second!.until })).toMatchObject({ prompt: "Second", level: "hard" });
    expect(changeRoutineFromScreen(h.manager, id, { goBackTo: 1 })).toBeNull();
    expect(h.manager.pastVersions("nothing")).toBeNull();
  });

  it(`keeps the last ${MAX_PAST_VERSIONS} that ran`, () => {
    const h = harness();
    const { id } = h.manager.create(input({ enabled: true, prompt: "0" }), person);
    for (let n = 1; n <= MAX_PAST_VERSIONS + 3; n += 1) h.manager.update(id, { prompt: String(n) }, person);
    const texts = new RoutineManager(h.options).pastVersions(id)!.map(({ version }) => version.do[0]!.text);
    expect(texts).toEqual(Array.from({ length: MAX_PAST_VERSIONS }, (_, n) => String(MAX_PAST_VERSIONS + 2 - n)));
    expect(new Set(h.manager.pastVersions(id)!.map(({ until }) => until)).size).toBe(MAX_PAST_VERSIONS);
  });

  it("is done in one place, for a fixed list of callers", () => {
    const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts") && !/\.test\.ts$|^testing[\\/]/.test(name))
      .map((name) => ({ name: name.replaceAll("\\", "/"), text: readFileSync(join(import.meta.dirname, name), "utf8") }));
    const routines = sources.find(({ name }) => name === "routines.ts")!.text;
    const begin = routines.indexOf("  private switchOn("), end = routines.indexOf("\n  }\n", begin);
    const elsewhere = routines.slice(0, begin) + routines.slice(end);
    expect(routines.slice(begin, end)).toMatch(/routine\.active = version;\s+routine\.enabled = true;/);
    expect(elsewhere).not.toMatch(/\.active = |\.enabled = (?!false)|\.switchedOn = |enabled: true/);
    const callers = sources.flatMap(({ name, text }) => [...text.matchAll(/\{ by: "(person|bot)"(?:, request)?|"person"\)|, "person"/g)]
      .filter(() => /routines|RoutineManager/.test(text)).map((match) => ({ name, match: match[0] })))
      .filter(({ match }) => match.startsWith("{ by:"));
    const count = (name: string) => callers.filter((caller) => caller.name === name).length;
    expect({ files: [...new Set(callers.map(({ name }) => name))].sort(), requests: count("routine-requests.ts"), runtime: count("runtime.ts") })
      .toEqual({ files: ["routine-requests.ts", "routines.ts", "runtime.ts"], requests: 5, runtime: 2 });
  });
});

describe("a routine on hold", () => {
  it("does not run what is not what was turned on, says so once, and runs again when turned on", async () => {
    const h = harness();
    const { id } = h.manager.create(input({ enabled: true }), person);
    const disk = h.disk();
    disk.routines[0].active.do[0].text = "Something else";
    disk.routines[0].active.more.runOn = "cloud";
    writeFileSync(h.file, JSON.stringify(disk));
    const reloaded = new RoutineManager(h.options);
    await h.at(start + 60 * MINUTE, reloaded);
    expect(h.started).toEqual([]);
    expect(h.one(reloaded)).toMatchObject({ enabled: true, hold: { reason: "changed", fields: ["do", "more.runOn"] }, nextRunAt: start + 120 * MINUTE });
    expect(reloaded.listRuns()).toEqual([]);
    expect(() => reloaded.runNow(id)).toThrow(/what it does, its other settings changed/);
    await h.at(start + 120 * MINUTE, reloaded);
    await h.at(start + 180 * MINUTE, reloaded);
    expect(h.held).toEqual(["Queue: On hold: what it does, its other settings changed since it was turned on. Look at it and turn it on again."]);

    expect(reloaded.update(id, { enabled: true }, person)).not.toHaveProperty("hold");
    await h.at(start + 240 * MINUTE, reloaded);
    expect(h.started).toEqual(["Something else"]);
  });

  it("waits for a model of its level, and goes on by itself once there is one", async () => {
    const h = harness();
    h.level("needs-yes");
    h.manager.create(input({ enabled: true, level: "hard" }), person);
    h.manager.create(input({ enabled: true, name: "Without a level", prompt: "Plain" }), person);
    await h.at(start + 60 * MINUTE);
    expect(h.started).toEqual(["Plain"]);
    expect(h.manager.listRoutines().find(({ level }) => level)).toMatchObject({ hold: { reason: "needs-yes" } });
    h.level("no-model");
    await h.at(start + 120 * MINUTE);
    h.level(null);
    await h.at(start + 125 * MINUTE);
    expect(h.manager.listRoutines().every((routine) => !routine.hold)).toBe(true);
    expect(h.held).toEqual([expect.stringMatching(/needs your yes first/), expect.stringMatching(/no model of level hard/)]);
    await h.at(start + 180 * MINUTE);
    expect(h.started).toContain("First");
  });

  it("keeps a single time while on hold, and calls it missed after twelve hours", async () => {
    const h = harness();
    h.level("no-model");
    const once = { type: "once" as const, at: start + 10 * MINUTE };
    h.manager.create(input({ enabled: true, level: "hard", schedule: once }), person);
    await h.at(once.at);
    expect(h.one()).toMatchObject({ enabled: true, nextRunAt: once.at, hold: { reason: "no-model" } });
    h.level(null);
    await h.at(once.at + 5 * MINUTE);
    expect(h.started).toEqual(["First"]);

    const late = harness();
    late.level("no-model");
    late.manager.create(input({ enabled: true, level: "hard", schedule: once }), person);
    await late.at(once.at);
    await late.at(once.at + 13 * 60 * MINUTE);
    expect(late.manager.listRuns()).toMatchObject([{ status: "missed", error: expect.stringMatching(/no model of level hard/) }]);
    expect(late.one().enabled).toBe(false);
  });

  it("does not keep the computer awake for a time it will not use", async () => {
    const h = harness();
    h.level("no-model");
    h.manager.create(input({ enabled: true, level: "hard", schedule: { type: "once", at: start + 10 * MINUTE } }), person);
    await h.at(start + 10 * MINUTE);
    expect(h.manager.wakeHold(60 * MINUTE)).toEqual({ hold: false });
  });

  it("gives every bot of a run one model of the level, kept for that run", async () => {
    const h = harness();
    h.manager.create(input({ enabled: true, level: "hard" }), person);
    await h.at(start + 60 * MINUTE);
    let asked = 0;
    const choose = (level: string) => ({ instanceId: "engine", model: `${level}-${++asked}` });
    expect(h.manager.runModel("thread-1", "bot-a", choose)).toEqual({ instanceId: "engine", model: "hard-1" });
    expect(h.manager.runModel("thread-1", "bot-a", choose)).toEqual({ instanceId: "engine", model: "hard-1" });
    expect(h.manager.runModel("thread-1", "bot-b", choose)).toEqual({ instanceId: "engine", model: "hard-2" });
    expect(h.manager.runModel("elsewhere", "bot-a", choose)).toBeNull();
  });

  it("names a bot that is gone as what is missing", () => {
    const h = harness();
    h.manager.create(input({ enabled: true }), person);
    h.missing.add("bot-a");
    expect(h.one().missing).toEqual(["who.botId"]);
  });
});

describe("a file saved before routines had versions", () => {
  it("shows every routine as it was, on or off, and keeps a copy of the file", () => {
    const h = harness(FIXTURE);
    const before = JSON.parse(readFileSync(FIXTURE, "utf8")) as { routines: Record<string, unknown>[] };
    expect(h.manager.listRoutines()).toHaveLength(before.routines.length);
    for (const { installedPackage: _stamp, ...row } of before.routines) {
      const shown = h.manager.listRoutines().find(({ id }) => id === row.id)!;
      expect(shown).toMatchObject(JSON.parse(JSON.stringify(row)));
      expect(shown.switchedOn?.by).toBe(row.enabled ? "before" : undefined);
      expect(shown).not.toHaveProperty("hold");
    }
    expect(h.manager.packageStamps()).toHaveLength(1);
    // Reading changes nothing. The first write keeps the file as it was.
    expect(readFileSync(h.file, "utf8")).toBe(readFileSync(FIXTURE, "utf8"));
    h.manager.settleOldRoutines(() => false);
    expect(readFileSync(join(h.dir, "routines.before-versions.json"), "utf8")).toBe(readFileSync(FIXTURE, "utf8"));
    expect(new RoutineManager(h.options).listRoutines()).toEqual(h.manager.listRoutines());
  });

  it("goes on running what was on, without putting it on hold", async () => {
    const h = harness(FIXTURE);
    const due = h.manager.listRoutines().find(({ name }) => name === "Inbox check")!;
    await h.at(due.nextRunAt!);
    expect(h.started).toContain("Look for anything urgent.");
    expect(h.held).toEqual([]);
  });

  it("does not write over the file when it cannot be copied first", () => {
    const h = harness(FIXTURE);
    h.options.now = () => 7;
    const manager = new RoutineManager(h.options);
    writeFileSync(join(h.dir, "routines.before-versions.json"), "an earlier copy");
    writeFileSync(join(h.dir, "routines.before-versions.7.json"), "another");
    expect(() => manager.settleOldRoutines(() => false)).toThrow();
    expect(readFileSync(h.file, "utf8")).toBe(readFileSync(FIXTURE, "utf8"));
    expect(readFileSync(join(h.dir, "routines.before-versions.json"), "utf8")).toBe("an earlier copy");
  });

  it("asks the person to look once at the ones a bot had made by itself", () => {
    const h = harness(FIXTURE);
    h.manager.settleOldRoutines(({ sourceThreadId }) => sourceThreadId !== undefined);
    const marked = () => new RoutineManager(h.options).listRoutines().filter(({ look }) => look).map(({ name }) => name);
    expect(marked()).toEqual(["Inbox check"]);
    h.manager.markLooked();
    expect(marked()).toEqual([]);
    new RoutineManager(h.options).settleOldRoutines(() => true);
    expect(marked()).toEqual([]);
  });

  it("writes rows an earlier Hattera leaves alone: it starts only those with a schedule of their own", () => {
    const h = harness(FIXTURE);
    h.manager.settleOldRoutines(() => false);
    for (const row of h.disk().routines) {
      expect(row).not.toHaveProperty("schedule");
      expect(row).toMatchObject({ id: expect.any(String), enabled: expect.any(Boolean) });
    }
  });

  it("keeps a routine of a later Hattera on disk without running it", async () => {
    const h = harness();
    h.manager.create(input({ enabled: true }), person);
    const disk = h.disk();
    disk.routines[0].active.onlyIf = ["the build failed"];
    writeFileSync(h.file, JSON.stringify(disk));
    const reloaded = new RoutineManager(h.options);
    expect(reloaded.listRoutines()).toEqual([]);
    reloaded.create(input({ name: "Another" }));
    await h.at(start + 60 * MINUTE, reloaded);
    expect(h.started).toEqual([]);
    expect(h.disk().routines).toContainEqual(disk.routines[0]);
    expect(existsSync(join(h.dir, "routines.before-versions.json"))).toBe(false);
  });
});

describe("the times shown before saving", () => {
  it("gives the next five, or says what is wrong", () => {
    expect(previewRoutineTimes(hourly, start)).toMatchObject({ next: [1, 2, 3, 4, 5].map((n) => start + n * 60 * MINUTE), timeZone: expect.any(String) });
    expect(previewRoutineTimes({ type: "once", at: start + 1 }, start).next).toEqual([start + 1]);
    expect(previewRoutineTimes({ type: "interval", everyMinutes: 1, anchorAt: start }, start)).toMatchObject({ next: [], problem: expect.any(String) });
    expect(previewRoutineTimes(undefined, start).problem).toBe("Choose when this routine runs");
  });
});
