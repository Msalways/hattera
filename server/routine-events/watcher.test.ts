// Routines that start from an app, with two invented apps: a postbox that is
// looked at every few minutes, and a code host whose events arrive by
// themselves. Time is a number here, and nothing leaves this process.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppStart, OfferedStart, WatchTrouble } from "../../shared/routine-starts.ts";
import type { RoutineInput } from "../../shared/routines.ts";
import { HdbOpenError, openHdb } from "../hdb/open.ts";
import { changeRoutineFromScreen, ROUTINE_RESTARTED, RoutineManager } from "../routines.ts";
import { WatchProblem, type EventSource, type FoundEvent, type Look, type SourceListener, type Watch } from "./source.ts";
import { RoutineEventStore } from "./store.ts";
import { watchTroubleWords } from "./trouble.ts";
import { RoutineWatcher } from "./watcher.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const start = Date.UTC(2026, 11, 1, 8);
const undo: (() => void)[] = [];
afterEach(() => { for (const one of undo.splice(0).reverse()) one(); });

/** An app with a list of what happened in it. */
class InventedApp implements EventSource {
  readonly id: string;
  readonly offer: OfferedStart;
  readonly byItself: boolean;
  items: FoundEvent[] = [];
  trouble: WatchProblem | Error | null = null;
  wrong: WatchTrouble | null = null;
  /** It read what is new, and then something went wrong. */
  partly: WatchProblem | null = null;
  /** The first look could not read everything. */
  moreAtFirst = false;
  /** When it was looked at. */
  times: number[] = [];
  clock = () => 0;
  begun: string[] = [];
  stopped: string[] = [];
  looks = 0;
  listener: SourceListener | undefined;
  duringBegin: (() => void) | undefined;
  duringLook: (() => void) | undefined;
  stopTrouble: Error | null = null;
  constructor(id: string, byItself: boolean, offer: OfferedStart) {
    this.id = id;
    this.byItself = byItself;
    this.offer = offer;
  }
  async starts() { return [this.offer]; }
  arrives() { return this.byItself; }
  async begin(watch: Watch): Promise<Look> {
    if (this.trouble) throw this.trouble;
    const events = [...this.items];
    this.begun.push(watch.routineId);
    this.duringBegin?.();
    return { events, bookmark: String(events.length), ...(this.moreAtFirst ? { more: true as const } : {}) };
  }
  async stop(watch: Watch) {
    if (this.stopTrouble) throw this.stopTrouble;
    this.stopped.push(watch.routineId);
  }
  async catchUp(_watch: Watch, bookmark: string | undefined): Promise<Look> {
    this.looks++;
    this.times.push(this.clock());
    this.duringLook?.();
    if (this.trouble) throw this.trouble;
    // Tells the last one again, as many apps do.
    return { events: this.items.slice(Math.max(0, Number(bookmark ?? 0) - 1)), bookmark: String(this.items.length), ...(this.partly ? { trouble: this.partly } : {}) };
  }
  health() { return this.wrong; }
  async again(_watch: Watch, event: { key: string }) {
    if (this.trouble) throw this.trouble;
    return this.items.find(({ key }) => key === event.key) ?? this.items.find(({ key }) => key.split("@")[0] === event.key.split("@")[0]) ?? null;
  }
  listen(listener: SourceListener) { this.listener = listener; }
  async past(): Promise<Look> {
    if (this.trouble) throw this.trouble;
    return { events: this.items };
  }
}
const postbox = () => new InventedApp("post", false, {
  app: "postbox", appName: "Postbox", connection: "post:mine", start: "mail-arrived", words: "a mail arrives", settings: [], looks: true,
  fields: [{ key: "subject", words: "Subject", kind: "text" }, { key: "from", words: "From", kind: "people" }],
});
const codehost = () => new InventedApp("code", true, {
  app: "codehost", appName: "Code Host", connection: "code:team", start: "request-opened", words: "a request is opened",
  looks: false,
  settings: [{ key: "project", words: "Project", kind: "text", required: true }], fields: [{ key: "title", words: "Title", kind: "text" }, { key: "draft", words: "Draft", kind: "yes-no" }],
});
const mailStart: AppStart = { kind: "app", id: "mail", app: "postbox", start: "mail-arrived", connection: "post:mine" };
const requestStart: AppStart = { kind: "app", id: "request", app: "codehost", start: "request-opened", connection: "code:team", settings: { project: "web" } };
const person = { by: "person" as const };

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "routine-watcher-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const post = postbox(), code = codehost();
  const h = {
    now: start, post, code, told: [] as string[], toldOf: [] as string[][], refused: [] as string[], failed: [] as string[], lost: [] as string[], prompts: [] as string[], confined: [] as (boolean | undefined)[],
    db: undefined as unknown as DatabaseSync, file: join(dir, "routines.json"), noStore: false, whyNoStore: undefined as unknown, used: [] as string[], busy: false,
    manager: undefined as unknown as RoutineManager, store: undefined as unknown as RoutineEventStore, watcher: undefined as unknown as RoutineWatcher,
    /** Another process on the same files. */
    open() {
      const { db } = openHdb({ dataDir: dir, appVersion: "9.9.9" });
      let threads = 0;
      h.db = db;
      h.store = new RoutineEventStore(db);
      const watcher: RoutineWatcher = new RoutineWatcher({
        store: () => h.noStore ? null : h.store, sources: [post, code], manager: () => h.manager, now: () => h.now,
        storeFailure: () => h.whyNoStore, onStoreUse: (error) => { h.used.push(error === null ? "works" : "fails"); },
        onLost: (id) => h.lost.push(id),
        onTrouble: (ids, trouble) => { h.told.push(`${trouble.app}: ${trouble.why}`); h.toldOf.push(ids); },
      });
      h.watcher = watcher;
      h.manager = new RoutineManager({
        file: h.file, now: () => h.now, emit: () => {}, botState: () => h.busy ? "busy" : "ready", goalState: () => "ready",
        createTask: () => ({ threadId: `thread-${h.now}-${++threads}` }),
        startTurn: async (_bot, _thread, prompt, _on, _source, _error, confined) => { h.prompts.push(prompt); h.confined.push(confined); },
        appProblem: (version) => watcher.problem(version), notWatching: (id) => watcher.notWatching(id),
        onWatchRefused: (routine) => h.refused.push(`${routine.wentOff!.app}: ${routine.wentOff!.why}`),
        onRunFailed: (run) => h.failed.push(`${run.id}: ${run.error}`),
        onRemoved: (id) => watcher.removed(id), stillStarts: (run, now) => watcher.stillStarts(run, now),
        confinedPrompt: (run, prompt) => {
          const events = watcher.whatStarted(run);
          return events && `${prompt} ${JSON.stringify(events.map(({ fields }) => fields))}`;
        },
      });
      let closed = false;
      const close = () => { if (!closed) { closed = true; db.close(); } };
      undo.push(close);
      return close;
    },
    async at(ms: number) { h.now = ms; await h.watcher.tick(); },
    async on(extra: Partial<RoutineInput> = {}) {
      const made = h.manager.create({ name: "Mail", prompt: "Read it.", botId: "bot-a", starts: [mailStart], enabled: true, ...extra }, person);
      await h.watcher.tick();
      return made.id;
    },
    outcomes: (id: string) => h.store.list(id, 100).map(({ outcome }) => outcome).reverse(),
    runs: () => h.manager.listRuns(),
    one: (id: string) => h.manager.listRoutines().find((routine) => routine.id === id)!,
  };
  post.clock = code.clock = () => h.now;
  const close = h.open();
  return Object.assign(h, { close });
}
const mail = (key: string, at: number, fields: FoundEvent["fields"] = { subject: key, from: ["eve@outside.example"] }): FoundEvent => ({ key, at, fields });
async function ready() {
  const h = harness();
  await h.watcher.readOffers();
  return h;
}

describe("an event in an app", () => {
  it("starts one run each, and never for what was there when the routine went on", async () => {
    const h = await ready();
    h.post.items = [mail("old", start - HOUR)];
    const id = await h.on();
    expect(h.runs()).toEqual([]);
    h.post.items.push(mail("first", start + MINUTE), mail("second", start + 2 * MINUTE));
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started", "started"]);
    expect(h.runs().map((run) => ({ source: run.triggerSource, confined: run.confined, events: run.events?.length }))).toEqual([
      { source: "app", confined: true, events: 1 }, { source: "app", confined: true, events: 1 },
    ]);
    // Told again at the next look: nothing new.
    await h.at(start + 10 * MINUTE);
    await h.at(start + 15 * MINUTE);
    expect(h.runs()).toHaveLength(2);
    expect(h.post.looks).toBe(3);
  });

  it("gives the run what the event said, marked as text from outside", async () => {
    const h = await ready();
    await h.on();
    h.post.items.push(mail("hello", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.prompts).toEqual(['Read it. [{"subject":"hello","from":["eve@outside.example"]}]']));
    expect(h.confined).toEqual([true]);
  });

  it("counts for each routine by itself", async () => {
    const h = await ready();
    const first = await h.on(), second = await h.on({ name: "Other" });
    h.post.items.push(mail("both", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    expect([h.outcomes(first), h.outcomes(second)]).toEqual([["started"], ["started"]]);
  });

  it("starts at once when it arrives by itself, and is not looked for", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    const [watch] = h.store.watches();
    h.code.listener!.arrived(watch!, [{ key: "r1", at: start, fields: { title: "Plan", draft: false } }]);
    h.code.listener!.arrived(watch!, [{ key: "r1", at: start, fields: { title: "Plan", draft: false } }]);
    await vi.waitFor(() => expect(h.outcomes(id)).toEqual(["started"]));
    const looks = h.code.looks;
    await h.at(start + 30_000);
    expect(h.code.looks).toBe(looks);
  });

  it("is not lost when it arrives while the watch is being set up", async () => {
    const h = await ready();
    h.code.duringBegin = () => {
      const [wanted] = h.manager.wantedWatches()!;
      h.code.listener!.arrived(wanted!, [{ key: "early", at: h.now, fields: { title: "x", draft: false } }]);
    };
    const id = await h.on({ starts: [requestStart] });
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("of the connected account itself starts nothing", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push({ ...mail("mine", start + MINUTE), own: true });
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id)).toEqual(["own"]);
    expect(h.runs()).toEqual([]);
  });
});

