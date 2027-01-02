// Watches apps for the routines that start from one, whatever tells it what
// is new there (source.ts). It keeps one list per start of a routine, saves
// an event before anything starts from it, holds it against the conditions
// and limits, and hands it to the routine manager, which starts the run.
//
// An app that cannot be watched is never silent: the routine says since when
// and why, and the person is told once.
import { createHash } from "node:crypto";

import { firstUnmet } from "../../shared/routine-conditions.ts";
import { EVENT_MAX_AGE_MS, LOOK_MINUTES, START_LIMITS, type AppStart, type OfferedStart, type WatchTrouble } from "../../shared/routine-starts.ts";
import { appStarts, type RoutineVersion } from "../../shared/routine-version.ts";
import type { Routine } from "../../shared/routines.ts";
import { MOST_PAST, type StartPast } from "../../shared/routine-tryout.ts";
import type { RoutineManager, RoutineRun, WantedWatch } from "../routines.ts";
import { isDamage } from "../hdb/damage.ts";
import { WatchProblem, sourceOf, type EventSource, type FoundEvent, type Look, type Watch } from "./source.ts";
import { appWords, inTime, troubleOf } from "./trouble.ts";
import { clipped, isLate, TOO_OLD, type RoutineEventStore, type WaitingEvent, type WatchRow } from "./store.ts";
import { storeTrouble, storeTroubleWords } from "./store-trouble.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const TICK_MS = 10_000;
/** The clock jumped: the computer slept, so a line may be dead unnoticed. */
const SLEPT_MS = MINUTE;
const MOST_PER_LOOK = 500;
const AT_ONCE = 4;
const LONGEST_WAIT_MS = HOUR;
/** A trouble that may pass is told after this many looks, or this long. */
const TOLD_AFTER_LOOKS = 3, TOLD_AFTER_MS = 15 * MINUTE;
const UNREADABLE = "What started this run can no longer be read, so it did not start";
const PASSES: ReadonlySet<WatchTrouble> = new Set(["busy", "unreachable", "error"]);
/** What is wrong with a whole connection, not with one thing in the app. */
const OF_CONNECTION: ReadonlySet<WatchTrouble> = new Set(["signed-out", "busy", "unreachable", "unavailable"]);
const isTold = (row: WatchRow | undefined, why: WatchTrouble) => row !== undefined && row.told.length > 0 && row.failure === why;
/** When a file that could not be read or written is tried again. */
const KEEP_AGAIN_MS = 5 * MINUTE;
/** An end that the app does not confirm is not asked for longer than this. */
const STOP_TRIES = 20;

type Manager = Pick<RoutineManager, "wantedWatches" | "eventRules" | "startFromEvent" | "runForEvent" | "refuseWatch" | "watchingChanged" | "savedRoutineIds" | "mayBeUnread">;

export interface RoutineWatcherOptions {
  /** Null while hattera.db is not open. */
  store: () => RoutineEventStore | null;
  sources: readonly EventSource[];
  manager: () => Manager;
  now?: () => number;
  /** Told once for each time an app could not be watched, with every routine
   * that starts from it. */
  onTrouble: (routineIds: string[], trouble: NonNullable<Routine["notWatching"]>) => void;
  /** Why there is no store. */
  storeFailure?: () => unknown;
  /** An event was saved and cannot be read any more, so it starts nothing. */
  onLost?: (routineId: string) => void;
  /** Told the error when what it sees cannot be read or written, and null
   * when that works again. */
  onStoreUse?: (error: unknown) => void;
}

const everyOf = ({ start }: Pick<Watch, "start">) => (start.everyMinutes ?? LOOK_MINUTES.usual) * MINUTE;
const nameOf = (watch: Pick<Watch, "routineId" | "key">) => `${watch.routineId}/${watch.key}`;

export class RoutineWatcher {
  private readonly options: RoutineWatcherOptions;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  private again = false;
  /** Nothing is read or written, as while the workspace is backed up. */
  private halted = false;
  private lastTick: number | undefined;
  private slept = true;
  private offered: OfferedStart[] = [];
  /** Events that came while their watch was only being set up. */
  private readonly early = new Map<string, FoundEvent[]>();
  /** Events that could not be read once more, and when to try again. */
  private readonly askAgainAt = new Map<string, number>();
  private startedAt = 0;
  /** Routines whose person knows that nothing can be kept now. */
  private readonly toldNoStore = new Set<string>();
  /** What it sees cannot be kept, as on a full disk. Nothing is looked at
   * until then: an event that is not saved starts nothing. */
  private cannotKeep: { since: number; retryAt: number; error: unknown } | null = null;
  /** What was left undone at the last stop, or could not be deleted, is put
   * in order. */
  private inOrder = false;
  private saidNotInOrder = false;
  /** Runs that wait since what started them could not be read. */
  private readonly saidUnread = new Set<string>();
  /** One at a time for each routine, so that its limits hold. */
  private readonly starting = new Map<string, Promise<void>>();

