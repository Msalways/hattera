// Watching by looking, over three invented apps: a code host that gives the
// newest first, a task list that takes a time from and to, and a small list
// that is read whole. The store, the watcher and the routines are the real
// ones; time is a number, and nothing leaves this process.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppStart } from "../../../shared/routine-starts.ts";
import type { RoutineInput } from "../../../shared/routines.ts";
import { onlyReads } from "../../connections/gateway.ts";
import { ConnectionCallError, NotLooked } from "../../connections/types.ts";
import type { McpServerSpec } from "../../contracts.ts";
import { customMcpServers } from "../../config.ts";
import { ManagedDesktopPolicy, type ManagedPolicy } from "../../managed-policy.ts";
import { openHdb } from "../../hdb/open.ts";
import { RoutineManager } from "../../routines.ts";
import { RoutineEventStore } from "../store.ts";
import { RoutineWatcher } from "../watcher.ts";
import { LIST_ROWS, type ListRow } from "./rows.ts";
import { LookingSource } from "./source.ts";

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const start = Date.UTC(2026, 11, 1, 8);
const person = { by: "person" as const };
const undo: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const one of undo.splice(0).reverse()) one(); });

interface Thing { id: string; made: number; changed?: number; draft?: boolean; by?: string; broken?: boolean }
const base = { settings: [], size: 100, called: "{title}", fields: [{ key: "title", words: "Title", kind: "text", at: ["title"] }] } as const;
const PULLS = { ...base, host: "code.example.test", app: "codehost", appName: "Code Host", tool: "list_requests", next: { page: "page" }, items: [], kind: "newest" } as const;
const ROWS: ListRow[] = [
  { ...PULLS, start: "opened", words: "a request is opened", fixed: { sort: "made" }, name: [["id"]], time: ["made"] },
  { ...PULLS, start: "ready", words: "a request is ready", fixed: { sort: "changed" }, name: [["id"]], time: ["changed"], only: { at: ["draft"], is: false }, allAtFirst: true },
  { ...base, host: "tasks.example.test", app: "tasks", appName: "Tasks", start: "added", words: "a task is added", tool: "find-activity", fixed: {}, kind: "range", from: "since", to: "until",
    next: { cursor: "cursor", named: ["more"] }, items: ["events"], name: [["id"]], time: ["made"], reachDays: 7 },
  { ...base, host: "tasks.example.test", app: "tasks", appName: "Tasks", start: "noted", words: "a note is added", settings: [{ key: "list", words: "List", kind: "text", required: false }], tool: "find-activity", fixed: { what: "notes" }, kind: "range", from: "since", to: "until",
    next: { cursor: "cursor", named: ["more"] }, items: ["events"], name: [["id"]], time: ["made"], reachDays: 7 },
  { ...base, host: "shelf.example.test", app: "shelf", appName: "Shelf", start: "put", words: "a book is put there", tool: "list_books", fixed: {}, kind: "whole", next: { page: "page" }, items: ["books"], name: [["id"]], time: ["made"] },
];
const app = (host: string): McpServerSpec => ({ type: "http", url: `https://${host}/mcp`, headers: {} });
const on = (name: string, what: string, connection = `connection:${name}`): AppStart => ({ kind: "app", id: "it", app: name, start: what, connection });
const tasks = on("tasks", "added", "connection:tasks"), opened = on("codehost", "opened", "connection:code"), becameReady = on("codehost", "ready", "connection:code"), shelf = on("shelf", "put", "connection:shelf");