describe("its bot is archived", () => {
  it.each([["an app alone", mailStart, undefined], ["an app and a time that is behind it", mailStart, { type: "once", at: start + 2 * HOUR }], ["an app that tells by itself", requestStart, undefined]] as const)("goes off with it, is offered again, and catches up on nothing: %s", async (_name, from, schedule) => {
    const h = await ready();
    const app = from === mailStart ? h.post : h.code;
    const id = await h.on({ starts: [from], ...(schedule ? { schedule } : {}) });
    h.now = start + HOUR;
    expect(h.manager.disableForBot("bot-a", "archived")).toEqual(["Mail"]);
    expect(h.one(id)).toMatchObject({ enabled: false, offByArchive: true });
    await h.at(start + HOUR + MINUTE);
    expect([app.stopped, h.store.watches()]).toEqual([[id], []]);

    app.items.push(mail("meanwhile", start + 2 * HOUR));
    await h.at(start + 3 * HOUR);
    expect(h.one(id)).toHaveProperty("offByArchive", true);
    expect(changeRoutineFromScreen(h.manager, id, { enabled: true, again: true })).toMatchObject({ enabled: true });
    await h.watcher.tick();
    app.items.push(mail("after", start + 3 * HOUR + MINUTE));
    app.listener!.interrupted();
    await h.at(start + 3 * HOUR + 5 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.runs().filter((run) => run.triggerSource === "app")).toHaveLength(1);
    expect(h.one(id)).not.toHaveProperty("offByArchive");
  });
});