  constructor(options: RoutineWatcherOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    for (const source of options.sources) {
      source.listen?.({
        arrived: (watch, events) => this.arrived(watch, events),
        interrupted: () => this.catchUpOn((row) => row.broken || sourceOf([source], row.start) !== undefined),
        // Only what is in trouble, and only once it can be looked at again.
        changed: (connection) => this.catchUpOn((row) => !row.broken && row.failures > 0 && sourceOf([source], row.start) !== undefined
          && (connection === undefined || row.start.connection === connection) && source.health(row) === null),
      });
    }
  }

  start(): void {
    if (this.timer) return;
    this.halted = false;
    // With nothing to watch there is nothing to do, now or later, but to
    // delete what could not be deleted.
    if (!this.options.sources.length) return this.cannotKeep ? this.deleteLater() : undefined;
    // Whatever came while it stood still is caught up on.
    this.slept = true;
    this.startedAt = this.now();
    this.inOrder = false;
    // Nothing here may stop the start of Hattera; a later round does it then.
    try { this.tidy(); }
    catch (error) { this.couldNotKeep(error); }
    void this.readOffers();
    this.timer = setInterval(() => this.wake(), TICK_MS);
    this.timer.unref?.();
    this.wake();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.halted = true;
    for (const source of this.options.sources) source.close?.();
  }
  /** Throws only what is of the file. Any other mistake in it is said once,
   * and must not keep Hattera from looking at the apps. */
  private tidy(): void {
    try { this.putInOrder(); }
    catch (error) {
      if (ofTheFile(error)) throw error;
      if (!this.saidNotInOrder) console.error("routine: what the last stop left could not be put in order", error);
      this.saidNotInOrder = true;
    }
  }
  /** Runs that were saved just before a stop are noted before anything else,
   * and so before an old run can leave the routines' file. */
  private putInOrder(): void {
    const store = this.options.store(), manager = this.options.manager();
    if (!store || this.inOrder) return;
    for (const id of store.unsettled()) {
      const runId = manager.runForEvent(id);
      if (runId) store.settle(id, "started", this.now(), { runId });
    }
    // Null while not every routine can be read: none of them is gone then.
    const saved = manager.savedRoutineIds();
    if (saved) store.forgetOthers(saved);
    this.inOrder = true;
  }
  /** A routine is deleted, and its events with it. That it is gone holds also
   * when they cannot be deleted now. Its apps are told also while others may
   * be unread: this one is known to be gone. */
  removed(routineId: string): void {
    try {
      const store = this.options.store();
      for (const row of store?.watches() ?? []) if (row.routineId === routineId) store!.ending(row, this.now());
      store?.forget(routineId);
    }
    catch (error) {
      this.inOrder = false;
      if (!this.couldNotKeep(error)) console.error("routine: the events of a deleted routine could not be deleted", error);
      if (!this.options.sources.length && !this.halted) this.deleteLater();
    }
  }
  /** Without a source no round does it. Rests again once it is done. */
  private deleteLater(): void {
    this.timer ??= setInterval(() => {
      try {
        this.options.store()?.tryWriting();
        this.tidy();
      } catch (error) { return void this.couldNotKeep(error); }
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.keepsAgain();
    }, KEEP_AGAIN_MS);
    this.timer.unref?.();
  }
  /** Whether a run that an event started, and that waited, may still start. */
  stillStarts({ events = [], createdAt }: Pick<RoutineRun, "events" | "createdAt">, now: number): string | null {
    try {
      const store = this.options.store();
      if (store) {
        const late = store.tooLate(events, now);
        // What it said is read here too: a run that has begun cannot wait.
        if (!late) for (const id of events) store.event(id);
        return late;
      }
    } catch (error) {
      // About this run alone: a round sees it when it is the whole file.
      if (isDamage(error)) return UNREADABLE;
      const [name = ""] = events;
      if (!this.saidUnread.has(name)) console.error("routine: what started a run that waits could not be read, and is tried again", error);
      this.saidUnread.add(name);
    }
    // Its event cannot be read, and is at least as old as the run.
    return now - createdAt > EVENT_MAX_AGE_MS ? TOO_OLD : "wait";
  }
  /** What started a run, for the run itself. Null when any of it is not kept
   * or cannot be read any more. */
  whatStarted({ events = [] }: Pick<RoutineRun, "events">): NonNullable<ReturnType<RoutineEventStore["event"]>>[] | null {
    try {
      const store = this.options.store();
      const said = events.flatMap((id) => store?.event(id) ?? []);
      return said.length === events.length ? said : null;
    } catch (error) {
      console.error("routine: what started a run could not be read", error);
      return null;
    }
  }
  /** Something changed that it should look at now. */
  wake(): void {
    this.tick().catch((error) => console.error("routine: watching apps failed", error));
  }

