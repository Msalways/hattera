// One look into a list of an app: what is asked, how far back, and what is
// left for the next look. It knows no app and keeps nothing; what one look
// leaves for the next is the Mark, which is saved together with the events.
import type { EventFieldKind, EventValue } from "../../../shared/routine-conditions.ts";
import { EVENT_MAX_AGE_MS, LOOK_MINUTES } from "../../../shared/routine-starts.ts";
import { type FoundEvent, type Look, WatchProblem } from "../source.ts";
import { CLOCK_SLACK_MS } from "../store.ts";
import type { ListRow, Path } from "./rows.ts";

const HOUR = 60 * 60_000, DAY = 24 * HOUR, GRID = LOOK_MINUTES.usual * 60_000;
const MOST_PAGES = 5;

/** What a look leaves for the next one. */
export interface Mark {
  /** The time of the newest item that was read, by the service's clock. */
  T: number;
  /** The last good look, by this computer's clock. */
  at: number;
  /** How far back the first look went. What is older was never read, so it is
   * not new when it moves into the list. */
  floor: number;
  /** One stretch that is not read yet. It is read from its newest end. */
  open?: { from: number; to: number };
}
/** Asks for one page, and gives the app's answer as JSON text. */
export type AskPage = (args: Record<string, unknown>) => Promise<string>;
interface Item { key: string; at: number; counts: boolean; raw: unknown }
interface Page { items: Item[]; broken: number; next: string | number | undefined }

const at = (value: unknown, path: Path): unknown => path.reduce<unknown>((inner, step) => inner && typeof inner === "object" && Object.hasOwn(inner, step) ? (inner as Record<string, unknown>)[step] : undefined, value);
const ISO = /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:?\d\d)$/;
const timeOf = (value: unknown): number => typeof value === "string" && ISO.test(value) ? Date.parse(value) : NaN;
const json = (text: unknown): unknown => { try { return typeof text === "string" ? JSON.parse(text) : undefined; } catch { return undefined; } };

/** What a tool answered, where `path` gives what is looked for: its structured
 * answer, or its one text when that is JSON as a whole. Never words. */
export function answered<T>(answer: string, wanted: (value: unknown) => T | undefined): T {
  const result = json(answer) as { isError?: unknown; structuredContent?: unknown; content?: { type?: unknown; text?: unknown }[] } | undefined;
  if (result?.isError === true) throw new WatchProblem("error");
  const [only, more] = Array.isArray(result?.content) ? result.content : [];
  for (const value of [result?.structuredContent, more ? undefined : json(only?.text)]) {
    const found = value === undefined ? undefined : wanted(value);
    if (found !== undefined) return found;
  }
  throw new WatchProblem("changed");
}
export const wordAt = (path: Path) => (value: unknown): string | undefined => {
  const word = at(value, path);
  return typeof word === "string" && word ? word : typeof word === "number" ? String(word) : undefined;
};

function pageOf(row: ListRow, answer: string, number: number): Page {
  const { list, whole } = answered(answer, (value) => {
    const found = at(value, row.items);
    return Array.isArray(found) ? { list: found as unknown[], whole: value } : undefined;
  });
  const items = list.flatMap((raw): Item[] => {
    const names = row.name.map((path) => wordAt(path)(raw)), time = timeOf(at(raw, row.time)), says = row.only && at(raw, row.only.at);
    if (names.includes(undefined) || Number.isNaN(time) || (row.only && says === undefined)) return [];
    return [{ key: names.join("/"), at: time, counts: !row.only || says === row.only.is, raw }];
  });
  return {
    items, broken: list.length - items.length,
    next: "page" in row.next ? (list.length >= row.size ? number + 1 : undefined) : wordAt(row.next.named)(whole),
  };
}