describe("a stop in between", () => {
  it("does not lose an event that was saved and had not started", async () => {
    const h = await ready();
    const id = await h.on();
    const [watch] = h.store.watches();
    h.store.save(watch!, watch!.since, { events: [mail("saved", start + MINUTE)] }, start + MINUTE);
    h.close();
    h.open();
    await h.watcher.readOffers();
    await h.at(start + 2 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.runs()).toHaveLength(1);
  });

  it("does not start a second run when the first was made and not yet noted", async () => {
    const h = await ready();
    const id = await h.on();
    const [watch] = h.store.watches();
    h.store.save(watch!, watch!.since, { events: [mail("saved", start + MINUTE)] }, start + MINUTE);
    const [event] = h.store.waiting(id, start + MINUTE);
    const made = h.manager.startFromEvent(id, event!.id, mailStart)!;
    h.close();
    h.open();
    await h.watcher.readOffers();
    // However late: it did start.
    await h.at(start + 14 * HOUR);
    expect(h.runs().map((run) => run.id)).toEqual([made.runId]);
    expect(h.store.list(id, 10)).toMatchObject([{ outcome: "started", runId: made.runId }]);
  });

  it.each([["noted", true], ["not yet noted", false]] as const)("ends a run it cut off once, tells it once and does not start it again: %s", async (_name, noted) => {
    const h = await ready();
    const id = await h.on();
    if (noted) {
      h.post.items.push(mail("cut", start + MINUTE));
      await h.at(start + 5 * MINUTE);
    } else {
      const [watch] = h.store.watches();
      h.store.save(watch!, watch!.since, { events: [mail("cut", start + MINUTE)] }, start + MINUTE);
      h.manager.startFromEvent(id, h.store.waiting(id, start + MINUTE)[0]!.id, mailStart);
    }
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "running" }]));
    const runId = h.runs()[0]!.id;
    for (let restart = 1; restart <= 2; restart++) {
      h.close();
      const close = h.open();
      await h.watcher.readOffers();
      // The app tells it again too.
      await h.at(start + restart * HOUR);
      expect(h.runs()).toMatchObject([{ id: runId, status: "failed", error: ROUTINE_RESTARTED }]);
      expect(h.store.list(id, 10)).toMatchObject([{ outcome: "started", runId }]);
      expect([h.failed, h.prompts.length]).toEqual([[`${runId}: ${ROUTINE_RESTARTED}`], 1]);
      h.close = close;
    }
    expect(h.one(id).enabled).toBe(true);
  });

  it("starts nothing more once Hattera stops, and what waited behind a run that was cut off starts afterwards, once", async () => {
    const h = await ready(), id = await h.on();
    h.post.items.push(...["one", "two", "three"].map((key) => mail(key, start + MINUTE)));
    await h.at(start + 5 * MINUTE);
    const states = () => h.runs().map(({ status }) => status).sort();
    await vi.waitFor(() => expect(states()).toEqual(["queued", "queued", "running"]));
    const first = h.runs().find(({ status }) => status === "running")!;
    h.manager.close();
    const cut = h.manager.handleRuntimeEvent({ type: "turn.completed", threadId: first.threadId!, ok: false, stopReason: "interrupted" } as never);
    // Still known as the turn of that run, so that it is not told as done.
    expect(cut).toMatchObject({ id: first.id, status: "running" });
    h.manager.failThread(first.threadId!, "This provider was removed");
    for (let i = 0; i < 5; i++) await h.manager.tick();
    expect([states(), h.failed, h.prompts.length]).toEqual([["queued", "queued", "running"], [], 1]);

    h.close();
    undo.push(h.open());
    await h.watcher.readOffers();
    expect(h.failed).toEqual([`${first.id}: ${ROUTINE_RESTARTED}`]);
    for (const left of [2, 3]) {
      await h.manager.tick();
      await vi.waitFor(() => expect(h.prompts).toHaveLength(left));
      const { threadId } = h.runs().find(({ status }) => status === "running")!;
      h.manager.handleRuntimeEvent({ type: "turn.completed", threadId: threadId!, ok: true } as never);
    }
    await h.at(start + 10 * MINUTE);
    expect(states()).toEqual(["completed", "completed", "failed"]);
    expect([h.failed.length, h.prompts.length, h.outcomes(id)]).toEqual([1, 3, ["started", "started", "started"]]);
  });

  it("ends no run for its time limit while Hattera stops", async () => {
    const h = await ready();
    await h.on({ timeoutMinutes: 5 });
    h.post.items.push(mail("one", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "running" }]));
    h.manager.close();
    h.now += HOUR;
    await h.manager.tick();
    expect([h.runs()[0]!.status, h.failed]).toEqual(["running", []]);
  });

  it("keeps the result of a run that still finishes while Hattera stops", async () => {
    const h = await ready();
    await h.on();
    h.post.items.push(mail("one", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "running" }]));
    h.manager.close();
    h.manager.handleRuntimeEvent({ type: "turn.completed", threadId: h.runs()[0]!.threadId!, ok: true } as never);
    expect(h.runs()).toMatchObject([{ status: "completed" }]);
  });

  it("notes the run before an old run can leave the file", async () => {
    const h = await ready();
    const id = await h.on();
    const [watch] = h.store.watches();
    h.store.save(watch!, watch!.since, { events: [mail("saved", start + MINUTE)] }, start + MINUTE);
    const [event] = h.store.waiting(id, start + MINUTE);
    const { runId } = h.manager.startFromEvent(id, event!.id, mailStart)!;
    h.close();
    // It ended, and so many came after it that the next save drops it.
    const saved = JSON.parse(readFileSync(h.file, "utf8"));
    const [run] = saved.runs;
    Object.assign(run, { status: "completed", finishedAt: start + MINUTE });
    saved.runs.push(...Array.from({ length: 2_000 }, (_, n) => ({ ...run, id: `later-${n}`, events: undefined, triggerSource: "manual", manual: true })));
    writeFileSync(h.file, JSON.stringify(saved));
    h.open();
    h.now = start + 2 * MINUTE;
    // In the order the server starts them.
    h.watcher.start();
    undo.push(() => h.watcher.stop());
    h.manager.update(id, { name: "Saved again" }, person);
    expect(h.manager.runForEvent(event!.id)).toBeNull();
    await h.watcher.tick();
    expect(h.store.list(id, 10)).toMatchObject([{ outcome: "started", runId }]);
    expect(h.runs().filter((one) => one.events)).toEqual([]);
  });

  it("remembers what was begun for a routine that went off meanwhile, until the app ends it", async () => {
    const h = await ready();
    const made = h.manager.create({ name: "Mail", prompt: "Read it.", botId: "bot-a", starts: [mailStart], enabled: true }, person);
    h.post.duringBegin = () => { h.manager.update(made.id, { enabled: false }, person); };
    h.post.stopTrouble = new Error("offline");
    await h.watcher.tick();
    expect(h.store.watches()).toMatchObject([{ routineId: made.id, bookmark: "0" }]);
    h.post.stopTrouble = null;
    await h.at(start + 5 * MINUTE);
    await h.at(start + 10 * MINUTE);
    expect([h.post.stopped, h.store.watches()]).toEqual([[made.id], []]);
  });

  it("does not turn a routine off when it stops during the first look", async () => {
    const h = await ready();
    h.post.duringBegin = () => { h.watcher.stop(); h.close(); };
    const id = await h.on();
    h.post.duringBegin = undefined;
    h.open();
    expect([h.one(id).enabled, h.refused]).toEqual([true, []]);
    await h.watcher.readOffers();
    h.now = start + 3 * HOUR;
    h.post.items.push(mail("before", start - HOUR), mail("since", start + 2 * HOUR));
    await h.watcher.tick();
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("keeps a routine on that ran before, when what it knew is gone and its app is not reached", async () => {
    const h = await ready();
    const id = await h.on();
    h.now = start + HOUR;
    h.store.end(h.store.watches()[0]!, h.now);
    h.post.trouble = new WatchProblem("signed-out");
    h.watcher.start();
    undo.push(() => h.watcher.stop());
    await h.watcher.tick();
    expect(h.one(id)).toMatchObject({ enabled: true, notWatching: { why: "signed-out", app: "Postbox" } });
    expect([h.told, h.refused]).toEqual([["Postbox: signed-out"], []]);
    h.post.trouble = null;
    h.post.items.push(mail("meanwhile", start + HOUR + MINUTE));
    await h.at(start + 3 * HOUR);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("writes nothing once it stands still, also when an app answers after that", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(mail("next", start + MINUTE));
    h.post.duringLook = () => h.watcher.stop();
    await h.at(start + 5 * MINUTE);
    expect([h.store.list(id, 10), h.runs()]).toEqual([[], []]);

    const other = await ready();
    other.post.duringBegin = () => other.watcher.stop();
    await other.on();
    expect(other.store.watches()).toEqual([]);
  });

  it("does not run what waited too long for its bot, and waits while the event cannot be read", async () => {
    const h = await ready();
    await h.on();
    h.busy = true;
    h.post.items.push(mail("first", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    h.busy = false;
    h.noStore = true;
    await h.manager.tick();
    expect(h.runs()).toMatchObject([{ status: "queued" }]);
    h.noStore = false;
    h.now = start + 72 * HOUR;
    await h.manager.tick();
    expect(h.runs()).toMatchObject([{ status: "missed", error: expect.stringContaining("too old") }]);
    expect(h.prompts).toEqual([]);
  });

  it("counts from now on when the clock was ahead at the start", async () => {
    const h = await ready();
    h.now = start + 24 * HOUR;
    const id = await h.on();
    await h.at(start);
    h.post.items.push(mail("real", start + 10 * MINUTE));
    await h.at(start + 16 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("looks again when an event that arrived could not be kept", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    const failing = vi.spyOn(h.store, "save").mockImplementationOnce(() => { throw new Error("disk full"); });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    const event = { key: "r1", at: start, fields: { title: "Plan", draft: false } };
    h.code.items.push(event);
    h.code.listener!.arrived(h.store.watches()[0]!, [event]);
    await vi.waitFor(() => expect(h.outcomes(id)).toEqual(["started"]));
  });

  it("catches up after sleep, also where events arrive by themselves", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    h.code.items.push({ key: "missed", at: start + HOUR, fields: { title: "x", draft: false } });
    await h.at(start + 2 * HOUR);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("reads and writes nothing while it is halted, and catches up afterwards", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    const [watch] = h.store.watches();
    h.watcher.stop();
    const missed = { key: "missed", at: start + 10_000, fields: { title: "x", draft: false } };
    h.code.items.push(missed);
    h.code.listener!.arrived(watch!, [missed]);
    await h.at(start + 20_000);
    expect(h.outcomes(id)).toEqual([]);
    h.watcher.start();
    undo.push(() => h.watcher.stop());
    await vi.waitFor(() => expect(h.outcomes(id)).toEqual(["started"]));
  });

  it("catches up after a broken line", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    h.code.items.push({ key: "missed", at: start + 10_000, fields: { title: "x", draft: false } });
    await h.at(start + 20_000);
    expect(h.outcomes(id)).toEqual([]);
    h.code.listener!.interrupted();
    await vi.waitFor(() => expect(h.outcomes(id)).toEqual(["started"]));
  });

  it("lists what comes in late from before the routine went on, and not what was there at that time", async () => {
    const h = await ready();
    h.post.items.push(mail("there", start - 2 * HOUR));
    const id = await h.on();
    h.post.items.push(mail("came late", start - HOUR));
    await h.at(start + 5 * MINUTE);
    expect(h.store.list(id, 10)).toMatchObject([{ outcome: "before", at: start - HOUR }]);
    expect(h.runs()).toEqual([]);
  });

  it("lists what is older than twelve hours and does not run it", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(mail("old", start + HOUR), mail("fresh", start + 10 * HOUR));
    await h.at(start + 14 * HOUR);
    expect(h.outcomes(id).sort()).toEqual(["late", "started"]);
    expect(h.runs()).toHaveLength(1);
  });
});

describe("conditions and limits", () => {
  it("start only what they let through, and say which one did not", async () => {
    const h = await ready();
    const id = await h.on({ onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["invoice"] }] });
    h.post.items.push(mail("Invoice 4", start + MINUTE), mail("Lunch", start + 2 * MINUTE), mail("bare", start + 3 * MINUTE, {}));
    await h.at(start + 5 * MINUTE);
    expect(h.store.list(id, 10).map(({ outcome, reason }) => [outcome, reason]).sort()).toEqual([["filtered", "subject"], ["filtered", "subject"], ["started", undefined]]);
  });

  it("keep of what started nothing only what they looked at", async () => {
    const h = await ready();
    const id = await h.on({ onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["invoice"] }] });
    h.post.items.push(mail("Lunch", start + MINUTE), mail("Invoice", start + 2 * MINUTE), { ...mail("mine", start + 3 * MINUTE), own: true });
    await h.at(start + 5 * MINUTE);
    const said = Object.fromEntries(h.store.list(id, 10).map((event) => [event.outcome, h.store.event(event.id)?.fields]));
    expect(said).toEqual({ filtered: { subject: "Lunch" }, started: { subject: "Invoice", from: ["eve@outside.example"] }, own: undefined });
    // A read for its run needs to know what it came from, also when the routine has changed since.
    expect(h.manager.listRuns().find(({ routineId }) => routineId === id)!.start).toEqual(mailStart);
  });

  it("do not take a word for absent that may stand in the part that was cut off", async () => {
    const h = await ready();
    const id = await h.on({ onlyIf: [
      { field: "subject", kind: "text", compare: "does-not-contain", values: ["confidential"] },
      { field: "from", kind: "people", compare: "does-not-include", values: ["eve@outside.example"] },
    ] });
    h.post.items.push(
      mail("long", start + MINUTE, { subject: `${"a ".repeat(20_000)}confidential`, from: ["ada@example.com"] }),
      mail("many", start + 2 * MINUTE, { subject: "x", from: [...Array.from({ length: 200 }, (_, n) => `p${n}@example.com`), "eve@outside.example"] }),
      mail("short", start + 3 * MINUTE, { subject: "x", from: ["ada@example.com"] }),
    );
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id).sort()).toEqual(["filtered", "filtered", "started"]);
    expect(h.runs()).toHaveLength(1);
  });

  it("hold back what is above the number for an hour, and run it later", async () => {
    const h = await ready();
    const id = await h.on({ perHour: 2 });
    h.post.items.push(...[1, 2, 3].map((n) => mail(`m${n}`, start + n)));
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id).sort()).toEqual(["started", "started", "waiting"]);
    await h.at(start + 5 * MINUTE + HOUR);
    expect(h.outcomes(id)).toEqual(["started", "started", "started"]);
  });

  it("are ten an hour when nothing is said", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(...Array.from({ length: 12 }, (_, n) => mail(`m${n}`, start + n)));
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id).filter((outcome) => outcome === "started")).toHaveLength(10);
  });
});