  // ── What can be watched ────────────────────────────────────────────────

  /** Every start there is, from every source. One that does not answer takes
   * nothing from the others. */
  async readOffers(): Promise<OfferedStart[]> {
    const lists = await Promise.all(this.options.sources.map(async (source) => {
      try {
        return (await inTime((signal) => source.starts(signal))).map((offer) => ({
          ...offer, appName: appWords(offer.appName, offer.app), words: appWords(offer.words, offer.start),
          ...(offer.account === undefined ? {} : { account: appWords(offer.account, offer.connection) }),
          settings: offer.settings.map((one) => ({ ...one, words: appWords(one.words, one.key) })),
          fields: offer.fields.map((one) => ({ ...one, words: appWords(one.words, one.key) })),
        }));
      }
      catch { return this.offered.filter((start) => sourceOf([source], start)); }
    }));
    return this.offered = lists.flat();
  }

  /** Why a routine of this version cannot be turned on, or null. */
  problem(version: RoutineVersion): string | null {
    for (const start of appStarts(version)) {
      const wrong = this.startProblem(start);
      if (wrong) return wrong;
      const offer = this.offerOf(start)!;
      for (const { field, kind, start: only } of version.onlyIf ?? []) {
        if (only !== undefined && only !== start.id) continue;
        if (!offer.fields.some((one) => one.key === field && one.kind === kind)) return `${offer.appName} does not give "${field}" for this start, so a condition cannot use it`;
      }
    }
    const [first] = appStarts(version);
    if (first && (!this.options.store() || this.cannotKeep)) return `This routine cannot be turned on now. ${storeTroubleWords(this.appName(first), this.fileTrouble())}`;
    return null;
  }
  private fileTrouble = () => storeTrouble(this.options.store() ? this.cannotKeep?.error : this.options.storeFailure?.());
  private startProblem(start: AppStart): string | null {
    if (!start.connection) return `Choose the connection to ${this.appName(start)} this routine starts from`;
    const offer = this.offerOf(start);
    if (!offer) {
      void this.readOffers();
      return `Nothing here can watch ${this.appName(start)} for this now. Connect it, or choose another start`;
    }
    const missing = offer.settings.find(({ key, required }) => required && (start.settings?.[key] === undefined || start.settings[key] === ""));
    return missing ? `Fill in "${missing.words}" for ${offer.appName}` : null;
  }

  /** What this start would have seen lately, for a person who is choosing it.
   * Nothing is kept from it, and nothing starts. */
  async past(start: AppStart): Promise<StartPast> {
    if (!this.offerOf(start)) await this.readOffers();
    const wrong = this.startProblem(start);
    if (wrong) throw Object.assign(new Error(wrong), { status: 400 });
    const source = sourceOf(this.options.sources, start)!;
    if (!source.past) return { events: [], unknown: true };
    try {
      const { events, more } = checked(await inTime((signal) => source.past!(start, signal)), MOST_PAST);
      return {
        events: events.map(({ key, at, fields, dueAt, own }) => {
          const kept = clipped(fields);
          return { key, at, fields: kept.fields, ...(kept.cut.length ? { cut: kept.cut } : {}), // One's own meeting counts, as when it is watched.
            ...(own && dueAt === undefined ? { own } : {}) };
        }).sort((a, b) => b.at - a.at),
        ...(more ? { more } : {}),
      };
    } catch (error) {
      return { events: [], trouble: { why: troubleOf(error).why, app: this.appName(start) } };
    }
  }
  /** The app's own name, once it has said it. */
  private appName(start: AppStart): string {
    return this.offered.find((one) => one.app === start.app)?.appName ?? start.app;
  }
  offerOf(start: AppStart): OfferedStart | undefined {
    return this.offered.find((one) => one.app === start.app && one.connection === start.connection && one.start === start.start);
  }