function harness(rows: readonly ListRow[] = ROWS) {
  const dir = mkdtempSync(join(tmpdir(), "routine-looking-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const { db } = openHdb({ dataDir: dir, appVersion: "9.9.9" });
  undo.push(() => db.close());
  let threads = 0;
  const h = {
    now: start, /** How far the service's clock is ahead of this one. */ ahead: 0,
    things: { code: [] as Thing[], tasks: [] as Thing[], shelf: [] as Thing[] } as Record<string, Thing[]>,
    servers: { code: app("code.example.test"), tasks: app("tasks.example.test"), shelf: app("shelf.example.test") } as Record<string, McpServerSpec>,
    calls: [] as { connection: string; tool: string; args: Record<string, unknown>; at: number }[], brought: 0,
    /** Throws in place of an answer, or answers itself. */
    instead: undefined as ((call: { connection: string; tool: string; args: Record<string, unknown>; nth: number }) => unknown) | undefined,
    told: [] as string[], refused: [] as string[], store: new RoutineEventStore(db), db,
    manager: undefined as unknown as RoutineManager, watcher: undefined as unknown as RoutineWatcher, source: undefined as unknown as LookingSource,
    add(name: string, count: number, at: number, every = 0, more: Partial<Thing> = {}) {
      const list = h.things[name]!;
      for (let n = 0; n < count; n++) list.push({ id: `${name}-${list.length}`, made: at + h.ahead + n * every, ...more });
    },
    open() {
      const source = h.source = new LookingSource({
        rows, now: () => h.now, servers: () => h.servers, mostMs: 300,
        look: async (connection, tool, _signal, work) => {
          if (!h.servers[connection]) throw new NotLooked("gone");
          return work(async (args) => {
            h.calls.push({ connection, tool, args, at: h.now });
            const other = await h.instead?.({ connection, tool, args, nth: h.calls.length });
            if (other !== undefined) return JSON.stringify(other);
            return JSON.stringify(answer(h.things[connection]!, connection, args));
          }, () => { h.brought++; });
        },
      });
      h.watcher = new RoutineWatcher({ store: () => h.store, sources: [source], manager: () => h.manager, now: () => h.now, onTrouble: (_, trouble) => { h.told.push(`${trouble.app}: ${trouble.why}`); } });
      h.manager = new RoutineManager({
        file: join(dir, "routines.json"), now: () => h.now, emit: () => {}, botState: () => "ready", goalState: () => "ready", createTask: () => ({ threadId: `thread-${++threads}` }), startTurn: async () => {},
        appProblem: (version) => h.watcher.problem(version), notWatching: (id) => h.watcher.notWatching(id), onWatchRefused: (routine) => h.refused.push(`${routine.wentOff!.app}: ${routine.wentOff!.why}`),
        onRemoved: (id) => h.watcher.removed(id), stillStarts: (run, now) => h.watcher.stillStarts(run, now), confinedPrompt: (_, prompt) => prompt,
      });
    },
    async on(first: AppStart, extra: Partial<RoutineInput> = {}) {
      await h.watcher.readOffers();
      const { id } = h.manager.create({ name: "R", prompt: "x", botId: "bot-a", starts: [first], enabled: true, perHour: 20, perDay: 40, ...extra }, person);
      await h.watcher.tick();
      return id;
    },
    /** Goes on by this long, in steps no jump of the clock is seen in. */
    async go(ms: number, each = 30 * SECOND) { for (const end = h.now + ms; h.now < end;) { h.now = Math.min(end, h.now + each); await h.watcher.tick(); } },
    async at(ms: number) { h.now = ms; await h.watcher.tick(); },
    keys: (id: string) => (h.db.prepare("SELECT event_key FROM routine_events WHERE routine_id = ? AND outcome <> 'before'").all(id) as { event_key: string }[]).map((row) => row.event_key),
    outcome: (id: string, key: string) => (h.db.prepare("SELECT outcome FROM routine_events WHERE routine_id = ? AND event_key = ?").get(id, key) as { outcome: string } | undefined)?.outcome,
    mark: () => JSON.parse(h.store.watches()[0]!.bookmark!) as { T: number; at: number; open?: { from: number; to: number } },
    one: (id: string) => h.manager.listRoutines().find((routine) => routine.id === id)!,
    missed: (id: string) => h.store.missedAt(id),
  };
  h.open();
  return h;
}
function answer(things: Thing[], connection: string, args: Record<string, unknown>): unknown {
  const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const iso = (at: number) => new Date(at).toISOString();
  const said = (thing: Thing) => ({ id: thing.id, title: thing.id, draft: thing.draft ?? false, by: thing.by ?? "eve", made: thing.broken ? "soon" : iso(thing.made), changed: iso(thing.changed ?? thing.made) });
  const by = args.sort === "changed" ? (thing: Thing) => thing.changed ?? thing.made : (thing: Thing) => thing.made;
  const sorted = [...things].sort((a, b) => by(b) - by(a) || Number(b.id.split("-")[1]) - Number(a.id.split("-")[1]));
  if (connection === "tasks") {
    const from = Date.parse(args.since as string), to = args.until === undefined ? Infinity : Date.parse(args.until as string), at = Number(args.cursor ?? 0);
    const all = sorted.filter(({ made }) => made >= from && made < to);
    return { content: [], structuredContent: { events: all.slice(at, at + 100).map(said), ...(all.length > at + 100 ? { more: String(at + 100) } : {}) } };
  }
  const page = Number(args.page ?? 1), some = sorted.slice((page - 1) * 100, page * 100).map(said);
  return text(connection === "shelf" ? { books: some } : some);
}
const every = (h: ReturnType<typeof harness>, id: string, name: string, from: number) => {
  const want = h.things[name]!.slice(from).map((thing) => thing.id).sort();
  expect(h.keys(id).sort()).toEqual(want);
};

describe("a burst that one look cannot read", () => {
  it("of 1,200 is read over several looks, each item once, with what is new meanwhile always first, also over a stop", async () => {
    const h = harness();
    h.add("tasks", 3, start - HOUR, MINUTE);
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    h.add("tasks", 1_200, h.now, 100);
    for (let look = 0; look < 6; look++) {
      await h.go(5 * MINUTE);
      const fresh = h.things.tasks!.length;
      h.add("tasks", 30, h.now, SECOND);
      if (look === 1) h.open();
      await h.go(5 * MINUTE + 30 * SECOND);
      const known = new Set(h.keys(id));
      expect(h.things.tasks!.slice(fresh, fresh + 30).every((thing) => known.has(thing.id))).toBe(true);
    }
    every(h, id, "tasks", 3);
    expect(h.mark().open).toBeUndefined();
    expect(h.missed(id)).toBeUndefined();
  });

  it.each([0, 100])("of 1,200 within minutes is also read when nothing comes after it (%i ms apart)", async (apart) => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    h.add("tasks", 1_200, h.now, apart || 40);
    await h.go(20 * MINUTE);
    every(h, id, "tasks", 0);
    // Then a quiet list is one question for each look, and one more an hour.
    const before = h.calls.length;
    await h.go(2 * HOUR);
    expect(h.calls.length - before).toBeLessThanOrEqual(2 * 12 + 2 * 5);
    expect(h.missed(id)).toBeUndefined();
  });

  it("and a second one while the first is still open make one open stretch, and all of both is read", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(6 * MINUTE);
    h.add("tasks", 900, h.now - 5 * MINUTE, 330);
    await h.go(5 * MINUTE);
    expect(h.mark().open).toBeDefined();
    h.add("tasks", 900, h.now, 50);
    await h.go(40 * MINUTE);
    every(h, id, "tasks", 0);
    expect(h.missed(id)).toBeUndefined();
  });

  it("after days of quiet is read whole too, and nothing is said to be missing", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(MINUTE);
    h.add("tasks", 1, h.now);
    await h.go(2 * DAY, 50 * SECOND);
    h.add("tasks", 1_200, h.now, 100);
    await h.go(20 * MINUTE);
    every(h, id, "tasks", 0);
    expect(h.missed(id)).toBeUndefined();
  });

  it("is read whole from a service that knows only whole seconds", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    for (let second = 0; second < 40; second++) h.add("tasks", 30, h.now + second * SECOND);
    h.instead = ({ args }) => { if (typeof args.until === "string") args.until = `${args.until.slice(0, 19)}Z`; return undefined; };
    await h.go(25 * MINUTE);
    every(h, id, "tasks", 0);
    expect(h.missed(id)).toBeUndefined();
  });

  it("goes on with what is open while 450 new ones come between every two looks", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(6 * MINUTE);
    h.add("tasks", 700, h.now, 100);
    await h.go(5 * MINUTE);
    const { open } = h.mark();
    h.add("tasks", 450, h.now, 100);
    await h.go(5 * MINUTE);
    expect(h.mark().open).toEqual(open);
    await h.go(5 * MINUTE);
    every(h, id, "tasks", 0);
  });

  it("at one and the same time is said, and what is older is still read", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    const at = h.now;
    h.add("tasks", 200, at - MINUTE, 100);
    h.add("tasks", 800, at);
    await h.go(40 * MINUTE);
    const known = new Set(h.keys(id));
    expect(h.things.tasks!.slice(0, 200).every(({ id: key }) => known.has(key))).toBe(true);
    expect(known.size).toBeGreaterThanOrEqual(700);
    expect(h.missed(id)).toBeDefined();
    expect(h.mark().open).toBeUndefined();
  });

  it("where nothing older can be asked for is said once, and what was read starts", async () => {
    const h = harness();
    const id = await h.on(opened);
    await h.go(3 * MINUTE);
    h.add("code", 1_200, h.now, 100);
    await h.go(5 * MINUTE);
    const said = h.missed(id);
    expect(said).toBeDefined();
    expect(h.keys(id)).toHaveLength(500);
    await h.go(3 * HOUR);
    expect(h.missed(id)).toBe(said);
  });

  it("is given up twelve hours later, and that is said", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(MINUTE);
    h.add("tasks", 700, h.now, 100);
    await h.go(5 * MINUTE);
    expect(h.mark().open).toBeDefined();
    expect(h.missed(id)).toBeUndefined();
    await h.at(h.now + 13 * HOUR);
    expect(h.mark().open).toBeUndefined();
    expect(h.missed(id)).toBe(h.now);
  });
});