function valueOf(kind: EventFieldKind, value: unknown): EventValue {
  if (value === undefined || value === null) return null;
  if (kind === "words" || kind === "people") return (Array.isArray(value) ? value : [value]).filter((one) => typeof one === "string");
  if (kind === "number") return typeof value === "number" ? value : null;
  if (kind === "yes-no") return typeof value === "boolean" ? value : null;
  if (kind === "time") return Number.isNaN(timeOf(value)) ? null : timeOf(value);
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/** Page after page, the newest first. */
class Pages {
  readonly items: Item[] = [];
  broken = 0;
  /** The time of the oldest item so far. */
  oldest = Infinity;
  /** There is nothing after what was read. */
  ended = false;
  first: Page | undefined;
  private next: string | number | undefined;
  private count = 0;
  private readonly row: ListRow;
  private readonly ask: () => Promise<AskPage>;
  private readonly args: Record<string, unknown>;
  constructor(row: ListRow, ask: () => Promise<AskPage>, args: Record<string, unknown>) {
    this.row = row;
    this.ask = ask;
    this.args = args;
  }
  /** Reads until an item is not newer than `down`, the list ends, or `most`
   * pages were read. Gives how many it read. */
  async read(most: number, down: number): Promise<number> {
    let read = 0;
    while (read < most && !this.ended && (!this.count || this.oldest > down)) {
      const { next } = this.row, ask = await this.ask();
      const page = pageOf(this.row, await ask({ ...this.args, ...(this.next === undefined ? {} : { ["page" in next ? next.page : next.cursor]: this.next }) }), ++this.count);
      read++;
      this.first ??= page;
      this.items.push(...page.items);
      this.broken += page.broken;
      for (const item of page.items) this.oldest = Math.min(this.oldest, item.at);
      this.next = page.next;
      this.ended = page.next === undefined;
    }
    return read;
  }
  /** Items came, and not one of them can be read. */
  get unreadable(): boolean { return this.broken > 0 && !this.items.length; }
}

/** Routines that look at one list ask the same question this way. */
const common = (time: number) => Math.floor(time / GRID) * GRID;
const iso = (time: number) => new Date(time).toISOString();

/** The questions to one list at one moment. */
class List {
  readonly row: ListRow;
  readonly now: number;
  private readonly settings: Record<string, unknown>;
  private readonly ask: () => Promise<AskPage>;
  constructor(row: ListRow, settings: Readonly<Record<string, unknown>>, ask: () => Promise<AskPage>, now: number) {
    this.row = row;
    this.now = now;
    this.ask = ask;
    this.settings = { ...row.fixed, ...Object.fromEntries(row.settings.flatMap(({ key }) => settings[key] === undefined ? [] : [[key, settings[key]]])) };
  }
  /** Nothing older is asked for: some services refuse the whole question then.
   * An hour less, since this computer's clock may be behind. */
  get reach(): number { return this.row.reachDays === undefined ? -Infinity : common(this.now - this.row.reachDays * DAY + HOUR) + GRID; }
  private since(from: number): number { return Math.max(common(from), this.reach); }
  /** `to` is asked for too. Many services leave out the end they are given. */
  pages(from: number, to?: number): Pages {
    const { kind, from: since, to: until } = this.row;
    if (kind !== "range") return new Pages(this.row, this.ask, this.settings);
    return new Pages(this.row, this.ask, { ...this.settings, [since!]: iso(this.since(from)), ...(to === undefined ? {} : { [until!]: iso(to + (to % 1_000 ? 1 : 1_000)) }) });
  }
  /** Whether a stretch with this newest end can be asked for at all. */
  within(from: number, to: number): boolean { return to > this.since(from); }
  /** The newest time that can be believed, and not later than now: an item
   * dated ahead must not hide what comes after it. */
  newest(items: readonly Item[], otherwise: number): number {
    return items.reduce((newest, item) => item.at > this.now + DAY ? newest : Math.max(newest, Math.min(item.at, this.now)), otherwise);
  }
  events(items: readonly Item[], from: number): FoundEvent[] {
    const found = new Map<string, FoundEvent>();
    for (const { key, at: time, counts, raw } of items) {
      if (!counts || time < from || found.has(key)) continue;
      found.set(key, { key, at: time, fields: Object.fromEntries(this.row.fields.map((field) => [field.key, valueOf(field.kind, at(raw, field.at))])) });
    }
    return [...found.values()];
  }
  raws(items: readonly Item[]): Map<string, unknown> { return new Map(items.map(({ key, raw }) => [key, raw])); }
}

/** The part that is left after a cut, not older than what may still start
 * something. `more`: some of it is given up. */
function stretch(from: number, to: number, now: number): { open?: { from: number; to: number }; more: boolean } {
  const oldest = now - EVENT_MAX_AGE_MS;
  return { ...(to > oldest ? { open: { from: Math.max(from, oldest), to } } : {}), more: from < oldest };
}

export interface Read {
  look: Look;
  mark: Mark;
  /** What each event was read from. */
  raws: Map<string, unknown>;
  /** It holds something that was not there at the look before. */
  news: boolean;
}
/** Waits for an answer only so long that what was read by then can still be
 * kept, and throws a WatchProblem after that. `older`: it is about what is not
 * new, which is left out while the app is slow. */
export type InTime = (reading: () => Promise<number>, older: boolean) => Promise<number>;

/** The first look: what is there now, and what came since the routine went on.
 * It holds the row against two answers of the app as well. */
export async function readFirst(row: ListRow, settings: Readonly<Record<string, unknown>>, ask: () => Promise<AskPage>, now: number, since: number, clock: () => number): Promise<Read> {
  const list = new List(row, settings, ask, now), all = row.kind === "whole" || row.allAtFirst === true;
  const from = Math.max(Math.min(now - DAY, since), list.reach);
  const pages = list.pages(from), again = list.pages(from);
  await pages.read(MOST_PAGES, all ? -Infinity : from);
  // Where every item counts, all is read twice and taken together: while pages
  // are read, one can move out of those that are still to come.
  await again.read(row.allAtFirst ? MOST_PAGES : 1, -Infinity);
  hold(row, pages.first!, again.first!);
  if (pages.broken || again.broken) throw new WatchProblem("changed");
  if (all && !(pages.ended && (again.ended || !row.allAtFirst))) throw new WatchProblem("unavailable");
  const items = row.allAtFirst ? [...pages.items, ...again.items] : pages.items;
  const mark: Mark = { T: list.newest(items, now - DAY), at: clock(), floor: all ? 0 : pages.ended && row.kind === "newest" ? 0 : from };
  let more = false;
  if (!pages.ended && pages.oldest > from) {
    mark.floor = pages.oldest;
    if (pages.oldest > since) {
      const left = row.kind === "range" ? stretch(since, pages.oldest, now) : { more: true };
      ({ more } = left);
      if (left.open) Object.assign(mark, { open: left.open, floor: left.open.from });
    }
  }
  const events = list.events(items, mark.floor);
  return { look: { events, ...(more ? { more } : {}) }, mark, raws: list.raws(items), news: events.length > 0 };
}
/** The same names in both answers, none twice, and the newest first: without
 * that nothing can be told apart, and the row is not true for this app now. */
function hold(row: ListRow, { items, broken }: Page, second: Page): void {
  const names = new Set(items.map(({ key }) => key)), both = second.items.filter(({ key }) => names.has(key)).length;
  const inOrder = row.kind === "whole" || items.every((item, n) => !n || item.at <= items[n - 1]!.at);
  if (broken || second.broken || names.size < items.length || !inOrder || both * 2 < Math.min(items.length, second.items.length)) throw new WatchProblem("changed");
}

/** What a start would have seen in the last day. */
export async function readLately(row: ListRow, settings: Readonly<Record<string, unknown>>, ask: () => Promise<AskPage>, now: number): Promise<Read> {
  const { look, mark, raws, news } = await readFirst(row, settings, ask, now, now, () => now);
  return { look: { events: look.events.filter((event) => event.at >= now - DAY), ...(mark.floor > now - DAY ? { more: true } : {}) }, mark, raws, news };
}

/** A later look, in three parts: what is new, the stretch that is still open,
 * and once an hour the day before, for what comes in late. What goes wrong
 * takes nothing from what was read by then, as long as the rest can still be
 * asked for. */
export async function readNext(row: ListRow, settings: Readonly<Record<string, unknown>>, ask: () => Promise<AskPage>, now: number, before: Mark, clock: () => number, inTime: InTime, account: () => Promise<void>): Promise<Read> {
  const list = new List(row, settings, ask, now), { T, floor } = before, last = Math.min(before.at, now);
  const whole = row.kind === "whole", canAskBack = row.kind === "range";
  let { open } = before, more = row.reachDays !== undefined && last < now - row.reachDays * DAY, trouble: WatchProblem | undefined;
  const fresh = list.pages(T - CLOCK_SLACK_MS), items = fresh.items;
  let left = MOST_PAGES;
  const failed = (error: unknown) => {
    if (!(error instanceof WatchProblem)) throw error;
    trouble = error;
  };
  try { left -= await inTime(() => fresh.read(MOST_PAGES, whole ? -Infinity : T), false); }
  catch (error) {
    if (!canAskBack || !fresh.items.length) throw error;
    failed(error);
  }
  if (fresh.unreadable) throw new WatchProblem("changed");
  more ||= fresh.broken > 0;
  const mark: Mark = { T: list.newest(items, T), at: now, floor };
  if (!fresh.ended && (whole || fresh.oldest > T)) {
    if (canAskBack) {
      const rest = stretch(open?.from ?? Math.max(T - CLOCK_SLACK_MS, last - HOUR), fresh.oldest, now);
      ({ open } = rest);
      more ||= rest.more;
    } else more = true;
  } else if (open && open.to < now - EVENT_MAX_AGE_MS) {
    open = undefined;
    more = true;
  }
  let news = items.some((item) => item.at > T);
  const day = row.allAtFirst ? -Infinity : Math.max(last - DAY, floor);
  const back = !whole && T > day && Math.floor(before.at / HOUR) !== Math.floor(now / HOUR);
  // Before anything else can go wrong: without it nothing can be kept.
  if (news || open || back) await account();
  try {
    if (open && left && !trouble) {
      const older = list.pages(open.from, open.to);
      if (list.within(open.from, open.to)) {
        try { left -= await inTime(() => older.read(left, open!.from), true); }
        catch (error) { failed(error); }
      } else older.ended = true;
      if (older.unreadable) throw new WatchProblem("changed");
      items.push(...older.items);
      news ||= older.items.length > 0;
      more ||= older.broken > 0;
      if (older.ended || older.oldest <= open.from) open = undefined;
      else if (older.oldest < open.to) open = { ...open, to: older.oldest };
      else if (!trouble) {
        // More at one and the same time than one look reads: on below it.
        more = true;
        open = { ...open, to: open.to - 1 };
      }
    }
    if (left && !trouble && back) {
      // A list that cannot be asked for a stretch is read on from where it is.
      const older = canAskBack ? list.pages(day, T) : fresh;
      try { if (!canAskBack || list.within(day, T)) await inTime(() => older.read(left, day), true); }
      finally { if (canAskBack) items.push(...older.items); }
    }
  } catch (error) { failed(error); }
  if (open) mark.open = open;
  mark.at = clock();
  return { look: { events: list.events(items, floor), ...(more ? { more } : {}), ...(trouble ? { trouble } : {}) }, mark, raws: list.raws(items), news };
}

export function readMark(bookmark: string | undefined, now: number): Mark {
  const kept = json(bookmark) as Partial<Mark> | undefined, whole = [kept?.T, kept?.at, kept?.floor, kept?.open?.from ?? 0, kept?.open?.to ?? 0].every(Number.isFinite);
  return whole ? kept as Mark : { T: now - DAY, at: now - DAY, floor: now - DAY };
}