  /** Since when an app of this routine cannot be watched, once that is certain. */
  notWatching(routineId: string): NonNullable<Routine["notWatching"]> | null {
    if (!this.options.sources.length) {
      const waits = this.options.manager()?.wantedWatches()?.find((watch) => watch.routineId === routineId);
      return waits ? { since: waits.since, why: "unavailable", app: this.appName(waits.start) } : null;
    }
    const store = this.options.store();
    let rows: WatchRow[] | undefined;
    // Unreadable now: the round that finds it out says so and tries again.
    try { if (!this.cannotKeep) rows = store?.watches(); } catch { /* as without the file */ }
    if (!rows) {
      // The manager asks this while it is still being made.
      const start = this.options.manager()?.wantedWatches()?.find((watch) => watch.routineId === routineId)?.start;
      if (!start) return null;
      const file = this.fileTrouble();
      return { since: this.cannotKeep?.since ?? this.startedAt, why: "no-store", app: this.appName(start), ...(file ? { file } : {}) };
    }
    const failing = rows.filter((row) => row.routineId === routineId && row.told.length && row.failure && row.failingSince !== undefined)
      .sort((a, b) => a.failingSince! - b.failingSince!)[0];
    return failing ? { since: failing.failingSince!, why: failing.failure!, app: this.appName(failing.start) } : null;
  }

  // ── Looking ────────────────────────────────────────────────────────────

