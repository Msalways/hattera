// Hattera reads for a run, before the run starts: the run holds no app, cannot
// choose what is read, and is the same on every engine.
import type { EventFields } from "../../shared/routine-conditions.ts";
import { identifierValue, READ_CHARS, usesFields, type ExtraRead, type OfferedRead, type ReadCut } from "../../shared/routine-reads.ts";
import type { AppStart, OfferedStart } from "../../shared/routine-starts.ts";
import { outsideJson } from "../../shared/outside-data.ts";
import { appStarts, readsOf, type RoutineVersion } from "../../shared/routine-version.ts";
import { sourceOf, WatchProblem } from "../routine-events/source.ts";
import { appWords, inTime, troubleOf, watchTroubleWords } from "../routine-events/trouble.ts";
import type { ReadAnswer, ReadCall, ReadSource } from "./source.ts";

/** One read as the run gets it. */
export interface GotRead {
  /** "Codebox: the changed files". */
  what: string;
  items: unknown[];
  /** Not all of it is here. */
  cut?: ReadCut;
}

export interface RoutineReaderOptions {
  sources: readonly ReadSource[];
  /** What a start gives, to know which of its fields name one thing. */
  offerOf(start: AppStart): OfferedStart | undefined;
  /** Asks again which starts there are. */
  askStarts(): Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
}

/** Waits between tries, for an app that is busy or cannot be reached. */
const TRY_AGAIN_MS = [2_000, 8_000] as const;

export class RoutineReader {
  private readonly options: RoutineReaderOptions;
  private offered: OfferedRead[] = [];

  constructor(options: RoutineReaderOptions) { this.options = options; }

  /** Everything that can be read, from every source. One that does not answer
   * takes nothing from the others. */
  async readOffers(): Promise<OfferedRead[]> {
    const lists = await Promise.all(this.options.sources.map(async (source) => {
      try {
        return (await inTime((signal) => source.reads(signal))).map((offer) => ({
          ...offer, appName: appWords(offer.appName, offer.app), words: appWords(offer.words, offer.read), items: appWords(offer.items, "items"),
          ...(offer.account === undefined ? {} : { account: appWords(offer.account, offer.connection) }),
          settings: offer.settings.map((one) => ({ ...one, words: appWords(one.words, one.key) })),
        }));
      }
      catch { return this.offered.filter((offer) => sourceOf([source], offer)); }
    }));
    return this.offered = lists.flat();
  }

  /** Why a routine of this version cannot be turned on, or null. */
  problem(version: RoutineVersion): string | null {
    for (const read of readsOf(version)) {
      const wrong = this.readProblem(read, appStarts(version));
      if (wrong) return wrong;
    }
    return null;
  }
  private readProblem(read: ExtraRead, starts: readonly AppStart[]): string | null {
    if (!read.connection) return `Choose the connection to ${this.appName(read)} this routine gets something from`;
    const offer = this.offerOf(read);
    if (!offer) {
      void this.readOffers();
      return `Nothing here can get this from ${this.appName(read)} now. Connect it, or take it out of the routine`;
    }
    for (const { key, words, required } of offer.settings) {
      const arg = read.args?.[key];
      if (required && (arg === undefined || ("value" in arg && arg.value === ""))) return `Fill in "${words}" for ${offer.words}`;
    }
    for (const [key, arg] of Object.entries(read.args ?? {})) {
      if (!offer.settings.some((setting) => setting.key === key)) return `${offer.appName} does not know "${key}" for ${offer.words}`;
      if (!("field" in arg)) continue;
      for (const start of starts) if (!this.isIdentifier(start, arg.field)) {
        return `"${arg.field}" does not name one thing in ${this.options.offerOf(start)?.appName ?? start.app}, so it cannot be used to get ${offer.words}`;
      }
    }
    return null;
  }
  private isIdentifier = (start: AppStart, field: string): boolean =>
    this.options.offerOf(start)?.fields.some((one) => one.key === field && one.identifier === true) === true;

