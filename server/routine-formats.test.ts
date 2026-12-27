// One routine through every way in and out of a Hattera: what goes along must
// come back the same. A field added to the table and forgotten in a format
// fails here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { downgradeToV1, parsePackageDocument } from "../shared/package-format.ts";
import { flatRoutine, holdsOutside, readRoutineVersion, ROUTINE_FIELD_NAMES, ROUTINE_FIELDS, travellingRoutine, type RoutineField } from "../shared/routine-version.ts";
import type { Routine, RoutineInput } from "../shared/routines.ts";
import { parseTeamBackup } from "../shared/team-backup.ts";
import { DATA_DIR } from "./config.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { newBotDefaultsSchema } from "./new-bot-defaults.ts";
import { createBotPackageExport, createTeamPackageExport } from "./package-export.ts";
import { importPackageDocument } from "./package-import.ts";
import { RoutineManager } from "./routines.ts";
import { Store } from "./store.ts";
import { createTeamBackup, importTeamBackup } from "./team-backup.ts";
import { randomRoutine } from "./testing/random-routines.ts";

const dir = mkdtempSync(join(tmpdir(), "routine-formats-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
const selection = () => ({ instanceId: "fixture", model: "fixture-model" });
const SEEDS = Array.from({ length: 40 }, (_, seed) => seed + 1);

let files = 0;
function workspace() {
  const store = new Store(selection);
  const lead = store.createBot({ name: "Lead", section: "Desk" });
  const scout = store.createBot({ name: "Scout", section: "Desk" });
  const room = store.createGroup("Deal desk", [lead.id, scout.id], false, "Desk", { completed: true });
  const routines = new RoutineManager({
    file: join(dir, `routines-${++files}.json`), botState: (id) => store.bot(id) ? "ready" : "missing", goalState: () => "ready",
    createTask: () => null, startTurn: async () => { throw new Error("nothing may start here"); },
  });
  const inputs = SEEDS.map((seed) => randomRoutine(seed, { botIds: [lead.id, scout.id], groupId: room.id, leadId: lead.id }));
  for (const input of inputs) routines.create(input);
  return { store, routines, inputs };
}
type Workspace = ReturnType<typeof workspace>;
/** What a routine is, with its bot and room by name. */
const told = ({ store }: Workspace, routine: Routine | RoutineInput) => ({
  ...travellingRoutine(routine as Routine),
  // A second copy in the same workspace is called "Scout 2".
  bot: store.bot(routine.botId)!.name.replace(/ \d+$/, ""), room: routine.groupId ? store.group(routine.groupId)!.name.replace(/ \d+$/, "") : null,
});
const byTime = (routine: Pick<Routine, "starts" | "reads">) => !holdsOutside(routine);
const byName = <T extends { name: string }>(rows: T[]) => rows.sort((a, b) => a.name.localeCompare(b.name));
const importInto = ({ store, routines }: Workspace, document: ReturnType<typeof parsePackageDocument>) => {
  const result = importPackageDocument(document, { trust: "file", mode: "add" }, {
    store, routines,
    skills: { install: () => { throw new Error("no skills here"); }, setEnabled: () => { throw new Error("no skills here"); } },
    memory: { writeIndex: () => {}, writeTopic: () => {} },
    mcp: { servers: () => ({}), refusal: () => undefined, persist: () => {} },
    sections: { writeBrief: () => {} }, images: { save: () => { throw new Error("no pictures here"); } },
    broadcast: () => {}, defaultSelection: selection,
  } as never);
  if (result.alreadyAdded) throw new Error("unexpected");
  return result.routines;
};

describe("a routine that goes along", () => {
  it("covers every field that travels", () => {
    const seen = new Set(SEEDS.flatMap((seed) => Object.keys(randomRoutine(seed, { botIds: ["a"], groupId: "g", leadId: "a" }))));
    const travels = (field: RoutineField) => ROUTINE_FIELDS[field].travels;
    expect(ROUTINE_FIELD_NAMES.filter(travels).map((field) => ROUTINE_FIELDS[field].flat).filter((name) => !seen.has(name))).toEqual([]);
  });

  it("comes back the same from the form and from the file it is kept in", () => {
    const app = workspace();
    for (const input of app.inputs) {
      const shown = app.routines.listRoutines().find(({ name }) => name === input.name)!;
      const first = readRoutineVersion(input, { now: 0 }), again = readRoutineVersion(shown, { now: 0 });
      if (!first.ok || !again.ok) throw new Error("not read");
      expect({ ...again.version, madeFrom: undefined }).toEqual({ ...first.version, madeFrom: undefined });
      expect(readRoutineVersion(JSON.parse(JSON.stringify(flatRoutine(first.version))), { now: 0 })).toEqual(first);
    }
  });

  it("comes back the same from a team backup, off, saying where it is from", () => {
    const app = workspace();
    const backup = parseTeamBackup(JSON.parse(JSON.stringify(createTeamBackup(app.store, app.routines.listRoutines(), "Desk backup"))));
    const before = byName(app.routines.listRoutines().map((routine) => told(app, routine)));
    const { routines } = importTeamBackup(app.store, app.routines, backup, selection());
    expect(byName(routines.map((routine) => told(app, routine)))).toEqual(before);
    expect(routines.some(({ starts, onlyIf }) => starts?.length && onlyIf?.length)).toBe(true);
    expect(routines.every(({ enabled, neverOn, madeFrom }) => !enabled && neverOn && madeFrom?.by === "backup" && madeFrom.name === "Desk backup")).toBe(true);
  });

  it("marks a backup that an older Hattera would read without the starts and their conditions", () => {
    const app = workspace();
    const all = app.routines.listRoutines();
    expect(createTeamBackup(app.store, all, "With apps").version).toBe(2);
    const onlyReads = all.filter(({ starts, reads }) => !starts?.length && reads?.length);
    expect(createTeamBackup(app.store, onlyReads.slice(0, 1), "Gets something").version).toBe(2);
    const plain = createTeamBackup(app.store, all.filter(byTime), "By time");
    expect(plain.version).toBe(1);
    expect(() => parseTeamBackup({ ...plain, version: 3 })).toThrow("made by a newer Hattera");
  });

  it("comes back the same from a team package, off, saying where it is from", () => {
    const app = workspace();
    const { document, skipped } = createTeamPackageExport({ team: "Desk", authorName: "Someone", bots: app.store.bots, groups: app.store.groups, routines: app.routines.listRoutines(), published: null });
    const before = byName(app.routines.listRoutines().filter(byTime).map((routine) => told(app, routine)));
    // One that starts from an app stays out whole, and the person reads that.
    const left = app.routines.listRoutines().filter((routine) => !byTime(routine));
    expect(left.length).toBeGreaterThan(0);
    expect(skipped.filter(({ reason }) => reason === "starts_from_app")).toHaveLength(left.length);
    for (const own of ["postbox", "codehost", "calendar", "inside.example"]) expect(JSON.stringify(document)).not.toContain(own);
    const routines = importInto(app, parsePackageDocument(JSON.parse(JSON.stringify(document))));
    expect(byName(routines.map((routine) => told(app, routine)))).toEqual(before);
    expect(routines.every(({ enabled, neverOn, madeFrom }) => !enabled && neverOn && madeFrom?.by === "package" && Boolean(madeFrom.name))).toBe(true);
  });

  it("comes back the same from the first package format, which has no rooms", () => {
    const app = workspace();
    const document = createBotPackageExport({ name: "Desk", authorName: "Someone", bots: app.store.bots, groups: app.store.groups, routines: app.routines.listRoutines() });
    const before = byName(app.routines.listRoutines().filter((routine) => routine.target === "bot" && byTime(routine)).map((routine) => told(app, routine)));
    expect(byName(importInto(app, parsePackageDocument(JSON.parse(JSON.stringify(document)))).map((routine) => told(app, routine)))).toEqual(before);
  });

  it("names what an older Hattera would not know", () => {
    const app = workspace();
    const { document } = createTeamPackageExport({ team: "Desk", authorName: "Someone", bots: app.store.bots, groups: app.store.groups, routines: app.routines.listRoutines(), published: null });
    const older = downgradeToV1(document);
    if ("error" in older) throw new Error(older.error);
    const withLevel = document.package.routines!.filter(({ level, room }) => level && !room);
    expect(withLevel.length).toBeGreaterThan(0);
    for (const { key } of withLevel) expect(older.dropped).toContain(`routines[${key}].level`);
    expect(older.document.package.routines!.some((routine) => routine.level || routine.continuity)).toBe(false);
  });

  it("comes back the same from a bot template", () => {
    const app = workspace();
    for (const routine of app.routines.listRoutines().filter((routine) => routine.target === "bot" && byTime(routine))) {
      const [template] = newBotDefaultsSchema.parse({ routines: [JSON.parse(JSON.stringify(travellingRoutine(routine)))] }).routines;
      const made = app.routines.create({ ...template!, botId: routine.botId, enabled: false });
      expect(told(app, made)).toEqual(told(app, routine));
    }
  });
});

it("names fields in the bot's tool as the table does", () => {
  const tool = availableTools({ ...catalogProfileFromEnv({}), chief: true }).find(({ name }) => name === "propose_routine")!;
  const properties = Object.keys((tool.inputSchema as { properties: object }).properties);
  const table = ROUTINE_FIELD_NAMES.map((field) => ROUTINE_FIELDS[field].tool).filter((name): name is string => name !== null);
  // clear_timeout is the tool's word for an empty timeout_minutes.
  expect(properties.filter((name) => name !== "clear_timeout").sort()).toEqual(table.sort());
});