  async tick(): Promise<void> {
    // Seen here and not in a round, which one slow app can make a long one.
    const now = this.now();
    if (this.lastTick === undefined || now - this.lastTick > SLEPT_MS || now < this.lastTick) this.slept = true;
    this.lastTick = now;
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      do {
        this.again = false;
        await this.round();
      } while (this.again);
    })().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async round(): Promise<void> {
    const store = this.options.store();
    const wanted = this.options.manager().wantedWatches();
    if (!wanted || this.halted) return;
    for (const source of this.options.sources) source.round?.();
    if (!store) return this.sayNoStore(wanted);
    const before = this.cannotKeep, now = this.now();
    // Routines that went on meanwhile say it too.
    if (before && now < before.retryAt && before.retryAt - now <= KEEP_AGAIN_MS) return this.sayNoStore(wanted);
    // Only here is it tried again, so only here does another rest begin.
    if (before) before.retryAt = now + KEEP_AGAIN_MS;
    try {
      if (before) {
        // A round can go by without a write, and that shows nothing. What
        // arrived by itself meanwhile is only found by looking everywhere.
        store.tryWriting();
        this.slept = true;
      }
      this.tidy();
      await this.lookAtAll(store, wanted, now);
    }
    catch (error) { if (!this.couldNotKeep(error)) throw error; }
    if (this.cannotKeep === before) this.keepsAgain();
  }
  private keepsAgain(): void {
    if (this.cannotKeep) this.options.onStoreUse?.(null);
    this.cannotKeep = null;
    for (const routineId of this.toldNoStore) this.options.manager().watchingChanged(routineId);
    this.toldNoStore.clear();
  }

  private async lookAtAll(store: RoutineEventStore, wanted: WantedWatch[], now: number): Promise<void> {
    const { slept } = this;
    this.slept = false;
    if (slept) this.askAgainAt.clear();
    const rows = new Map(store.watches().map((row) => [nameOf(row), row]));
    const byName = new Map(wanted.map((watch) => [nameOf(watch), watch]));
    const manager = this.options.manager();
    const jobs: (() => Promise<void>)[] = [];
    for (const row of rows.values()) {
      const watch = byName.get(nameOf(row));
      if (watch && row.broken) {
        store.mend(watch);
        row.start = watch.start;
      }
      // Of a routine this version cannot read nobody knows what it wants.
      if (watch || (row.state !== "ending" && manager.mayBeUnread(row.routineId))) continue;
      if (row.broken) {
        console.error("routine: something that is watched no more could not be read, so its app was not told");
        store.end(row, now);
        continue;
      }
      if (row.state !== "ending") store.ending(row, now);
      if (row.state !== "ending" || (row.nextLookAt ?? 0) <= now) jobs.push(() => this.stopWatch(store, store.watch(row) ?? row));
    }
    const settled = new Set<string>();
    for (const watch of wanted) {
      const row = rows.get(nameOf(watch));
      if (row && row.countsFrom > now) store.countFrom(row, now);
      if (row?.since !== watch.since || row.state === "ending") jobs.push(() => this.beginWatch(store, watch));
      else if ((slept && row.failure !== "busy") || this.isDue(row, watch, now)) jobs.push(() => row.state === "new" ? this.beginWatch(store, watch) : this.look(store, watch, row));
      else settled.add(watch.routineId);
    }
    for (const routineId of settled) jobs.push(() => this.startWaiting(store, routineId));
    await together(jobs, (error) => this.couldNotKeep(error));
  }

  /** True when `error` says that a file could not be read or written: that is
   * said once, and tried again in a while. */
  private couldNotKeep(error: unknown): boolean {
    if (!ofTheFile(error)) return false;
    if (this.halted) return true;
    const now = this.now();
    if (!this.cannotKeep) console.error("routine: what an app told could not be kept, and is tried again every few minutes", error);
    // Others fail meanwhile too, and must not make the rest longer.
    const { since, retryAt } = this.cannotKeep ?? { since: now, retryAt: now + KEEP_AGAIN_MS };
    this.cannotKeep = { since, retryAt, error };
    this.options.onStoreUse?.(error);
    this.sayNoStore(this.options.manager().wantedWatches() ?? []);
    return true;
  }

  private sayNoStore(wanted: WantedWatch[]): void {
    const news = wanted.filter(({ routineId }) => !this.toldNoStore.has(routineId));
    if (!news.length) return;
    for (const { routineId } of news) this.toldNoStore.add(routineId);
    const routineIds = [...new Set(news.map(({ routineId }) => routineId))];
    for (const routineId of routineIds) this.options.manager().watchingChanged(routineId);
    this.options.onTrouble(routineIds, this.notWatching(routineIds[0]!)!);
  }

  private isDue(row: WatchRow, watch: WantedWatch, now: number): boolean {
    if (row.nextLookAt !== undefined && row.nextLookAt <= now) return true;
    if (row.failures) return false;
    const source = sourceOf(this.options.sources, watch.start);
    // Its events arrive by themselves, as long as nothing is wrong there.
    if (!source || source.arrives(watch.start)) return source?.health(row) !== null;
    // Not only by the time that was set: it may be looked at more often now.
    return (row.lookedAt ?? 0) + everyOf(watch) <= now;
  }
  private stillWanted(watch: WantedWatch): boolean {
    return this.options.manager().wantedWatches()?.some((one) => nameOf(one) === nameOf(watch) && one.since === watch.since) === true;
  }
  private nextLook(source: EventSource, watch: Watch, now: number): number | undefined {
    if (source.arrives(watch.start)) return undefined;
    // At times all starts of a connection have in common, so that one answer
    // can do for them, and not every connection in the same second.
    const every = everyOf(watch), offset = createHash("sha256").update(watch.start.connection ?? "").digest().readUInt32BE(0) % (LOOK_MINUTES.usual * MINUTE);
    return offset + (Math.floor((now - offset) / every) + 1) * every;
  }

  private async beginWatch(store: RoutineEventStore, watch: WantedWatch): Promise<void> {
    const source = sourceOf(this.options.sources, watch.start);
    this.early.set(nameOf(watch), []);
    try {
      let present: Look, unkept: { error: unknown } | undefined;
      try {
        if (!source) throw new WatchProblem("unavailable");
        const bookmark = store.watch(watch)?.bookmark;
        const note = (kept: string) => {
          if (this.halted || !this.stillWanted(watch)) return;
          try { store.note(watch, watch.since, kept, this.now()); }
          catch (error) { unkept = { error }; throw error; }
        };
        present = checked(await inTime((signal) => source.begin({ ...watch, ...(bookmark === undefined ? {} : { bookmark }) }, signal, note)), Infinity);
      } catch (error) {
        // Not the app: Hattera could not keep it.
        if (unkept) throw unkept.error;
        if (this.halted || !this.stillWanted(watch)) return;
        this.couldNotBegin(store, watch, troubleOf(error));
        return;
      }
      if (this.halted) return;
      if (!this.stillWanted(watch)) {
        try { await inTime((signal) => source.stop(watch, signal)); }
        catch {
          // Only this says what was begun there: kept, so that a later round ends it.
          if (!this.halted) store.begin(watch, watch.since, { events: [], bookmark: present.bookmark }, this.now(), undefined);
        }
        return;
      }
      const now = this.now();
      const told = store.watch(watch)?.told.length;
      store.begin(watch, watch.since, present, now, this.nextLook(source, watch, now));
      const early = this.early.get(nameOf(watch))!;
      if (early.length) store.save(watch, watch.since, checked({ events: early }), now);
      if (told) this.options.manager().watchingChanged(watch.routineId);
    } finally {
      this.early.delete(nameOf(watch));
    }
    await this.startWaiting(store, watch.routineId);
  }
  /** Turned on just now for this app alone, it goes off again. One that was on
   * before, or that something else starts too, stays on and says so. */
  private couldNotBegin(store: RoutineEventStore, watch: WantedWatch, trouble: WatchProblem): void {
    if (watch.alone && watch.since >= this.startedAt) {
      this.options.manager().refuseWatch(watch.routineId, watch.key, watch.since, trouble.why, this.appName(watch.start));
    } else {
      this.lookFailed(store, watch, store.expect(watch, watch.since, this.now()), trouble);
    }
  }

  private async stopWatch(store: RoutineEventStore, row: WatchRow): Promise<void> {
    const source = sourceOf(this.options.sources, row.start);
    let unconfirmed: WatchTrouble | undefined;
    try {
      if (source) await inTime((signal) => source.stop(row, signal));
    } catch (error) { unconfirmed = troubleOf(error).why; }
    if (this.halted) return;
    if (unconfirmed && row.failures < STOP_TRIES) {
      store.failed(row, unconfirmed, this.now(), this.now() + waitAfter(row.failures + 1, MINUTE));
      return;
    }
    if (unconfirmed) console.error(`routine: ${row.start.app} did not confirm that it is watched no more (${unconfirmed})`);
    // Turned on again meanwhile: beginning anew replaces it.
    if (!this.options.manager().wantedWatches()?.some((one) => nameOf(one) === nameOf(row))) store.end(row, this.now());
  }

  private async look(store: RoutineEventStore, watch: WantedWatch, row: WatchRow): Promise<void> {
    const source = sourceOf(this.options.sources, watch.start);
    let look: Look | undefined, trouble: WatchProblem | undefined;
    try {
      if (!source) throw new WatchProblem("unavailable");
      look = checked(await inTime((signal) => source.catchUp(watch, row.bookmark, signal)));
      const wrong = source.arrives(watch.start) ? source.health(watch) : null;
      trouble = look.trouble ?? (wrong ? new WatchProblem(wrong) : undefined);
    } catch (error) { trouble = troubleOf(error); }
    // It went off or was deleted while the app answered, or all stands still.
    if (this.halted || !this.stillWanted(watch)) return;
    const now = this.now();
    // What it read is kept, even when the line is still down.
    if (look) store.save(watch, watch.since, look, now, trouble ? undefined : { nextLookAt: this.nextLook(source!, watch, now) });
    if (trouble) this.lookFailed(store, watch, row, trouble);
    else if (row.told.length) this.options.manager().watchingChanged(watch.routineId);
    await this.startWaiting(store, watch.routineId);
  }

  private lookFailed(store: RoutineEventStore, watch: WantedWatch, row: WatchRow, { why, retryAfterMs }: WatchProblem): void {
    const now = this.now(), noted = store.watch(watch)?.nextLookAt;
    // Something said to look again while this look was under way. It may have
    // seen only what was before, so that still counts.
    const again = why !== "busy" && noted !== undefined && noted !== row.nextLookAt;
    const failed = store.failed(watch, why, now, again ? now : now + Math.max(waitAfter(row.failures + 1, sourceOf(this.options.sources, watch.start)?.arrives(watch.start) ? MINUTE : everyOf(watch)), retryAfterMs ?? 0));
    if (!failed) return;
    const certain = !PASSES.has(why) || failed.failures >= TOLD_AFTER_LOOKS || now - failed.failingSince! >= TOLD_AFTER_MS;
    if (!certain) return;
    if (failed.told.length) {
      if (row.failure !== why) this.options.manager().watchingChanged(watch.routineId);
      return;
    }
    store.markTold(watch, why);
    this.options.manager().watchingChanged(watch.routineId);
    // One notice for a connection, however many routines start from it.
    const wanted = this.options.manager().wantedWatches() ?? [];
    const sameConnection = OF_CONNECTION.has(why) ? wanted.filter(({ start }) => start.connection === watch.start.connection) : [watch];
    if (sameConnection.some((one) => nameOf(one) !== nameOf(watch) && isTold(store.watch(one), why))) return;
    this.options.onTrouble([...new Set([watch, ...sameConnection].map(({ routineId }) => routineId))], { since: failed.failingSince!, why, app: this.appName(watch.start) });
  }

  // ── Events that arrive by themselves ───────────────────────────────────

  private arrived(named: Pick<Watch, "routineId" | "key">, events: FoundEvent[]): void {
    if (this.halted) return;
    const store = this.options.store();
    const early = this.early.get(nameOf(named));
    if (early) {
      early.push(...events);
      return;
    }
    let row: WatchRow | undefined;
    try { row = store?.watch(named); }
    catch (error) { return this.lookEverywhere(error); }
    if (!store || !row || row.state !== "on" || !this.options.manager().wantedWatches()?.some((one) => nameOf(one) === nameOf(row) && one.since === row.since)) return;
    // Put right by a round, which looks there too.
    if (row.broken) return this.lookAgain(store, [row]);
    try { store.save(row, row.since, checked({ events }), this.now()); }
    catch (error) {
      // It says nothing that can be used, or could not be kept, so a look
      // settles what there is.
      if (!(error instanceof WatchProblem) && !this.cannotKeep) console.error("routine: an event could not be kept", error);
      this.lookAgain(store, [row]);
      return;
    }
    void this.startWaiting(store, row.routineId);
  }
  /** Never where the app asked to be left alone for a while. */
  private catchUpOn(which: (row: WatchRow) => boolean): void {
    const store = this.options.store();
    if (!store || this.halted) return;
    let rows: WatchRow[];
    try { rows = store.watches(); }
    catch (error) { return this.lookEverywhere(error); }
    this.lookAgain(store, rows.filter((row) => row.failure !== "busy" && which(row)));
  }
  private lookAgain(store: RoutineEventStore, rows: WatchRow[]): void {
    try { for (const row of rows) store.lookSoon(row, this.now()); }
    catch (error) { return this.lookEverywhere(error); }
    this.wake();
  }
  /** Where to look could not be read or noted. This is told in the source's
   * own turn, which must never end by it. */
  private lookEverywhere(error: unknown): void {
    if (!this.couldNotKeep(error)) console.error("routine: a look at an app could not be noted", error);
    this.slept = true;
    this.wake();
  }

  // ── Starting ───────────────────────────────────────────────────────────

  private startWaiting(store: RoutineEventStore, routineId: string): Promise<void> {
    const before = this.starting.get(routineId) ?? Promise.resolve();
    const mine = before.then(() => this.startEach(store, routineId))
      .catch((error) => { if (!this.couldNotKeep(error)) console.error("routine: an event could not start its routine", error); })
      .finally(() => { if (this.starting.get(routineId) === mine) this.starting.delete(routineId); });
    this.starting.set(routineId, mine);
    return mine;
  }

  private async startEach(store: RoutineEventStore, routineId: string): Promise<void> {
    if (this.halted) return;
    const manager = this.options.manager();
    const events = store.waiting(routineId, this.now());
    if (!events.length) return;
    let rules = manager.eventRules(routineId);
    const wanted = () => new Map(manager.wantedWatches()?.map((one) => [nameOf(one), one]));
    let watches = wanted();
    const started = (since: number) => store.startedSince(routineId, this.now() - since);
    let anHour = started(HOUR), aDay = started(24 * HOUR), lost = false;
    for (const event of events) {
      // It went off: ending its watch settles what still waits.
      if (!rules) return;
      const watch = watches.get(nameOf({ routineId, key: event.startKey }));
      if (!watch) continue;
      const now = this.now();
      const late = isLate(event, now);
      // The rest waits for the next hour or day, or gets too old.
      if (!late && (anHour >= (rules.perHour ?? START_LIMITS.perHour) || aDay >= (rules.perDay ?? START_LIMITS.perDay))) continue;
      // Its run was saved, and then something stopped before this was.
      const made = manager.runForEvent(event.id);
      if (made) {
        store.settle(event.id, "started", now, { runId: made });
        continue;
      }
      if (late) {
        this.askAgainAt.delete(event.id);
        store.settle(event.id, "late", now);
        continue;
      }
      // Its app was switched off or taken away, which a look finds out later.
      if (sourceOf(this.options.sources, watch.start)?.health(watch) === "gone") continue;
      let { fields, cut, unreadable } = event;
      if (event.dueAt !== undefined) {
        const again = await this.stillSo(store, watch, event);
        // While it read, the routine may have changed or gone off.
        if (this.halted || !this.stillWanted(watch)) return;
        rules = manager.eventRules(routineId);
        watches = wanted();
        if (!rules) return;
        if (!again) continue;
        ({ fields, cut, unreadable } = again);
      }
      if (unreadable) {
        store.settle(event.id, "unreadable", now);
        if (!lost) this.options.onLost?.(routineId);
        lost = true;
        continue;
      }
      const unmet = firstUnmet(rules.onlyIf ?? [], watch.start.id, fields, cut);
      if (unmet) {
        store.settle(event.id, "filtered", now, {
          reason: rules.onlyIf![unmet.at]!.field,
          shown: Object.fromEntries(rules.onlyIf!.flatMap(({ field }) => Object.hasOwn(fields, field) ? [[field, fields[field]!]] : [])),
        });
        continue;
      }
      const run = manager.startFromEvent(routineId, event.id, watch.start);
      if (!run) return;
      store.settle(event.id, "started", this.now(), run);
      anHour++;
      aDay++;
    }
  }

  /** Reads what is ahead once more, and gives what it says now: a meeting that
   * was moved or called off starts nothing. */
  private async stillSo(store: RoutineEventStore, watch: WantedWatch, event: WaitingEvent): Promise<Pick<WaitingEvent, "fields" | "cut" | "unreadable"> | null> {
    const source = sourceOf(this.options.sources, watch.start);
    if (!source?.again) return event;
    if ((this.askAgainAt.get(event.id) ?? 0) > this.now()) return null;
    let found: FoundEvent | null;
    try {
      found = await inTime((signal) => source.again!(watch, event, signal));
      if (found) checked({ events: [found] });
    } catch (error) {
      if (this.halted) return null;
      this.askAgainAt.set(event.id, this.now() + Math.max(MINUTE, troubleOf(error).retryAfterMs ?? 0));
      return null;
    }
    if (this.halted || !this.stillWanted(watch)) return null;
    this.askAgainAt.delete(event.id);
    if (found) store.save(watch, watch.since, { events: [found] }, this.now());
    if (found?.key === event.key) return { fields: found.fields, cut: [] };
    store.settle(event.id, "gone", this.now());
    return null;
  }
}