describe("something ahead", () => {
  const meeting = (key: string, at: number, title = "Review"): FoundEvent => ({ key: `${key}@${at}`, at, dueAt: at - 15 * MINUTE, fields: { subject: title } });

  it("starts at its time, also when it was there before the routine went on", async () => {
    const h = await ready();
    h.post.items = [meeting("tomorrow", start + 5 * HOUR)];
    const id = await h.on();
    expect(h.outcomes(id)).toEqual(["waiting"]);
    await h.at(start + 4 * HOUR);
    expect(h.runs()).toEqual([]);
    await h.at(start + 4 * HOUR + 45 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("starts nothing when it was moved or called off, and starts at the new time", async () => {
    const h = await ready();
    h.post.items = [meeting("moved", start + 2 * HOUR), meeting("off", start + 2 * HOUR)];
    const id = await h.on();
    h.post.items = [meeting("moved", start + 3 * HOUR)];
    await h.at(start + 2 * HOUR - 14 * MINUTE);
    expect(h.runs()).toEqual([]);
    expect(h.outcomes(id).sort()).toEqual(["gone", "gone", "waiting"]);
    await h.at(start + 3 * HOUR - 14 * MINUTE);
    expect(h.runs()).toHaveLength(1);
  });

  it("goes by what it says just before", async () => {
    const h = await ready();
    h.post.items = [meeting("m", start + 2 * HOUR, "Lunch")];
    const id = await h.on({ onlyIf: [{ field: "subject", kind: "text", compare: "is", values: ["Customer"] }] });
    h.post.items = [meeting("m", start + 2 * HOUR, "Customer")];
    await h.at(start + 2 * HOUR - 14 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    await vi.waitFor(() => expect(h.prompts[0]).toContain("Customer"));
  });

  it("is asked for once more when what was saved of it cannot be read, and starts with that", async () => {
    const h = await ready();
    h.post.items = [meeting("m", start + 2 * HOUR, "Customer")];
    const id = await h.on();
    h.db.exec("UPDATE routine_events SET fields = '{\"subject'");
    await h.at(start + 2 * HOUR - 14 * MINUTE);
    expect([h.outcomes(id), h.lost]).toEqual([["started"], []]);
    await vi.waitFor(() => expect(h.prompts[0]).toContain("Customer"));
  });

  it("waits again after the routine was off, and is only listed once it has begun", async () => {
    const h = await ready();
    h.post.items = [meeting("m", start + 2 * HOUR)];
    const id = await h.on();
    h.manager.update(id, { enabled: false }, person);
    await h.at(start + MINUTE);
    expect(h.outcomes(id)).toEqual(["stopped"]);
    h.manager.update(id, { enabled: true }, person);
    await h.at(start + 2 * MINUTE);
    expect(h.outcomes(id)).toEqual(["waiting"]);
    await h.at(start + 2 * HOUR + MINUTE);
    expect(h.outcomes(id)).toEqual(["late"]);
    expect(h.runs()).toEqual([]);
  });
});

describe("turning off", () => {
  it("ends the watch, and what happens meanwhile never starts anything", async () => {
    const h = await ready();
    const id = await h.on();
    h.manager.update(id, { enabled: false }, person);
    await h.at(start + MINUTE);
    expect(h.post.stopped).toEqual([id]);
    expect(h.store.watches()).toEqual([]);
    h.post.items.push(mail("meanwhile", start + 2 * MINUTE));
    await h.at(start + 6 * MINUTE);
    h.manager.update(id, { enabled: true }, person);
    await h.at(start + 7 * MINUTE);
    await h.at(start + 12 * MINUTE);
    expect(h.runs()).toEqual([]);
  });

  it("of one start does not hold up the other, also while its app does not confirm", async () => {
    const h = await ready();
    const id = await h.on({ starts: [mailStart, requestStart], perHour: 1 });
    h.post.items.push(mail("runs", start + MINUTE), mail("waits", start + 2 * MINUTE));
    await h.at(start + 5 * MINUTE);
    h.post.stopTrouble = new Error("offline");
    h.manager.update(id, { starts: [requestStart], perHour: 5 }, person);
    h.code.items.push({ key: "r1", at: start + 6 * MINUTE, fields: { title: "Plan", draft: false } });
    h.code.listener!.interrupted();
    await h.at(start + 7 * MINUTE);
    expect(h.outcomes(id).sort()).toEqual(["started", "started", "stopped"]);
  });

  it("asks the app to stop as often after failed looks as without them", async () => {
    const h = await ready();
    const id = await h.on();
    const [watch] = h.store.watches();
    for (let n = 0; n < 25; n++) h.store.failed(watch!, "unreachable", start, start);
    h.post.stopTrouble = new Error("offline");
    h.manager.update(id, { enabled: false }, person);
    await h.at(start + MINUTE);
    expect(h.store.watches()).toMatchObject([{ state: "ending", failures: 1 }]);
  });

  it("begins anew when it went off and on between two rounds", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(mail("meanwhile", start + 1));
    h.now = start + MINUTE;
    h.manager.update(id, { enabled: false }, person);
    h.manager.update(id, { enabled: true }, person);
    await h.at(start + 2 * MINUTE);
    await h.at(start + 7 * MINUTE);
    expect(h.runs()).toEqual([]);
    h.post.items.push(mail("after", start + 8 * MINUTE));
    await h.at(start + 13 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("keeps asking until the app confirms the end", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.stopTrouble = new Error("no answer");
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.manager.update(id, { enabled: false }, person);
    await h.at(start + MINUTE);
    expect(h.store.watches()).toHaveLength(1);
    h.post.stopTrouble = null;
    await h.at(start + 3 * MINUTE);
    expect(h.store.watches()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("goes on with the same list when only its name or text changes", async () => {
    const h = await ready();
    const id = await h.on();
    h.manager.update(id, { prompt: "Read it well." }, person);
    h.post.items.push(mail("next", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    expect(h.post.begun).toEqual([id]);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("keeps nothing of a look that was still under way", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(mail("next", start + MINUTE));
    h.post.duringLook = () => { h.manager.remove(id); };
    await h.at(start + 5 * MINUTE);
    expect(h.store.list(id, 10)).toEqual([]);
    expect(h.runs()).toEqual([]);
  });

  it("forgets the events with the routine", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push(mail("next", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    h.manager.remove(id);
    await h.at(start + 6 * MINUTE);
    expect(h.store.list(id, 10)).toEqual([]);
    expect(h.store.watches()).toEqual([]);
  });
});

describe("an app that cannot be watched", () => {
  it("is said at once when it will not pass by itself, and only once", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.trouble = new WatchProblem("signed-out");
    await h.at(start + 5 * MINUTE);
    expect(h.one(id).notWatching).toEqual({ since: start + 5 * MINUTE, why: "signed-out", app: "Postbox" });
    await h.at(start + 11 * MINUTE);
    await h.at(start + 40 * MINUTE);
    expect(h.told).toEqual(["Postbox: signed-out"]);
    // It is back: nothing that happened is lost, and a new trouble is news.
    h.post.trouble = null;
    h.post.items.push(mail("meanwhile", start + 20 * MINUTE));
    await h.at(start + 2 * HOUR);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
    h.post.trouble = new WatchProblem("signed-out");
    await h.at(start + 4 * HOUR);
    expect(h.told).toHaveLength(2);
  });

  it("gets a little time when it may pass", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.trouble = new WatchProblem("busy");
    await h.at(start + 5 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
    for (let minute = 6; minute <= 60; minute++) await h.at(start + minute * MINUTE);
    expect(h.told).toEqual(["Postbox: busy"]);
    // Less often after each failure.
    expect(h.post.looks).toBeLessThan(6);
  });

  it("counts as not reached when it fails in a way nobody foresaw", async () => {
    const h = await ready();
    const id = await h.on();
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.post.trouble = new Error("socket closed");
    for (let minute = 5; minute <= 40; minute++) await h.at(start + minute * MINUTE);
    vi.restoreAllMocks();
    expect(h.one(id).notWatching).toEqual({ since: start + 5 * MINUTE, why: "unreachable", app: "Postbox" });
    expect(h.told).toEqual(["Postbox: unreachable"]);
  });

  it("waits as long as the app asks for", async () => {
    const h = await ready();
    await h.on();
    h.post.trouble = new WatchProblem("busy", 30 * MINUTE);
    await h.at(start + 5 * MINUTE);
    for (let minute = 6; minute <= 34; minute++) await h.at(start + minute * MINUTE);
    expect(h.post.looks).toBe(1);
    await h.at(start + 36 * MINUTE);
    expect(h.post.looks).toBe(2);
  });

  it("turns the routine off again when the first look already fails", async () => {
    const h = await ready();
    h.post.trouble = new WatchProblem("refused");
    const id = await h.on();
    expect(h.one(id)).toMatchObject({ enabled: false, wentOff: { why: "refused", app: "Postbox" } });
    expect(h.refused).toEqual(["Postbox: refused"]);
    h.post.trouble = null;
    expect(h.manager.update(id, { enabled: true }, person)).toMatchObject({ enabled: true });
    expect(h.one(id).wentOff).toBeUndefined();
  });

  it("does not take an answer it cannot use for an empty one", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.items.push({ key: "", at: Number.NaN, fields: {} });
    await h.at(start + 5 * MINUTE);
    expect(h.one(id).notWatching).toMatchObject({ why: "changed" });
  });

  it("is noticed where events arrive by themselves", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    h.code.wrong = "signed-out";
    await h.at(start + 10_000);
    expect(h.one(id).notWatching).toMatchObject({ why: "signed-out", app: "Code Host" });
    h.code.wrong = null;
    await h.at(start + 2 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it("is told once for a connection, with every routine that starts from it", async () => {
    const h = await ready();
    const first = await h.on(), second = await h.on({ name: "Other" });
    h.post.trouble = new WatchProblem("signed-out");
    await h.at(start + 15 * MINUTE);
    expect(h.toldOf.map((ids) => [...ids].sort())).toEqual([[first, second].sort()]);
    expect([h.one(first).notWatching?.why, h.one(second).notWatching?.why]).toEqual(["signed-out", "signed-out"]);
  });

  it("leaves a routine on that something else starts too", async () => {
    const h = await ready();
    h.post.trouble = new WatchProblem("signed-out");
    const id = await h.on({ schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    expect(h.one(id)).toMatchObject({ enabled: true, notWatching: { why: "signed-out" } });
    expect(h.refused).toEqual([]);
    h.post.trouble = null;
    await h.at(start + HOUR);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it("does not cost another app its waiting times when it is slow", async () => {
    const h = await ready();
    await h.on();
    let answer!: () => void;
    const slow = vi.spyOn(h.code, "catchUp").mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ events: [] }); }));
    await h.on({ starts: [requestStart] });
    const looks = h.post.looks;
    h.code.listener!.interrupted();
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    // The clock goes on every ten seconds while one round is still under way.
    let last!: Promise<void>;
    for (let n = 1; n <= 9; n++) { h.now = start + n * 10_000; last = h.watcher.tick(); }
    answer();
    await last;
    expect(h.post.looks).toBe(looks);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("is looked at by the new time as soon as that is shorter", async () => {
    const h = await ready();
    const id = await h.on({ starts: [{ ...mailStart, everyMinutes: 1440 }] });
    h.manager.update(id, { starts: [{ ...mailStart, everyMinutes: 5 }] }, person);
    h.post.items.push(mail("next", start + MINUTE));
    // In small steps, since a jump of the clock looks at everything.
    for (let step = 1; step <= 10; step++) await h.at(start + step * 30_000);
    expect(h.post.looks).toBe(1);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("says when there was more than it could read", async () => {
    const h = await ready();
    const id = await h.on();
    expect(h.store.missedAt(id)).toBeUndefined();
    h.post.items.push(...Array.from({ length: 501 }, (_, n) => mail(`m${n}`, start + n)));
    await h.at(start + 5 * MINUTE);
    expect(h.store.missedAt(id)).toBe(start + 5 * MINUTE);
  });

  it("says so too when that was at the first look", async () => {
    const h = await ready();
    h.post.moreAtFirst = true;
    expect(h.store.missedAt(await h.on())).toBe(start);
  });

  it("gets a little time after an answer that says it failed, and is told in words of its own", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.trouble = new WatchProblem("error");
    await h.at(start + 5 * MINUTE);
    await h.at(start + 10 * MINUTE);
    expect(h.told).toEqual([]);
    for (let minute = 11; minute <= 40; minute++) await h.at(start + minute * MINUTE);
    expect(h.told).toEqual(["Postbox: error"]);
    expect(watchTroubleWords(h.one(id).notWatching!)).toBe("Postbox answered with an error. Hattera tries again.");
  });

  it("keeps what a look read before something went wrong in it, and goes on from there", async () => {
    const h = await ready();
    const id = await h.on();
    h.post.partly = new WatchProblem("busy", 30 * MINUTE);
    h.post.items.push(mail("first", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.store.watches()[0]).toMatchObject({ bookmark: "1", failures: 1, failure: "busy" });
    expect(h.told).toEqual([]);
    for (let minute = 6; minute <= 34; minute++) await h.at(start + minute * MINUTE);
    expect(h.post.looks).toBe(1);
    for (let minute = 35; minute <= 100; minute++) await h.at(start + minute * MINUTE);
    expect(h.told).toEqual(["Postbox: busy"]);
    h.post.partly = null;
    for (let minute = 101; minute <= 170; minute++) await h.at(start + minute * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.store.watches()[0]!.failures).toBe(0);
  });

  it("is looked at together for every routine that starts from it, whenever each was turned on", async () => {
    const h = await ready();
    await h.on();
    // In small steps, since a jump of the clock looks at everything.
    for (let step = 1; step <= 13; step++) await h.at(start + step * 10_000);
    await h.on({ name: "Second" });
    for (let step = 14; step <= 200; step++) await h.at(start + step * 10_000);
    const late = h.post.times.filter((time) => time > start + 6 * MINUTE);
    const each = [...new Set(late)];
    expect(late).toHaveLength(2 * each.length);
    expect(each.length).toBeGreaterThan(3);
    expect(each.slice(1).every((time, at) => time - each[at]! === 5 * MINUTE)).toBe(true);
  });

  it("does not hold up another app", async () => {
    const h = await ready();
    const id = await h.on({ starts: [mailStart, requestStart] });
    h.post.trouble = new WatchProblem("signed-out");
    h.code.items.push({ key: "r", at: start + 2 * HOUR, fields: { title: "x", draft: false } });
    await h.at(start + 3 * HOUR);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.one(id).notWatching).toMatchObject({ app: "Postbox" });
  });
});

describe("what an app lists again and again", () => {
  it("is noted as seen once a day, and kept as long as it is listed", async () => {
    const h = await ready();
    h.post.items.push(mail("old", start - HOUR));
    const id = await h.on();
    const seen = () => h.db.prepare("SELECT seen_at FROM routine_events WHERE routine_id = ?").get(id)!.seen_at;
    await h.at(start + 5 * HOUR);
    expect(seen()).toBe(start);
    await h.at(start + 25 * HOUR);
    expect(seen()).toBe(start + 25 * HOUR);
    for (let day = 2; day <= 120; day += 1) await h.at(start + day * 24 * HOUR);
    h.store.clean(h.now);
    await h.at(h.now + HOUR);
    expect(h.runs()).toEqual([]);
  });
});

describe("the name of an event", () => {
  const called = (one: FoundEvent): FoundEvent => ({ ...one, name: `The ${one.key}` });
  const names = (h: Awaited<ReturnType<typeof ready>>, id: string) => Object.fromEntries(h.store.list(id, 20).map(({ outcome, name }) => [outcome, name]));

  it("is listed whatever became of it, and goes with its fields after 30 days", async () => {
    const h = await ready();
    h.post.items.push(called(mail("old", start - HOUR)));
    const id = await h.on({ onlyIf: [{ field: "subject", kind: "text", compare: "contains", values: ["Invoice"] }] });
    h.post.items.push(called(mail("before", start - 2 * HOUR)), called(mail("Invoice", start + MINUTE)), called(mail("Lunch", start + 2 * MINUTE)), { ...called(mail("mine", start + 3 * MINUTE)), own: true });
    await h.at(start + 5 * MINUTE);
    expect(names(h, id)).toEqual({ before: "The before", started: "The Invoice", filtered: "The Lunch", own: "The mine" });
    // It is for the person's list, not for the bot or a condition.
    expect(h.prompts.join()).not.toContain("The Invoice");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM routine_events WHERE fields LIKE '%The old%'").get()).toEqual({ n: 0 });
    h.store.clean(h.now + 29 * 24 * HOUR);
    expect(names(h, id)).toMatchObject({ started: "The Invoice" });
    h.store.clean(h.now + 31 * 24 * HOUR);
    expect(names(h, id)).toEqual({ before: undefined, started: undefined, filtered: undefined, own: undefined });
  });

  it("stays when the routine is turned off while the event waits", async () => {
    const h = await ready();
    const id = await h.on(), [watch] = h.manager.wantedWatches()!;
    expect(h.store.save(watch!, h.store.watch(watch!)!.since, { events: [called(mail("late one", start + MINUTE)), mail("without", start + 2 * MINUTE)] }, start + 2 * MINUTE)).toBe(true);
    h.store.end(watch!, start + 3 * MINUTE);
    expect(h.store.list(id, 5).map(({ outcome, name }) => [outcome, name])).toEqual([["stopped", undefined], ["stopped", "The late one"]]);
  });

  it("holds up nothing when what is kept cannot be read any more", async () => {
    const h = await ready();
    const id = await h.on(), [watch] = h.manager.wantedWatches()!;
    expect(h.store.save(watch!, h.store.watch(watch!)!.since, { events: [called(mail("torn", start + MINUTE))] }, start + MINUTE)).toBe(true);
    h.db.exec("UPDATE routine_events SET fields = '{\"@name'");
    expect(h.store.list(id, 5).map(({ name }) => name)).toEqual([undefined]);
    h.store.end(watch!, start + 3 * MINUTE);
    expect(h.store.list(id, 5).map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });
});

describe("without anything that can be watched", () => {
  it("starts no timer, asks nothing and writes no row, also after a restart and beside a routine that runs by time", async () => {
    const h = harness(), id = "by-time", timers = vi.spyOn(globalThis, "setInterval"), asked = vi.spyOn(globalThis, "fetch");
    undo.push(() => { timers.mockRestore(); asked.mockRestore(); });
    const rows = () => (h.db.prepare("SELECT (SELECT COUNT(*) FROM routine_watches) + (SELECT COUNT(*) FROM routine_events) AS n").get() as { n: number }).n;
    const changes = () => (h.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    for (let boot = 0; boot < 2; boot++) {
      if (boot) { h.close(); undo.push(h.open()); }
      const watcher = new RoutineWatcher({ store: () => h.store, sources: [], manager: () => h.manager, now: () => h.now, onTrouble: () => { throw new Error("nothing to tell"); } });
      const before = changes(), set = timers.mock.calls.length;
      if (!boot) h.manager.create({ name: id, prompt: "Say hello.", botId: "bot-a", enabled: true, trigger: "schedule", schedule: { type: "interval", everyMinutes: 5, anchorAt: h.now } } as unknown as RoutineInput, person);
      watcher.start();
      expect(await watcher.readOffers()).toEqual([]);
      h.now += 5 * MINUTE + 1;
      await h.manager.tick();
      await vi.waitFor(() => expect(h.prompts).toHaveLength(boot + 1));
      watcher.stop();
      expect([timers.mock.calls.length - set, asked.mock.calls.length, rows(), changes() - before]).toEqual([0, 0, 0, 0]);
    }
  });

  it("deletes a routine's events later when the file could not be written, also after a pause, and rests again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    undo.push(() => vi.useRealTimers());
    const h = await ready(), used: unknown[] = [];
    await h.on();
    const [row] = h.store.watches(), { routineId } = row!;
    h.store.save(row!, row!.since, { events: [{ key: "m9", at: h.now, fields: { subject: "Invoice" } }] }, h.now);
    const events = () => (h.db.prepare("SELECT COUNT(*) AS n FROM routine_events WHERE routine_id = ?").get(routineId) as { n: number }).n;
    const watcher = new RoutineWatcher({ store: () => h.store, sources: [], manager: () => h.manager, now: () => h.now, onTrouble: () => {}, onStoreUse: (error) => used.push(error) });
    watcher.start();
    watcher.stop();
    watcher.start();
    expect(vi.getTimerCount()).toBe(0);
    const full = Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    const locked = [vi.spyOn(h.store, "forget"), vi.spyOn(h.store, "tryWriting")].map((one) => one.mockImplementation(() => { throw full; }));
    h.manager.remove(routineId);
    watcher.removed(routineId);
    expect([used, vi.getTimerCount()]).toEqual([[full], 1]);
    watcher.stop();
    expect(vi.getTimerCount()).toBe(0);
    watcher.start();
    vi.advanceTimersByTime(5 * MINUTE);
    expect([used, events() > 0]).toEqual([[full, full], true]);
    for (const one of locked) one.mockRestore();
    vi.advanceTimersByTime(5 * MINUTE);
    expect([used.at(-1), events(), vi.getTimerCount()]).toEqual([null, 0, 0]);
  });

  it("does not let a routine that waits for an app look as if it were watched", async () => {
    const h = await ready(), id = await h.on();
    const without = new RoutineWatcher({ store: () => h.store, sources: [], manager: () => h.manager, now: () => h.now, onTrouble: () => {} });
    without.start();
    expect(without.notWatching(id)).toMatchObject({ why: "unavailable", app: "postbox" });
    expect(() => new RoutineManager({ file: h.file, now: () => h.now, emit: () => {}, botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {}, appProblem: (version) => without.problem(version) })
      .update(id, { enabled: true, starts: [{ ...mailStart, connection: "post:other" }] }, person)).toThrow(/Nothing here can watch postbox/);
  });
});

describe("without the file events are kept in", () => {
  it("says so on the routine and once to the person, starts nothing, and goes on when it is there again", async () => {
    const h = await ready();
    const id = await h.on(), clock = await h.on({ name: "Daily", starts: undefined, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    h.noStore = true;
    h.post.items.push(mail("meanwhile", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await h.at(start + 10 * MINUTE);
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store", app: "Postbox" });
    expect(h.told).toEqual(["Postbox: no-store"]);
    expect(h.one(clock).notWatching).toBeUndefined();
    expect(() => h.manager.create({ name: "New", prompt: "x", botId: "bot-a", starts: [mailStart], enabled: true }, person)).toThrow(/cannot keep what it sees/);
    // With the reason, and never in the words of the error: they can name a folder.
    const why = (error: unknown) => { h.whyNoStore = error; return h.one(id).notWatching?.file; };
    expect(why(new HdbOpenError("schema_too_new", "/home/ada/data is newer"))).toBe("newer");
    expect(why(new Error("damaged", { cause: Object.assign(new Error("malformed"), { errcode: 11 }) }))).toBe("damaged");
    expect(why(Object.assign(new Error("3 MB are free"), { code: "ENOSPC" }))).toBe("full");
    expect(() => h.manager.create({ name: "New", prompt: "x", botId: "bot-a", starts: [mailStart], enabled: true }, person)).toThrow(/turned on now.*the disk is full/);
    expect(why(new Error("/home/ada/data cannot be read"))).toBeUndefined();
    expect(JSON.stringify(h.one(id).notWatching)).not.toContain("ada");
    h.noStore = false;
    await h.at(start + 15 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
  });
});

describe("on a full disk", () => {
  const full = () => Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });

  it("looks again every five minutes, says it once, and starts nothing that it could not save", async () => {
    const h = await ready();
    const id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "save").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    h.post.items.push(mail("bill", start + MINUTE));
    const { looks } = h.post;
    for (let at = 5 * MINUTE; at < 15 * MINUTE; at += MINUTE / 6) await h.at(start + at);
    expect(h.post.looks - looks).toBe(2);
    expect(said).toHaveBeenCalledTimes(1);
    expect(h.told).toEqual(["Postbox: no-store"]);
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store", since: start + 5 * MINUTE, file: "full" });
    expect(h.used).toEqual(["fails", "fails"]);
    expect(h.runs()).toEqual([]);
    expect(() => h.manager.create({ name: "New", prompt: "x", botId: "bot-a", starts: [mailStart], enabled: true }, person)).toThrow(/cannot keep what it sees/);

    failing.mockRestore();
    await h.at(start + 15 * MINUTE);
    expect(h.used).toEqual(["fails", "fails", "works"]);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
    // The next time it is news again.
    vi.spyOn(h.store, "save").mockImplementation(() => { throw full(); });
    await h.at(start + 20 * MINUTE);
    expect(h.told).toHaveLength(2);
  });

  it("says so too when it cannot even read, and the routines can still be listed", async () => {
    const h = await ready();
    const id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "watches").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    await h.at(start + 5 * MINUTE);
    expect(h.told).toEqual(["Postbox: no-store"]);
    failing.mockRestore();
    await h.at(start + 10 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it("catches up afterwards on what arrived by itself meanwhile", async () => {
    const h = await ready();
    const id = await h.on({ starts: [requestStart] });
    const [watch] = h.store.watches();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = [vi.spyOn(h.store, "save"), vi.spyOn(h.store, "lookSoon")];
    for (const one of failing) one.mockImplementation(() => { throw full(); });
    undo.push(() => { for (const one of [...failing, said]) one.mockRestore(); });
    for (const key of ["r1", "r2"]) {
      const event = { key, at: start, fields: { title: key, draft: false } };
      h.code.items.push(event);
      h.code.listener!.arrived(watch!, [event]);
      await h.at(start + MINUTE);
    }
    expect(h.told).toEqual(["Code Host: no-store"]);
    for (const one of failing) one.mockRestore();
    // The time is no sleep: only that it can be tried again.
    for (let at = MINUTE; at <= 7 * MINUTE; at += MINUTE / 2) await h.at(start + at);
    expect(h.runs()).not.toEqual([]);
    expect(h.outcomes(id)).toHaveLength(2);
    expect(h.one(id).notWatching).toBeUndefined();
  });

  it.each([["post", mailStart], ["code", requestStart]] as const)("does not go on before it can write again, and then misses nothing: %s", async (app, watched) => {
    const h = await ready();
    const id = await h.on({ starts: [watched] });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    h.db.exec("PRAGMA query_only = ON");
    const event = { key: "r1", at: start, fields: { title: "Plan", draft: false } };
    h[app].items.push(event);
    if (app === "code") h.code.listener!.arrived(h.store.watches()[0]!, [event]);
    for (let at = 5 * MINUTE; at < 40 * MINUTE; at += MINUTE) {
      await h.at(start + at);
      expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    }
    expect([h.told.length, said.mock.calls.length]).toEqual([1, app === "code" ? 2 : 1]);
    h.db.exec("PRAGMA query_only = OFF");
    for (let at = 40 * MINUTE; at < 46 * MINUTE; at += MINUTE) await h.at(start + at);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.store.watches()).toHaveLength(1);
  });

  it("does not go on while nothing can be written, also when the only app asks for a pause", async () => {
    const h = await ready(), id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    h.post.trouble = new WatchProblem("busy", 3 * HOUR);
    await h.at(start + 5 * MINUTE);
    h.db.exec("PRAGMA query_only = ON");
    h.post.listener!.arrived(h.store.watches()[0]!, [mail("m1", h.now)]);
    for (let at = 6 * MINUTE; at < 30 * MINUTE; at += MINUTE) {
      await h.at(start + at);
      expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    }
  });

  it("looks everywhere again when it could not keep what it found after a sleep", async () => {
    const h = await ready(), id = await h.on({ starts: [requestStart] });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    // It happened while the computer slept, so nothing arrived.
    h.code.items.push({ key: "r1", at: start + MINUTE, fields: { title: "Plan", draft: false } });
    h.db.exec("PRAGMA query_only = ON");
    await h.at(start + 2 * HOUR);
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    h.db.exec("PRAGMA query_only = OFF");
    for (let at = MINUTE; at < 7 * MINUTE; at += MINUTE) await h.at(start + 2 * HOUR + at);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("knows a disk that is really full, whatever SQLite has undone by itself", async () => {
    const h = await ready(), id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    h.db.exec("CREATE TABLE filler (x BLOB)");
    h.db.exec(`PRAGMA max_page_count = ${(h.db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count}`);
    for (const size of [4_000, 100, 1]) {
      try { for (;;) h.db.prepare("INSERT INTO filler VALUES (zeroblob(?))").run(size); } catch { /* full */ }
    }
    for (let at = 0; at < 50; at++) h.post.items.push(mail(`m${at} ${"long ".repeat(60)}`, start + MINUTE));
    const { looks } = h.post;
    for (let at = 5 * MINUTE; at < 15 * MINUTE; at += MINUTE / 6) await h.at(start + at);
    expect(h.post.looks - looks).toBe(2);
    expect(said).toHaveBeenCalledTimes(1);
    expect(h.told).toEqual(["Postbox: no-store"]);
    expect(h.one(id).notWatching).toMatchObject({ file: "full" });
    expect(h.runs()).toEqual([]);
    h.db.exec("PRAGMA max_page_count = 1000000");
    await h.at(start + 15 * MINUTE);
    expect(h.one(id).notWatching).toBeUndefined();
    expect(h.outcomes(id).length).toBeGreaterThan(1);
  });

  it("keeps the events of a routine that this version cannot read", async () => {
    const h = await ready(), id = await h.on(), gone = await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    const [watch] = h.store.watches().filter(({ routineId }) => routineId === id);
    h.store.save(watch!, watch!.since, { events: [mail("waits", start + 5 * MINUTE)] }, h.now);
    h.close();
    const before = readFileSync(h.file, "utf8");
    const saved = JSON.parse(before);
    saved.routines = saved.routines.filter((row: { id: string }) => row.id !== gone).map((row: { id: string }) => ({ id: row.id, from: "a later version" }));
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    const again = async (routines: unknown[]) => {
      writeFileSync(h.file, JSON.stringify({ ...saved, routines }));
      h.close = h.open();
      h.watcher.start();
      await h.watcher.tick();
      h.watcher.stop();
    };
    // One that does not even say which it is may be any of them.
    await again([...saved.routines, { from: "a later version" }]);
    expect([h.outcomes(id).sort(), h.outcomes(gone)]).toEqual([["started", "waiting"], ["started"]]);
    h.close();
    await again(saved.routines);
    expect(h.manager.listRoutines()).toEqual([]);
    expect([h.outcomes(id).sort(), h.outcomes(gone)]).toEqual([["started", "waiting"], []]);
    expect(h.post.stopped).toEqual([gone]);
    // Updated again, it goes on where it was.
    h.close();
    writeFileSync(h.file, before);
    h.close = h.open();
    await h.watcher.readOffers();
    await h.at(start + 10 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started", "started"]);
  });

  it("is never felt by an app that tells something at that moment", async () => {
    const h = await ready();
    await h.on({ starts: [requestStart] });
    const [watch] = h.store.watches();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = [vi.spyOn(h.store, "watch"), vi.spyOn(h.store, "watches")];
    for (const one of failing) one.mockImplementation(() => { throw full(); });
    undo.push(() => { for (const one of [...failing, said]) one.mockRestore(); });
    const event = { key: "r1", at: start, fields: { title: "r1", draft: false } };
    h.code.items.push(event);
    expect(() => h.code.listener!.arrived(watch!, [event])).not.toThrow();
    expect(() => h.code.listener!.interrupted()).not.toThrow();
    expect(h.told).toEqual(["Code Host: no-store"]);
    for (const one of failing) one.mockRestore();
    await h.at(start + 6 * MINUTE);
    expect(h.runs()).toHaveLength(1);
  });

  const timeAfter = (ms: number) => { const at = new Date(start + ms); return `${String(at.getHours()).padStart(2, "0")}:00`; };

  it("neither rests longer nor stops the routine's own times for a run whose event cannot be read", async () => {
    const h = await ready();
    h.busy = true;
    const id = await h.on({ schedule: { type: "daily", time: timeAfter(6 * HOUR), weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "tooLate").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    const { looks } = h.post;
    expect(h.manager.wakeHold(0)).toEqual({ hold: false });
    for (let at = 5 * MINUTE; at <= 16 * MINUTE; at += MINUTE / 2) { h.now = start + at; await h.manager.tick(); await h.watcher.tick(); }
    expect(h.post.looks).toBeGreaterThan(looks);
    // It is about that run alone, so no app is said to be watched no more.
    expect([h.told, h.used, said.mock.calls.length]).toEqual([[], [], 1]);
    failing.mockRestore();
    h.noStore = true;
    for (let at = 1; at <= 26; at++) { h.now = start + at * HOUR; await h.manager.tick(); }
    const runs = h.runs().filter((run) => run.routineId === id);
    expect(runs.filter(({ triggerSource }) => triggerSource === "app")).toMatchObject([{ status: "missed", error: expect.stringContaining("too old") }]);
    expect(runs.some(({ triggerSource }) => triggerSource === "schedule")).toBe(true);
    expect(h.one(id).skippedRuns ?? 0).toBe(0);
  });

  it("starts Hattera all the same, and does afterwards what a start puts in order", async () => {
    const h = await ready(), id = await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    const settle = vi.spyOn(h.store, "settle").mockImplementation(() => { throw full(); });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => { settle.mockRestore(); said.mockRestore(); });
    await h.at(start + 5 * MINUTE);
    expect(h.outcomes(id)).toEqual(["waiting"]);
    settle.mockRestore();
    // Another start, with the run saved and not yet noted, and nothing can be written.
    h.close();
    undo.push(h.open());
    h.db.exec("PRAGMA query_only = ON");
    expect(() => h.watcher.start()).not.toThrow();
    h.watcher.stop();
    h.watcher.start();
    undo.push(() => h.watcher.stop());
    await h.at(start + 6 * MINUTE);
    expect(h.one(id).notWatching).toMatchObject({ why: "no-store" });
    h.db.exec("PRAGMA query_only = OFF");
    await h.at(start + 20 * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(h.runs()).toHaveLength(1);
  });

  it("starts Hattera also when what is wrong is not the file", async () => {
    const h = await ready();
    await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "unsettled").mockImplementation(() => { throw new TypeError("a mistake"); });
    undo.push(() => { h.watcher.stop(); failing.mockRestore(); said.mockRestore(); });
    expect(() => h.watcher.start()).not.toThrow();
    expect(said).toHaveBeenCalled();
    expect(h.told).toEqual([]);
  });

  it("looks at the apps also when the last stop cannot be put in order for another reason", async () => {
    const h = await ready(), id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "unsettled").mockImplementation(() => { throw new TypeError("a mistake"); });
    undo.push(() => { h.watcher.stop(); failing.mockRestore(); said.mockRestore(); });
    h.watcher.start();
    await h.watcher.tick();
    h.post.items.push(mail("m1", start + MINUTE));
    for (let at = 5; at < 20; at++) await h.at(start + at * MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    expect(said).toHaveBeenCalledTimes(1);
  });

  it.each([["still wanted", false], ["wanted no more", true]] as const)("puts right one row of what is watched that cannot be read, and holds up nothing: %s", async (_what, off) => {
    const h = await ready(), id = await h.on(), other = await h.on({ starts: [requestStart] });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    h.db.prepare("UPDATE routine_watches SET start = '{\"kind' WHERE routine_id = ?").run(id);
    if (off) h.manager.update(id, { enabled: false }, person);
    h.post.items.push(mail("m1", start + MINUTE));
    h.code.listener!.arrived(h.store.watches().find(({ routineId }) => routineId === other)!, [{ key: "r1", at: start, fields: { title: "Plan", draft: false } }]);
    await h.at(start + 5 * MINUTE);
    expect([h.outcomes(id), h.outcomes(other)]).toEqual([off ? [] : ["started"], ["started"]]);
    expect(h.store.watches().filter(({ routineId }) => routineId === id)).toMatchObject(off ? [] : [{ start: mailStart }]);
    expect(h.store.watches().some(({ broken }) => broken)).toBe(false);
    expect([h.told, h.used]).toEqual([[], []]);
  });

  it("loses nothing that an app tells by itself while its row cannot be read", async () => {
    const h = await ready(), id = await h.on({ starts: [requestStart] });
    const [watch] = h.store.watches();
    h.db.exec("UPDATE routine_watches SET start = '{\"kind'");
    const event = { key: "r1", at: start, fields: { title: "Plan", draft: false } };
    h.code.items.push(event);
    h.code.listener!.arrived(watch!, [event]);
    await h.at(start + MINUTE);
    expect(h.outcomes(id)).toEqual(["started"]);
    // It is kept with the name of its app, which the row did not have.
    expect(h.store.event(h.runs()[0]!.events![0]!)!.what).toBe("codehost: request-opened");
  });

  it("looks again after a broken line also where the row of what is watched cannot be read", async () => {
    const h = await ready(), id = await h.on({ starts: [requestStart] });
    h.db.exec("UPDATE routine_watches SET start = '{\"kind'");
    h.code.items.push({ key: "r1", at: start, fields: { title: "Plan", draft: false } });
    h.code.listener!.interrupted();
    await vi.waitFor(() => expect(h.outcomes(id)).toEqual(["started"]));
  });

  it("lets a run wait whose event cannot be read just now, and starts it afterwards", async () => {
    const h = await ready();
    h.busy = true;
    const id = await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "event").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    h.busy = false;
    await h.manager.tick();
    expect([h.runs()[0]!.status, h.failed]).toEqual(["queued", []]);
    failing.mockRestore();
    await h.manager.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("tells the app of a routine that was deleted, also while another cannot be read", async () => {
    const h = await ready(), id = await h.on(), stays = await h.on();
    const saved = vi.spyOn(h.manager, "savedRoutineIds").mockReturnValue(null);
    undo.push(() => saved.mockRestore());
    h.manager.remove(id);
    await h.at(start + MINUTE);
    expect(h.post.stopped).toEqual([id]);
    expect(h.store.watches().map(({ routineId }) => routineId)).toEqual([stays]);
  });

  it("sets aside one event that cannot be read any more, says so once, and starts the others", async () => {
    const h = await ready(), id = await h.on(), other = await h.on();
    const [watch] = h.store.watches().filter(({ routineId }) => routineId === id);
    h.store.save(watch!, watch!.since, { events: [mail("bad", start + MINUTE), mail("worse", start + MINUTE)] }, start + MINUTE);
    h.db.exec("UPDATE routine_events SET fields = '{\"subject'");
    h.post.items.push(mail("good", start + 2 * MINUTE));
    for (const at of [5, 10, 15]) await h.at(start + at * MINUTE);
    expect(h.outcomes(id).sort()).toEqual(["started", "unreadable", "unreadable"]);
    expect(h.outcomes(other)).toEqual(["started"]);
    expect(h.lost).toEqual([id]);
    expect([h.told, h.used, h.one(id).notWatching]).toEqual([[], [], undefined]);
  });

  it("ends a run whose event cannot be read any more, in words and not in the file's", async () => {
    const h = await ready(), id = await h.on();
    h.busy = true;
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    h.db.exec("UPDATE routine_events SET fields = '{\"subject'");
    h.busy = false;
    await h.manager.tick();
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "failed", error: "What started this run is not kept, or can no longer be read" }]));
    expect([h.prompts, h.told, h.failed.length]).toEqual([[], [], 1]);
    expect(h.outcomes(id)).toEqual(["started"]);
  });

  it("tells the damage of one run's event with that run, once, and not of every app every few minutes", async () => {
    const h = await ready();
    h.busy = true;
    await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    const failing = vi.spyOn(h.store, "tooLate").mockImplementation(() => { throw Object.assign(new Error("database disk image is malformed"), { code: "ERR_SQLITE_ERROR", errcode: 11 }); });
    undo.push(() => failing.mockRestore());
    for (let at = 5 * MINUTE; at <= 30 * MINUTE; at += MINUTE / 2) { h.now = start + at; await h.manager.tick(); await h.watcher.tick(); }
    expect(h.runs()).toMatchObject([{ status: "missed", error: expect.stringContaining("no longer be read") }]);
    expect([h.failed.length, h.told, h.used]).toEqual([1, [], []]);
  });

  it("runs at its time also on the morning a waiting run of it became too old", async () => {
    const h = await ready();
    h.busy = true;
    const id = await h.on({ schedule: { type: "daily", time: timeAfter(13 * HOUR), weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    h.now = h.one(id).nextRunAt! + MINUTE;
    await h.manager.tick();
    expect(h.runs().map(({ triggerSource, status }) => [triggerSource, status]).sort()).toEqual([["app", "missed"], ["schedule", "queued"]]);
    expect(h.one(id).skippedRuns ?? 0).toBe(0);
  });

  it("deletes a routine all the same, and its events once it can", async () => {
    const h = await ready(), id = await h.on(), stays = await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    h.db.exec("PRAGMA query_only = ON");
    expect(h.manager.remove(id)).toBe(true);
    expect(h.outcomes(id)).toHaveLength(1);
    h.db.exec("PRAGMA query_only = OFF");
    await h.at(start + 11 * MINUTE);
    expect([h.outcomes(id), h.outcomes(stays)]).toEqual([[], ["started"]]);
  });

  it("deletes at the next start the events of a routine that went while there was no store", async () => {
    const h = await ready(), id = await h.on(), stays = await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    h.noStore = true;
    h.manager.remove(id);
    h.noStore = false;
    h.watcher.start();
    undo.push(() => h.watcher.stop());
    expect([h.outcomes(id), h.outcomes(stays)]).toEqual([[], ["started"]]);
  });

  it("lets a run wait whose event cannot be read, and holds up no other", async () => {
    const h = await ready();
    h.busy = true;
    await h.on();
    h.post.items.push(mail("m1", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "queued" }]));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "tooLate").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    h.busy = false;
    await h.manager.tick();
    expect(h.runs()).toMatchObject([{ status: "queued" }]);
    failing.mockRestore();
    await h.at(start + 11 * MINUTE);
    await h.manager.tick();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  });

  it("does not rest every app for what is wrong with one", async () => {
    const h = await ready();
    await h.on();
    const other = await h.on({ starts: [requestStart] });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const save = h.store.save.bind(h.store);
    const failing = vi.spyOn(h.store, "save").mockImplementation((watch, ...rest) => {
      if (watch.start.app === "postbox") throw Object.assign(new Error("constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 1299 });
      return save(watch, ...rest);
    });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    await h.at(start + 5 * MINUTE);
    expect([h.told, h.one(other).notWatching]).toEqual([[], undefined]);
  });

  it("makes one run of an event whose start could not be noted", async () => {
    const h = await ready();
    const id = await h.on();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.spyOn(h.store, "settle").mockImplementation(() => { throw full(); });
    undo.push(() => { failing.mockRestore(); said.mockRestore(); });
    h.post.items.push(mail("bill", start + MINUTE));
    await h.at(start + 5 * MINUTE);
    failing.mockRestore();
    await h.at(start + 10 * MINUTE);
    expect(h.runs()).toHaveLength(1);
    expect(h.outcomes(id)).toEqual(["started"]);
  });
});

describe("turning on", () => {
  const turn = (h: Awaited<ReturnType<typeof ready>>, extra: Partial<RoutineInput>) => () => h.manager.create({ name: "Mail", prompt: "Read it.", botId: "bot-a", enabled: true, ...extra }, person);

  it("needs a start that is offered now, its settings, and fields it gives", async () => {
    const h = await ready();
    expect(turn(h, { starts: [{ ...mailStart, connection: undefined }] })).toThrow(/Choose the connection/);
    expect(turn(h, { starts: [{ ...mailStart, start: "mail-read" }] })).toThrow(/Nothing here can watch/);
    expect(turn(h, { starts: [{ ...requestStart, settings: undefined }] })).toThrow(/Fill in "Project"/);
    expect(turn(h, { starts: [mailStart], onlyIf: [{ field: "colour", kind: "text", compare: "is", values: ["red"] }] })).toThrow(/does not give "colour"/);
    expect(turn(h, { starts: [mailStart, requestStart], onlyIf: [{ field: "subject", kind: "text", compare: "is", values: ["x"] }] })).toThrow(/Code Host does not give "subject"/);
    expect(turn(h, { starts: [mailStart, requestStart], onlyIf: [{ field: "subject", kind: "text", compare: "is", values: ["x"], start: "mail" }] })).not.toThrow();
  });

  it("is for someone with all rights", async () => {
    const h = await ready();
    const chat = { ...person, chatOnly: true };
    const made = h.manager.create({ name: "Mail", prompt: "Read it.", botId: "bot-a", starts: [mailStart], enabled: true }, chat);
    expect(made.enabled).toBe(false);
    expect(() => h.manager.update(made.id, { enabled: true }, chat)).toThrow(/all rights/);
    expect(h.manager.update(made.id, { enabled: true }, person)!.enabled).toBe(true);
    // Neither does an earlier version, or a change that waits.
    h.manager.update(made.id, { prompt: "Second." }, person);
    const [past] = h.manager.pastVersions(made.id)!;
    h.manager.update(made.id, { enabled: false }, person);
    expect(h.manager.goBack(made.id, past!.until, "person", true)!.enabled).toBe(false);
    h.manager.update(made.id, { enabled: true }, person);
    // Turning off is for everyone who may see it.
    expect(h.manager.update(made.id, { enabled: false }, chat)!.enabled).toBe(false);
  });
});

it("a run at its own time is held to the same limits, and is told nothing but the person's words", async () => {
  const h = await ready();
  const at = new Date(start + 3 * HOUR);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  await h.on({ schedule: { type: "daily", time, weekdays: [0, 1, 2, 3, 4, 5, 6] } });
  h.now = start + 3 * HOUR;
  await h.manager.tick();
  expect(h.prompts).toEqual(["Read it. []"]);
  expect(h.confined).toEqual([true]);
  expect(h.runs()).toMatchObject([{ triggerSource: "schedule", confined: true }]);
});

it("does not run without the event it is about", async () => {
  const h = await ready();
  const id = await h.on();
  h.post.items.push(mail("next", start + MINUTE));
  vi.spyOn(h.store, "event").mockReturnValue(null);
  await h.at(start + 5 * MINUTE);
  await vi.waitFor(() => expect(h.runs()).toMatchObject([{ status: "failed", error: "What started this run is not kept, or can no longer be read" }]));
  expect(h.prompts).toEqual([]);
  expect(h.outcomes(id)).toEqual(["started"]);
});

describe("the free look at the past", () => {
  it("gives what a start would have seen, newest first, and keeps and starts nothing", async () => {
    const h = await ready();
    h.post.items = [mail("first", start - 2 * HOUR), { ...mail("mine", start - HOUR), own: true }, mail("long", start, { subject: "x".repeat(200_000) })];
    const past = await h.watcher.past(mailStart);
    expect(past.events.map(({ key, own, cut }) => [key, own, cut])).toEqual([["long", undefined, ["subject"]], ["mine", true, undefined], ["first", undefined, undefined]]);
    await h.watcher.tick();
    expect([h.post.begun, h.runs(), h.store.watches()]).toEqual([[], [], []]);
    // Nor for a routine that is on and watches the same start.
    h.post.items = [];
    const id = await h.on();
    h.post.items = [mail("new", start + 1)];
    await h.watcher.past(mailStart);
    expect([h.runs(), h.store.list(id, 10)]).toEqual([[], []]);
  });

  it("counts one's own when it is ahead, as a watch does", async () => {
    const h = await ready();
    h.post.items = [{ ...mail("meeting", start + HOUR), dueAt: start + HOUR / 2, own: true }];
    expect((await h.watcher.past(mailStart)).events[0]).not.toHaveProperty("own");
  });

  it("asks two apps the same way, and says when there was more", async () => {
    const h = await ready();
    h.code.items = Array.from({ length: 130 }, (_, at) => mail(`request ${at}`, start + at, { title: `Change ${at}`, draft: false }));
    const past = await h.watcher.past(requestStart);
    expect([past.events.length, past.events[0]!.key, past.more]).toEqual([100, "request 129", true]);
  });

  it("says what is wrong instead of showing no events", async () => {
    const h = await ready();
    await expect(h.watcher.past({ ...requestStart, settings: {} })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("Project") });
    await expect(h.watcher.past({ ...mailStart, connection: "other:one" })).rejects.toThrow("Nothing here can watch");
    h.post.trouble = new WatchProblem("signed-out");
    expect(await h.watcher.past(mailStart)).toEqual({ events: [], trouble: { why: "signed-out", app: "Postbox" } });
    (h.post as { past?: unknown }).past = undefined;
    expect(await h.watcher.past(mailStart)).toEqual({ events: [], unknown: true });
  });
});