describe("a look", () => {
  it.each([["tasks", tasks], ["code", opened]] as const)("hides nothing and starts nothing when the newest item was deleted (%s)", async (name, first) => {
    const h = harness();
    h.add(name, 3, start - HOUR, MINUTE);
    const id = await h.on(first);
    h.things[name]!.pop();
    await h.go(6 * MINUTE);
    expect(h.keys(id)).toEqual([]);
    h.add(name, 1, h.now, 0, { id: "x-9" });
    await h.go(6 * MINUTE);
    expect(h.keys(id)).toEqual(["x-9"]);
  });

  it.each([["tasks", tasks], ["code", opened]] as const)("finds within the hour what comes in late, up to a day (%s)", async (name, first) => {
    const h = harness();
    const id = await h.on(first);
    await h.go(21 * HOUR, 50 * SECOND);
    h.add(name, 1, h.now, 0, { id: "x-4" });
    await h.go(6 * MINUTE);
    h.add(name, 1, h.now - 20 * HOUR, 0, { id: "x-1" });
    h.add(name, 1, h.now - 3 * HOUR, 0, { id: "x-2" });
    h.add(name, 1, start - 30 * MINUTE, 0, { id: "x-3" });
    await h.go(HOUR + 5 * MINUTE);
    expect([h.outcome(id, "x-1"), h.outcome(id, "x-2"), h.outcome(id, "x-3")]).toEqual(["late", "started", "before"]);
    expect(h.store.list(id, 10)).toHaveLength(4);
  });

  it("says nothing of a day before that is too long for one look", async () => {
    const h = harness();
    h.add("tasks", 2_000, start - DAY, 43 * SECOND);
    const id = await h.on(tasks);
    for (let hour = 0; hour < 4; hour++) { h.add("tasks", 80, h.now, 43 * SECOND); await h.go(HOUR); }
    await h.go(10 * MINUTE);
    every(h, id, "tasks", 2_000);
    expect(h.missed(id)).toBeUndefined();
  });

  it.each([["tasks", tasks], ["code", opened]] as const)("tells two at one time apart by their names (%s)", async (name, first) => {
    const h = harness();
    const id = await h.on(first);
    h.add(name, 1, h.now + 4 * MINUTE);
    await h.go(6 * MINUTE);
    h.add(name, 1, start + 4 * MINUTE);
    await h.go(6 * MINUTE);
    every(h, id, name, 0);
  });

  it("counts an item again when it comes to say what counts, and not for any other change", async () => {
    const h = harness();
    h.add("code", 1, start - 3 * DAY, 0, { id: "x-1", draft: true });
    h.add("code", 300, start - 90 * DAY, HOUR);
    const id = await h.on(becameReady);
    const [draft, old] = h.things.code!;
    old!.changed = start + MINUTE;
    await h.go(6 * MINUTE);
    expect(h.keys(id)).toEqual([]);
    Object.assign(draft!, { draft: false, changed: h.now });
    await h.go(6 * MINUTE);
    expect(h.keys(id)).toEqual(["x-1"]);
    draft!.changed = h.now;
    await h.go(6 * MINUTE);
    expect(h.manager.listRuns()).toHaveLength(1);
  });

  it.each(["gets a comment", "slips to the page before"])("does not take an old item for a new one when it %s while the first look reads", async (what) => {
    const h = harness();
    h.add("code", 250, start - 90 * DAY, HOUR);
    const [slips] = h.things.code!.slice(149), old = what === "gets a comment" ? h.things.code![100]! : slips!;
    let moved = false;
    h.instead = ({ args }) => {
      if (args.page !== 2 || moved) return undefined;
      moved = true;
      if (old === slips) h.things.code!.pop();
      else old.changed = h.now;
      return undefined;
    };
    const id = await h.on(becameReady);
    await h.go(10 * SECOND, 10 * SECOND);
    if (old === slips) old.changed = h.now;
    await h.go(10 * MINUTE);
    expect([moved, h.keys(id), h.manager.listRuns()]).toEqual([true, [], []]);
  });

  it("does not take an old item for a new one when nothing was heard of it for months", async () => {
    const h = harness();
    h.add("code", 150, start - 300 * DAY, HOUR);
    const id = await h.on(becameReady);
    for (let day = 1; day <= 100; day++) { await h.at(start + day * DAY); h.store.clean(h.now); }
    h.things.code![0]!.changed = h.now;
    await h.go(6 * MINUTE);
    expect([h.keys(id), h.manager.listRuns()]).toEqual([[], []]);
  });

  it("does not list an old item that moves up when others are deleted", async () => {
    const h = harness();
    h.add("code", 300, start - 300 * DAY, HOUR);
    const id = await h.on(opened);
    h.things.code!.splice(250);
    await h.go(2 * HOUR);
    expect(h.store.list(id, 10)).toEqual([]);
  });

  it("does not turn on where every item has to be read first and there are too many", async () => {
    const h = harness();
    h.add("code", 600, start - 90 * DAY, HOUR);
    await h.on(becameReady);
    expect(h.refused).toEqual(["Code Host: unavailable"]);
  });

  it.each([["tasks", tasks], ["code", opened]] as const)("lists all after three days of sleep, and runs only the last twelve hours (%s)", async (name, first) => {
    const h = harness();
    const id = await h.on(first);
    h.add(name, 72, start + HOUR, HOUR);
    await h.at(start + 73 * HOUR);
    every(h, id, name, 0);
    expect(h.store.list(id, 100).filter(({ outcome }) => outcome === "started")).toHaveLength(12);
    expect(h.missed(id)).toBeUndefined();
  });

  it("says so when more came during a sleep than can still start something", async () => {
    const h = harness();
    const id = await h.on(tasks);
    h.add("tasks", 1_500, start + HOUR, 3 * MINUTE);
    await h.at(start + 76 * HOUR);
    expect(h.missed(id)).toBe(h.now);
    expect(h.mark().open).toBeUndefined();
  });

  it("never asks beyond what the service gives, and says so only when it was not looked for that long", async () => {
    const h = harness();
    h.add("tasks", 1, start - HOUR);
    h.instead = ({ args }) => { if (Date.parse(args.since as string) < h.now - 7 * DAY) throw new ConnectionCallError("rpc", -32000, "too old"); return undefined; };
    const id = await h.on(tasks);
    for (let day = 1; day <= 9; day++) await h.at(start + day * DAY);
    expect([h.told, h.missed(id)]).toEqual([[], undefined]);
    await h.at(h.now + 8 * DAY);
    expect(h.told).toEqual([]);
    expect(h.missed(id)).toBe(h.now);
  });

  it("reads the others when one item cannot be read, says so, and has it once it can be read", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    h.add("tasks", 1_200, h.now, 100);
    const broken = h.things.tasks![1_100]!;
    broken.broken = true;
    await h.go(15 * MINUTE + 30 * SECOND);
    expect(h.keys(id)).toHaveLength(1_199);
    expect(h.missed(id)).toBeDefined();
    broken.broken = false;
    h.things.tasks!.splice(0, 1_000);
    await h.go(HOUR);
    expect(h.keys(id)).toContain(broken.id);
  });

  it("does not take items it cannot read at all for none", async () => {
    const h = harness();
    const id = await h.on(opened);
    const mark = h.mark();
    h.add("code", 2, h.now + MINUTE, 0, { broken: true });
    await h.go(6 * MINUTE);
    expect(h.one(id).notWatching).toMatchObject({ why: "changed" });
    expect(h.mark()).toEqual(mark);
  });

  it.each([["tasks", tasks], ["code", opened]] as const)("loses nothing and repeats nothing when the list is wrongly empty for two days (%s)", async (name, first) => {
    const h = harness();
    h.add(name, 5, start - HOUR, MINUTE);
    const id = await h.on(first);
    h.add(name, 5, h.now + MINUTE, MINUTE);
    await h.go(7 * MINUTE);
    const full = h.things[name]!;
    h.things[name] = [];
    for (let hour = 1; hour <= 47; hour++) await h.at(h.now + HOUR);
    h.things[name] = [...full, { id: "x-1", made: start + 2 * HOUR }, { id: "x-2", made: h.now - 5 * HOUR }];
    await h.at(h.now + HOUR);
    expect(h.keys(id).sort()).toEqual([...full.slice(5).map((thing) => thing.id), "x-1", "x-2"].sort());
    expect(h.outcome(id, "x-2")).toBe("started");
  });

  it("says that the sign-in ended, and catches up after a new one", async () => {
    const h = harness();
    const id = await h.on(tasks);
    h.instead = () => { throw new NotLooked("signed-out"); };
    await h.go(6 * MINUTE);
    expect(h.told).toEqual(["Tasks: signed-out"]);
    h.add("tasks", 3, h.now, MINUTE);
    await h.go(5 * HOUR);
    h.instead = undefined;
    await h.go(HOUR);
    every(h, id, "tasks", 0);
    expect(h.told).toHaveLength(1);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it("that was not saved before a stop is made again", async () => {
    const h = harness();
    const id = await h.on(tasks);
    h.add("tasks", 3, h.now + MINUTE);
    const save = vi.spyOn(h.store, "save").mockImplementation(() => { throw new Error("stopped"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await h.go(5 * MINUTE);
    h.watcher.stop();
    save.mockRestore();
    h.open();
    await h.watcher.readOffers();
    await h.go(MINUTE);
    every(h, id, "tasks", 0);
  });

  it("starts the run afterwards for what came while nothing could be written", async () => {
    const h = harness();
    const id = await h.on(tasks);
    h.add("tasks", 1, h.now + MINUTE);
    const full = () => { throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }); };
    const mocks = [vi.spyOn(h.store, "save").mockImplementation(full), vi.spyOn(h.store, "tryWriting").mockImplementation(full), vi.spyOn(console, "error").mockImplementation(() => {})];
    await h.go(20 * MINUTE);
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    for (const mock of mocks) mock.mockRestore();
    await h.go(6 * MINUTE);
    expect(h.manager.listRuns()).toHaveLength(1);
  });

  it("finds within the hour what slipped between two pages", async () => {
    const h = harness();
    const id = await h.on(opened);
    await h.go(MINUTE);
    h.add("code", 150, h.now, SECOND);
    // One goes away after the first page was read, so the rest move up by one.
    h.instead = ({ args }) => { if (args.page === 2 && h.things.code!.length === 150) h.things.code!.pop(); return undefined; };
    await h.go(6 * MINUTE);
    await h.go(HOUR);
    const known = new Set(h.keys(id));
    expect(h.things.code!.every((thing) => known.has(thing.id))).toBe(true);
  });

  it.each(["off", "deleted", "not allowed"])("makes no call for an app that is %s, says it once, and catches up when it is there again", async (what) => {
    const h = harness();
    const id = await h.on(tasks);
    const { tasks: its } = h.servers;
    // As the settings and the company's rules give them (server/runtime.ts).
    const entry = { ...its!, enabled: what !== "off" }, company = new ManagedDesktopPolicy();
    undo.push(() => company.close());
    company.apply({ organizationId: "11111111-1111-4111-8111-111111111111", organizationName: "Fixture Agency", expiresAt: Date.now() + 60_000, version: 3, companyModelsOnly: false, allowedEngines: "all",
      mcp: { allowCustom: what !== "not allowed", allowlist: ["another"] }, computers: { thisComputer: true, localVm: true, box: true, vps: true }, remoteAccess: true } satisfies ManagedPolicy);
    const servers = company.filterMcp(customMcpServers({ mcpServers: what === "deleted" ? {} : { tasks: entry } }, ["tasks"]));
    expect(servers).toEqual({});
    h.servers = servers;
    const calls = h.calls.length;
    h.add("tasks", 2, h.now + MINUTE, MINUTE);
    await h.go(3 * HOUR);
    expect([h.calls.length, h.told, h.manager.listRuns()]).toEqual([calls, ["Tasks: gone"], []]);
    h.servers.tasks = its!;
    await h.go(HOUR);
    every(h, id, "tasks", 0);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it("starts nothing from what still waits once the connection is off, and goes on when it is there again", async () => {
    const h = harness();
    await h.on(tasks, { perHour: 2 });
    h.add("tasks", 6, h.now, SECOND);
    while (!h.manager.listRuns().length) await h.go(10 * SECOND, 10 * SECOND);
    const { tasks: its } = h.servers;
    await h.go(HOUR - 10 * SECOND, 10 * SECOND);
    delete h.servers.tasks;
    await h.go(MINUTE, 10 * SECOND);
    expect(h.manager.listRuns()).toHaveLength(2);
    await h.go(3 * HOUR);
    expect(h.manager.listRuns()).toHaveLength(2);
    h.servers.tasks = its!;
    await h.go(4 * HOUR);
    expect(h.manager.listRuns()).toHaveLength(6);
  });

  describe("when the connection is there again after three hours", () => {
    /** The next round is due ten seconds later, long before the pause is over. */
    const again = async (h: ReturnType<typeof harness>, id: string, name?: string) => {
      const calls = h.calls.length;
      h.source.changed(name);
      await h.go(10 * SECOND, 10 * SECOND);
      expect(h.calls.length).toBeGreaterThan(calls);
      expect(h.one(id).notWatching ?? null).toBeNull();
      expect(h.outcome(id, "tasks-0")).toBe("started");
    };
    it.each([["it was switched off", "tasks"], ["the company's policy did not allow it", undefined]])("looks at once: %s", async (_, name) => {
      const h = harness(), id = await h.on(tasks), its = h.servers.tasks!;
      delete h.servers.tasks;
      await h.go(3 * HOUR);
      h.add("tasks", 1, h.now - MINUTE);
      h.servers.tasks = its;
      await again(h, id, name);
    });
    it("looks at once after a new sign-in, though the app said no a moment ago", async () => {
      const h = harness(), id = await h.on(tasks);
      h.instead = () => { throw new NotLooked("signed-out"); };
      await h.go(3 * HOUR);
      const calls = h.calls.length;
      while (h.calls.length === calls) await h.go(10 * SECOND, 10 * SECOND);
      h.add("tasks", 1, h.now - MINUTE);
      h.instead = undefined;
      await again(h, id, "tasks");
    });
    it("looks once more when it is there again while a look still fails", async () => {
      const h = harness(), id = await h.on(tasks);
      h.instead = () => { throw new NotLooked("signed-out"); };
      await h.go(3 * HOUR);
      h.add("tasks", 1, h.now - MINUTE);
      let there = false;
      h.instead = () => {
        if (there) return undefined;
        there = true;
        h.source.changed("tasks");
        throw new NotLooked("signed-out");
      };
      while (!there) await h.go(7 * SECOND, 7 * SECOND);
      await h.go(10 * SECOND, 10 * SECOND);
      expect(h.outcome(id, "tasks-0")).toBe("started");
    });
    it("does not look for a routine that is well, for another connection, for an app that asked for the wait, or while it is still off", async () => {
      const h = harness();
      await h.on(tasks);
      let calls = h.calls.length;
      while (h.calls.length === calls) await h.go(10 * SECOND, 10 * SECOND);
      calls = h.calls.length;
      h.source.changed("tasks");
      await h.go(20 * SECOND, 10 * SECOND);
      expect(h.calls).toHaveLength(calls);
      h.instead = () => { throw new NotLooked("signed-out"); };
      await h.go(HOUR);
      const failed = h.calls.length;
      h.source.changed("code");
      await h.go(20 * SECOND, 10 * SECOND);
      expect(h.calls).toHaveLength(failed);

      const busy = harness();
      await busy.on(tasks);
      busy.instead = () => { throw new ConnectionCallError("unavailable", -32603, "no", { status: 429, retryAfterMs: 2 * HOUR }); };
      await busy.go(6 * MINUTE);
      const asked = busy.calls.length, { failures: waits } = busy.store.watches()[0]!;
      busy.source.changed("tasks");
      await busy.go(20 * SECOND, 10 * SECOND);
      expect(busy.calls).toHaveLength(asked);
      expect(busy.store.watches()[0]!.failures).toBe(waits);

      const off = harness();
      await off.on(tasks);
      delete off.servers.tasks;
      await off.go(HOUR);
      const { failures } = off.store.watches()[0]!;
      off.source.changed("tasks");
      await off.go(20 * SECOND, 10 * SECOND);
      expect(off.store.watches()[0]!.failures).toBe(failures);
    });
  });

  it("does not go to another app that got the connection's name", async () => {
    const h = harness();
    const id = await h.on(tasks);
    const calls = h.calls.length;
    h.servers.tasks = app("code.example.test");
    await h.go(6 * MINUTE);
    expect(h.calls).toHaveLength(calls);
    expect(h.one(id).notWatching).toMatchObject({ why: "gone" });
  });
});

describe("the names in the list of what came in", () => {
  const named = async (start: AppStart, connection: string, host: string, answers: () => unknown) => {
    const h = harness(LIST_ROWS);
    h.servers = { [connection]: app(host) };
    h.instead = answers;
    const id = await h.on(start);
    await h.go(3 * MINUTE);
    return { h, names: () => h.store.list(id, 10).map(({ name }) => name) };
  };

  it("are the number and the title of a pull request, cut and in one line", async () => {
    let pulls: unknown[] = [];
    const { h, names } = await named({ ...on("github", "pull-request-opened", "connection:code"), settings: { owner: "team", repo: "web" } }, "code", "api.githubcopilot.com", () => ({ content: [{ type: "text", text: JSON.stringify(pulls) }] }));
    const time = new Date(h.now).toISOString();
    pulls = [{ number: 7, title: `Fix\n it ${"x".repeat(100)}`, user: { login: "eve" }, created_at: time, updated_at: time }];
    await h.go(6 * MINUTE);
    expect(names()).toEqual([`#7 Fix it ${"x".repeat(69)}…`]);
    expect(names()[0]).toHaveLength(80);
  });

  it("are the text of a task", async () => {
    let events: unknown[] = [];
    const { h, names } = await named(on("todoist", "task-added", "connection:list"), "list", "ai.todoist.net", () => ({ content: [], structuredContent: { events, hasMore: false } }));
    events = [{ id: "91", objectType: "task", objectId: "t1", eventType: "added", eventDate: new Date(h.now).toISOString(), parentProjectId: "p1", initiatorId: null, extraData: { content: "Buy milk" } }];
    await h.go(6 * MINUTE);
    expect(names()).toEqual(["Buy milk"]);
  });
});

describe("a pull request that the connected account opened itself", () => {
  it.each(["pull-request-opened", "pull-request-ready"])("starts a run like any other (%s)", async (what) => {
    const h = harness(LIST_ROWS);
    h.servers = { code: app("api.githubcopilot.com") };
    const time = (at: number) => new Date(at).toISOString().replace(".000", "");
    const pull = (number: number) => ({ number, title: `Change ${number}`, draft: false, user: { login: "me" }, created_at: time(h.now), updated_at: time(h.now) });
    let pulls: unknown[] = [];
    h.instead = ({ tool }) => ({ content: [{ type: "text", text: JSON.stringify(tool === "get_me" ? { login: "me" } : pulls) }] });
    const id = await h.on({ ...on("github", what, "connection:code"), settings: { owner: "team", repo: "web" } });
    await h.go(3 * MINUTE);
    pulls = [pull(7)];
    await h.go(6 * MINUTE);
    expect(h.outcome(id, "7")).toBe("started");
    expect(h.manager.listRuns()).toHaveLength(1);
  });
});

describe("something that goes wrong in the middle of a look", () => {
  const busy = () => { throw new ConnectionCallError("unavailable", -32603, "no", { status: 429, retryAfterMs: 20 * MINUTE }); };
  it("keeps what is new and starts its runs, and lets the whole connection wait", async () => {
    const h = harness();
    const id = await h.on(tasks), other = await h.on({ ...tasks, id: "that" }, { name: "Other" });
    await h.go(3 * MINUTE);
    h.add("tasks", 1_200, h.now, 100);
    await h.go(5 * MINUTE);
    const open = h.mark().open!;
    h.add("tasks", 3, h.now, SECOND);
    const until = h.now + 5 * MINUTE;
    h.instead = ({ args }) => (args.until === undefined ? undefined : busy());
    await h.go(5 * MINUTE + 10 * SECOND);
    for (const one of [id, other]) expect(h.keys(one)).toContain("tasks-1202");
    expect(h.mark().open).toEqual(open);
    const calls = h.calls.filter(({ at }) => at > until - 5 * MINUTE).length;
    await h.go(15 * MINUTE);
    expect(h.calls.filter(({ at }) => at > until - 5 * MINUTE)).toHaveLength(calls);
    h.instead = undefined;
    await h.go(50 * MINUTE);
    every(h, id, "tasks", 0);
    every(h, other, "tasks", 0);
  });

  /** An app that never answers these questions. A look as a whole has a second. */
  const silent = (h: ReturnType<typeof harness>, which: (args: Record<string, unknown>) => boolean) => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const end = new AbortController(); setTimeout(() => end.abort(), 1_000); return end.signal; });
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.instead = ({ args }) => (which(args) ? new Promise(() => {}) : undefined);
  };

  it("keeps what is new when an older question is never answered, and asks that one again only an hour later", async () => {
    const h = harness();
    h.add("tasks", 1, start - HOUR);
    const id = await h.on(tasks);
    silent(h, (args) => args.until !== undefined);
    await h.go(58 * MINUTE);
    h.add("tasks", 1, h.now);
    await h.go(10 * MINUTE);
    expect(h.outcome(id, "tasks-1")).toBe("started");
    await h.go(45 * MINUTE);
    expect(h.calls.filter(({ args }) => args.until !== undefined)).toHaveLength(1);
    expect(h.told).toEqual([]);
  });

  it("goes on through a burst at an app that allows only four calls for each look", async () => {
    const h = harness();
    const id = await h.on(tasks);
    await h.go(3 * MINUTE);
    h.add("tasks", 1_200, h.now, 100);
    h.instead = ({ nth }) => (h.calls.filter(({ at }) => at > h.now - MINUTE).length > 4 && nth ? busy() : undefined);
    await h.go(4 * HOUR);
    every(h, id, "tasks", 0);
    expect(h.missed(id)).toBeUndefined();
  });

  it("is waited for once when an app does not answer at all, not by each routine there", async () => {
    const h = harness();
    const ids: string[] = [];
    for (let n = 0; n < 6; n++) ids.push(await h.on({ ...on("tasks", "noted", "connection:tasks"), settings: { list: `list ${n}` } }, { name: `R${n}` }));
    await h.go(5 * MINUTE + 10 * SECOND);
    silent(h, () => true);
    const calls = h.calls.length;
    await h.go(5 * MINUTE);
    // Four look at once. The others hear it from them.
    expect(h.calls.length - calls).toBe(4);
    h.instead = undefined;
    h.add("tasks", 1, h.now);
    await h.go(15 * MINUTE);
    for (const id of ids) expect(h.keys(id)).toEqual(["tasks-0"]);
  });

  it("has every routine read what is new when only older questions are not answered, and does not have each wait for that", async () => {
    const h = harness();
    h.add("tasks", 1, start - HOUR);
    const ids: string[] = [];
    for (let n = 0; n < 6; n++) ids.push(await h.on({ ...on("tasks", "noted", "connection:tasks"), settings: { list: `list ${n}` } }, { name: `R${n}` }));
    silent(h, (args) => args.until !== undefined);
    await h.go(56 * MINUTE);
    h.add("tasks", 1, h.now);
    while (!h.calls.some(({ args }) => args.until !== undefined)) await h.go(10 * SECOND, 10 * SECOND);
    for (const id of ids) expect(h.keys(id)).toEqual(["tasks-1"]);
    expect(h.calls.filter(({ args }) => args.until !== undefined)).toHaveLength(4);
  });

  it("keeps what is new when the app does not even open for the older question", async () => {
    let openings = 0;
    const made = new Date(start - 2 * MINUTE).toISOString(), page = JSON.stringify({ content: [], structuredContent: { events: [{ id: "a", made }] } });
    const source = new LookingSource({ rows: ROWS, now: () => start, mostMs: 100, servers: () => ({ tasks: app("tasks.example.test") }), look: async (_, __, ___, work) => (++openings > 1 ? new Promise(() => {}) : work(async () => page, () => {})) });
    const look = (at: number) => source.catchUp({ routineId: "r", key: "k", start: tasks }, JSON.stringify({ T: start - 10 * MINUTE, at, floor: 0 }), new AbortController().signal);
    await look(start - 1);
    // Its first part is answered already, and its last look was in another hour.
    expect(await look(start - HOUR)).toMatchObject({ events: [{ key: "a" }], trouble: { why: "unreachable" } });
    expect(openings).toBe(2);
  });

  it("does so too in the part for the day before", async () => {
    const h = harness();
    h.add("tasks", 1, start - HOUR);
    const id = await h.on(tasks);
    h.instead = ({ args }) => (args.until === undefined ? undefined : busy());
    await h.go(58 * MINUTE);
    h.add("tasks", 1, h.now);
    await h.go(10 * MINUTE);
    expect(h.outcome(id, "tasks-1")).toBe("started");
  });

  it("does not call the app for a routine that goes on, or for the form, while it waits", async () => {
    const h = harness();
    await h.on(tasks);
    h.instead = busy;
    await h.go(5 * MINUTE + 10 * SECOND);
    const calls = h.calls.length;
    await h.on(tasks, { name: "Other" });
    expect([h.refused, (await h.watcher.past(tasks)).trouble?.why, h.calls.length]).toEqual([["Tasks: busy"], "busy", calls]);
  });

  it("counts several refusals at one moment as one", async () => {
    const h = harness();
    await h.on(tasks);
    await h.on(on("tasks", "noted", "connection:tasks"), { name: "Other" });
    h.instead = async () => { await new Promise((later) => setTimeout(later, 20)); throw new ConnectionCallError("unavailable", -32603, "no", { status: 429 }); };
    const before = h.calls.length;
    while (h.calls.length === before) await h.go(10 * SECOND, 10 * SECOND);
    const calls = h.calls.length;
    expect(calls - before).toBe(2);
    h.instead = undefined;
    await h.go(5 * MINUTE + 20 * SECOND);
    expect(h.calls.length).toBeGreaterThan(calls);
  });

  it("asks less and less often when the service does not say how long to wait, and is told once", async () => {
    const h = harness();
    const id = await h.on(tasks);
    h.instead = () => { throw new ConnectionCallError("unavailable", -32603, "no", { status: 429 }); };
    const calls = h.calls.length;
    await h.go(3 * HOUR);
    expect(h.calls.length - calls).toBeLessThanOrEqual(7);
    expect(h.told).toEqual(["Tasks: busy"]);
    h.instead = undefined;
    h.add("tasks", 1, h.now);
    await h.go(70 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
    every(h, id, "tasks", 0);
  });

  it.each([
    ["error", () => ({ isError: true, content: [{ type: "text", text: "try later" }] })],
    ["changed", () => ({ content: [{ type: "text", text: "Here are your tasks" }] })],
    ["refused", () => { throw new ConnectionCallError("unavailable", -32603, "no", { status: 403 }); }],
    ["unreachable", () => { throw new ConnectionCallError("outcome-unknown", -32603, "no"); }],
  ] as const)("is told in the right words (%s)", async (why, instead) => {
    const h = harness();
    await h.on(tasks);
    h.instead = instead;
    await h.go(40 * MINUTE);
    expect(h.told).toEqual([`Tasks: ${why}`]);
  });
});

describe("a clock of this Mac that is wrong", () => {
  const wrong = [["ahead", -10 * MINUTE], ["behind", 10 * MINUTE]] as const;
  for (const [name, first] of [["tasks", tasks], ["code", opened]] as const) {
    it.each(wrong)(`loses nothing on a busy list, ten minutes %s (${name})`, async (_, ahead) => {
      const h = harness();
      h.ahead = ahead;
      h.add(name, 2_000, start - 20 * HOUR, 36 * SECOND);
      const id = await h.on(first);
      await h.go(15 * MINUTE);
      const from = h.things[name]!.length;
      for (let n = 0; n < 24; n++) { h.add(name, 40, h.now, 7 * SECOND); await h.go(5 * MINUTE); }
      await h.go(15 * MINUTE);
      const known = new Set(h.keys(id));
      expect(h.things[name]!.slice(from).filter((thing) => !known.has(thing.id))).toEqual([]);
      expect(h.missed(id)).toBeUndefined();
    });
    it.each(wrong)(`finds the next item within one look, ten minutes %s (${name})`, async (_, ahead) => {
      const h = harness();
      h.ahead = ahead;
      const id = await h.on(first);
      await h.go(15 * MINUTE);
      h.add(name, 1, h.now);
      await h.go(5 * MINUTE + 30 * SECOND);
      every(h, id, name, 0);
    });
  }
  it.each([["hours", 5 * HOUR], ["days", 40 * DAY]])("does not let an item dated %s ahead hide what comes after it", async (_, ahead) => {
    const h = harness();
    if (ahead > DAY) h.ahead = -10 * MINUTE;
    const id = await h.on(tasks);
    await h.go(15 * MINUTE);
    h.add("tasks", 1, h.now + ahead);
    await h.go(6 * MINUTE);
    h.add("tasks", 1, h.now);
    await h.go(6 * MINUTE);
    expect(h.keys(id)).toContain("tasks-1");
  });
});

describe("the first look", () => {
  it.each([["tasks", tasks], ["code", opened], ["shelf", shelf]] as const)("counts what is there as seen, however much (%s)", async (name, first) => {
    const h = harness();
    h.add(name, 400, start - 10 * HOUR, MINUTE);
    const id = await h.on(first);
    await h.go(2 * HOUR);
    expect(h.keys(id)).toEqual([]);
    h.add(name, 1, h.now);
    await h.go(6 * MINUTE);
    every(h, id, name, 400);
  });

  it.each([["tasks", tasks], ["code", opened]] as const)("that succeeds hours later counts what came since the turning on (%s)", async (name, first) => {
    const h = harness();
    h.add(name, 2, start - HOUR, MINUTE);
    h.instead = () => { throw new ConnectionCallError("unavailable", -32603, "no"); };
    const id = await h.on(first, { schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    h.add(name, 700, start + HOUR, SECOND);
    await h.go(5 * HOUR);
    h.instead = undefined;
    await h.go(3 * HOUR);
    if (name === "tasks") every(h, id, name, 2);
    else expect([h.keys(id).length, h.missed(id) !== undefined]).toEqual([500, true]);
  });

  it("holds the row against two answers, and does not turn on with names that change, repeat, or stand in another order", async () => {
    const h = harness();
    h.add("tasks", 5, start - HOUR, MINUTE);
    const list = (names: string[], turned = false) => ({ content: [], structuredContent: { events: names.map((id, at) => ({ id, title: id, made: new Date(start - (turned ? 9 - at : at) * MINUTE).toISOString() })) } });
    for (const wrong of [({ nth }: { nth: number }) => list([`a${nth}`, `b${nth}`]), () => list(["a", "a"]), () => list(["a", "b", "c"], true), () => list(["", "b"])]) {
      h.instead = wrong;
      await h.on(tasks);
    }
    expect(h.refused).toEqual(Array(4).fill("Tasks: changed"));
    h.instead = () => list(["a", "b"]);
    expect(h.one(await h.on(tasks)).enabled).toBe(true);
  });
});

describe("routines on one connection", () => {
  it("look together: ten ask once, and one turned on later asks for itself first", async () => {
    const h = harness();
    h.add("tasks", 1, start - HOUR);
    const ids: string[] = [];
    for (let n = 0; n < 10; n++) ids.push(await h.on(tasks, { name: `R${n}` }));
    await h.go(10 * MINUTE + 10 * SECOND, 10 * SECOND);
    const calls = h.calls.length;
    h.add("tasks", 1, h.now);
    await h.go(5 * MINUTE, 10 * SECOND);
    expect(h.calls.length - calls).toBe(1);
    for (const id of ids) expect(h.keys(id)).toEqual(["tasks-1"]);
    // Nothing that was read before it went on is used for the eleventh.
    const late = await h.on(tasks, { name: "Late" });
    expect(h.calls.length - calls).toBeGreaterThan(1);
    expect(h.keys(late)).toEqual([]);
    await h.go(5 * MINUTE, 10 * SECOND);
    expect(h.keys(late)).toEqual([]);
  });

  it("are logged only when a look brings something", async () => {
    const h = harness();
    await h.on(tasks);
    const before = h.brought;
    await h.go(30 * MINUTE);
    expect(h.brought).toBe(before);
    h.add("tasks", 1, h.now);
    await h.go(10 * MINUTE);
    expect(h.brought).toBe(before + 1);
  });
});

describe("a list that is read whole", () => {
  it("knows by name what is new, and is not offered when it is too long", async () => {
    const h = harness();
    h.add("shelf", 5, start - DAY);
    const id = await h.on(shelf);
    h.add("shelf", 2, h.now + MINUTE);
    await h.go(10 * MINUTE);
    every(h, id, "shelf", 5);
    h.add("shelf", 600, start - DAY);
    await h.on(shelf);
    expect(h.refused).toEqual(["Shelf: unavailable"]);
  });
});

describe("what a start would have seen lately", () => {
  it("is the last day, newest first, and nothing is kept from it", async () => {
    const h = harness();
    h.add("tasks", 3, start - 2 * HOUR, MINUTE);
    h.add("tasks", 1, start - 3 * DAY);
    await h.watcher.readOffers();
    const { events } = await h.watcher.past(tasks);
    expect(events.map(({ key }) => key)).toEqual(["tasks-2", "tasks-1", "tasks-0"]);
    expect(h.store.watches()).toEqual([]);
  });
});

describe("the rows", () => {
  it("are whole, and each start is offered for each connection to its app", async () => {
    for (const row of LIST_ROWS) {
      expect(new Set(LIST_ROWS.map(({ app: name, start: what }) => `${name}/${what}`)).size).toBe(LIST_ROWS.length);
      if (row.kind === "range") expect([row.from, row.to].every(Boolean)).toBe(true);
      if (row.only) expect(row.allAtFirst).toBe(true);
    }
    const source = new LookingSource({ rows: LIST_ROWS, look: async () => { throw new Error("asked"); }, servers: () => ({ work: app("api.githubcopilot.com"), home: app("api.githubcopilot.com"), list: app("ai.todoist.net"), notes: { command: "x", args: [], env: {} }, other: app("todoist.example.test") }) });
    const offers = await source.starts();
    expect(offers.map(({ connection, start: what }) => `${connection} ${what}`)).toEqual([
      "connection:work pull-request-opened", "connection:work pull-request-ready", "connection:home pull-request-opened", "connection:home pull-request-ready",
      "connection:list task-added", "connection:list task-completed", "connection:list task-commented",
    ]);
    expect(offers[0]).toMatchObject({ appName: "GitHub", account: "work", looks: true });
  });

  it("ask only tools that are known to read, in the app they name", () => {
    for (const { host, tool: name } of LIST_ROWS) {
      expect([name, onlyReads("mine", app(host), { name, annotations: { readOnlyHint: true } })]).toEqual([name, true]);
    }
  });

  it("read the answers of their apps as their published code writes them", async () => {
    const asked: { tool: string; args: Record<string, unknown> }[] = [];
    const pull = { number: 7, title: "Fix it", body: "Why", state: "open", draft: false, merged: false, html_url: "https://code.example.test/7", user: { login: "eve" }, labels: ["bug"], base: { ref: "main", sha: "0" }, created_at: "2026-12-01T07:00:00Z", updated_at: "2026-12-01T07:30:00Z" };
    let done: Record<string, unknown> & { eventDate: string } = { id: "91", objectType: "task", objectId: "t1", eventType: "completed", eventDate: "2026-12-01T07:00:00.000Z", parentProjectId: "p1", initiatorId: "u1", extraData: { content: "Buy milk" } };
    const source = new LookingSource({
      rows: LIST_ROWS, now: () => start, servers: () => ({ work: app("api.githubcopilot.com"), list: app("ai.todoist.net") }),
      look: async (_, tool, __, work) => work(async (args) => {
        asked.push({ tool, args });
        return JSON.stringify(tool === "find-activity" ? { content: [{ type: "text", text: "in words" }], structuredContent: { events: [done], hasMore: false } } : { content: [{ type: "text", text: JSON.stringify([pull]) }] });
      }, () => {}),
    });
    const past = async (name: string, what: string, settings?: AppStart["settings"]) => (await source.past(on(name, what, name === "github" ? "connection:work" : "connection:list") && { ...on(name, what, name === "github" ? "connection:work" : "connection:list"), ...(settings ? { settings } : {}) }, new AbortController().signal)).events;
    expect(await past("github", "pull-request-opened", { owner: "team", repo: "web" })).toEqual([{ key: "7", name: "#7 Fix it", at: Date.parse(pull.created_at),
      fields: { number: 7, title: "Fix it", text: "Why", by: ["eve"], draft: false, labels: ["bug"], into: "main", link: pull.html_url } }]);
    expect(asked[0]!.args).toEqual({ state: "all", sort: "created", direction: "desc", perPage: 100, owner: "team", repo: "web" });
    expect(await past("todoist", "task-completed")).toEqual([{ key: "91", name: "Buy milk", at: Date.parse(done.eventDate), fields: { text: "Buy milk", task: "t1", project: "p1", by: "u1" } }]);
    done = { ...done, id: "92", objectType: "comment", objectId: "c1", eventType: "added", extraData: { content: "Two litres" }, parentItemId: "t1" };
    expect((await past("todoist", "task-commented")).map(({ fields }) => fields)).toEqual([{ text: "Two litres", task: "t1", project: "p1", by: "u1" }]);
    expect(asked.pop()!.args).toMatchObject({ objectType: "comment", eventType: "added" });
    asked.pop();
    expect(asked.at(-1)!.args).toMatchObject({ objectType: "task", eventType: "completed", limit: 100, dateFrom: expect.stringMatching(/^2026-11-30T/) });
  });
});