/** Longer after each failure. */
const waitAfter = (failures: number, usual: number): number => Math.min(Math.max(LONGEST_WAIT_MS, usual), usual * 2 ** Math.min(failures - 1, 10));

/** What a source gives is only used when every event has a name and a time. */
function checked(look: Look, most = MOST_PER_LOOK): Look {
  const { events } = look;
  if (!Array.isArray(events) || !events.every((event) => typeof event?.key === "string" && event.key && event.key.length <= 1_000 && Number.isFinite(event.at)
    && (event.dueAt === undefined || Number.isFinite(event.dueAt)) && event.fields && typeof event.fields === "object")) throw new WatchProblem("changed");
  if (events.length <= most) return look;
  return { ...look, events: [...events].sort((a, b) => a.at - b.at).slice(-most), more: true };
}

/** SQLite's numbers for what is wrong with a statement or its values. */
const OF_ONE_ROW: ReadonlySet<number> = new Set([1, 18, 19, 20, 21, 25]);
/** Not a mistake in one routine: the database, or the disk under a file. */
const ofTheFile = (error: unknown): boolean => {
  const { code, errcode } = error instanceof Error ? error as NodeJS.ErrnoException & { errcode?: number } : {};
  if (code === "ERR_SQLITE_ERROR") return !OF_ONE_ROW.has((errcode ?? 0) & 0xff);
  return ["ENOSPC", "EDQUOT", "EROFS", "EIO", "EACCES", "EPERM"].includes(code ?? "");
};

/** `ends`: whether this failure is one for all, so that the rest can wait. */
async function together(jobs: (() => Promise<void>)[], ends: (error: unknown) => boolean): Promise<void> {
  const left = [...jobs];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, left.length) }, async () => {
    for (let job = left.shift(); job; job = left.shift()) {
      try { await job(); }
      catch (error) {
        if (ends(error)) left.length = 0;
        else console.error("routine: watching an app failed", error);
      }
    }
  }));
}