  /** Makes the reads of a run. `from`: what started it, or null for one that
   * nothing in an app started. Throws, in words for the person, when one of
   * them fails: a run without it would look like a whole one. */
  async get(reads: readonly ExtraRead[], from: { start: AppStart; fields: EventFields } | null): Promise<GotRead[]> {
    if (!reads.length) return [];
    // What is offered now, not what was when it was turned on.
    const offers = await this.readOffers();
    if (from && reads.some(usesFields) && !this.options.offerOf(from.start)) {
      await this.options.askStarts();
      // Not known is not the same as not the name of one thing.
      if (!this.options.offerOf(from.start)) throw new Error(`Hattera could not get everything for this run: ${watchTroubleWords({ why: "unreachable", app: from.start.app }, "read")}`);
    }
    return Promise.all(reads.map(async (read): Promise<GotRead> => {
      const offer = offers.find((one) => this.isFor(one, read));
      const problem = this.readProblem(read, from ? [from.start] : []);
      if (!offer || problem) throw new Error(problem ?? `Nothing here can get this from ${this.appName(read)} now`);
      const what = `${offer.appName}: ${offer.words}`;
      if (!from && usesFields(read)) return { what, items: [], cut: { what: offer.words, items: offer.items, read: 0, of: 0, notAsked: true } };
      const args: ReadCall["args"] = {};
      for (const [key, arg] of Object.entries(read.args ?? {})) {
        const value = "value" in arg ? arg.value : identifierValue(from!.fields[arg.field]);
        if (value === undefined) throw new Error(`What happened has no usable "${(arg as { field: string }).field}", so Hattera could not get ${offer.words} from ${offer.appName}`);
        args[key] = value;
      }
      const answer = await this.ask(offer, { app: read.app, connection: read.connection!, read: read.read, args });
      return { what, ...fitted(offer, answer) };
    }));
  }

  private async ask(offer: OfferedRead, call: ReadCall): Promise<ReadAnswer> {
    const source = sourceOf(this.options.sources, call)!;
    for (let tries = 0; ; tries++) {
      try {
        const answer = await inTime((signal) => source.get(call, signal));
        if (!Array.isArray(answer?.items) || (answer.of !== undefined && !(Number.isInteger(answer.of) && answer.of >= 0))) throw new WatchProblem("changed");
        if (!answer.items.every(canBeTold)) throw new WatchProblem("changed");
        return answer;
      } catch (error) {
        const { why, retryAfterMs } = troubleOf(error);
        const wait = Math.max(TRY_AGAIN_MS[tries] ?? 0, retryAfterMs ?? 0);
        // It only reads, so asking again changes nothing.
        if ((why !== "busy" && why !== "unreachable") || tries >= TRY_AGAIN_MS.length || wait > 60_000) {
          throw new Error(`Hattera could not get ${offer.words}: ${watchTroubleWords({ why, app: offer.appName }, "read")}`);
        }
        await (this.options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(wait);
      }
    }
  }

  private isFor = (offer: OfferedRead, read: ExtraRead): boolean => offer.app === read.app && offer.connection === read.connection && offer.read === read.read;
  private offerOf(read: ExtraRead): OfferedRead | undefined { return this.offered.find((offer) => this.isFor(offer, read)); }
  private appName({ app }: ExtraRead): string { return this.offered.find((offer) => offer.app === app)?.appName ?? app; }
}

/** Something that is not JSON would make the whole list unreadable. */
function canBeTold(item: unknown): boolean {
  try { return JSON.stringify(item) !== undefined; } catch { return false; }
}

/** As many whole things as there is room for. One that is too long on its own
 * is left out, and those after it still come. */
function fitted(offer: OfferedRead, { items, of, more }: ReadAnswer): Pick<GotRead, "items" | "cut"> {
  // Counted as they stand in the list the run is told: each line indented once
  // more, with a comma and a line break, between two brackets.
  let room = READ_CHARS - 4;
  const kept = items.filter((item) => {
    const text = outsideJson(item, 2), size = text.length + 2 * text.split("\n").length + 2;
    if (size > room) return false;
    room -= size;
    return true;
  });
  const all = Math.max(of ?? 0, items.length);
  return { items: kept, ...(kept.length < all || more ? { cut: { what: offer.words, items: offer.items, read: kept.length, of: all, ...(more && all === items.length ? { more } : {}) } } : {}) };
}
