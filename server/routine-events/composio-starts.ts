// Starts from an app that is connected through the person's own Composio
// project: what Composio calls triggers.
//
// Only with their own project key. The key of Hattera's managed service is one
// for everybody, and the line tells what happens in a whole project, so with
// that service nothing here is offered and no line is opened.
//
// Also in one's own project there can be other people. An event is kept only
// when the user and the connected account it names are those of the watch it
// is for. Anything else, and anything that does not name both, goes no further
// than `heard`: it is not stored, and nothing of it is logged.
import { createHash } from "node:crypto";

import { z } from "zod";

import { readEventValue, type EventFieldKind, type EventFields } from "../../shared/routine-conditions.ts";
import type { AppStart, OfferedField, OfferedSetting, OfferedStart, StartSetting, WatchTrouble } from "../../shared/routine-starts.ts";
import { keyedFetch } from "../keyed-fetch.ts";
import { ComposioLine, type LineSocket } from "./composio-line.ts";
import { WatchProblem, type EventSource, type FoundEvent, type Look, type SourceListener, type Watch } from "./source.ts";

const SOURCE = "composio";
const MAX_PAGES = 20, CHECK_MS = 30 * 60_000, CHECK_AGAIN_MS = 5 * 60_000, CLOCK_SLACK_MS = 5 * 60_000;
/** Everything watched is caught up on at most this often because of the line. */
const BACK_MS = 5 * 60_000;
/** For how long a message that cannot be used is a reason to say so. */
const ODD_MS = 24 * 60 * 60_000;
/** One that does not even say what it is about may be for anybody. So many in
 * a row, with none between them that can be read, are no accident. */
const ODD_IN_A_ROW = 3;
/** The oldest form gives an event no name. The same contents once more within
 * this time are taken for the same event. */
const SAME_MS = 10 * 60_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The person's own project, and who they are in it. */
export interface OwnProject { apiKey: string; userId: string }
/** How to read with an ordinary reading tool what a start would have told.
 * `key` gives the same name to an item, told or read. */
export interface CatchUpBy {
  key(data: Record<string, unknown>): string | undefined;
  since(start: AppStart, at: number, signal: AbortSignal): Promise<FoundEvent[]>;
}
export interface ComposioStartsOptions {
  /** Null without an own key, or before anything was connected with it. */
  project(): OwnProject | null;
  /** Where its requests go, without a slash at the end: ".../api/v3.1". */
  base(): string;
  /** Without one for a start, what was told while the line was down is
   * missing, and the routine says that some may be. */
  catchUpBy?(start: AppStart): CatchUpBy | undefined;
  fetch?: typeof fetch;
  open?: (url: string) => LineSocket;
  now?: () => number;
}

const pageShape = z.object({ items: z.array(z.unknown()), next_cursor: z.string().nullish() });
const accountShape = z.object({ id: z.string().regex(ID), alias: z.string().nullish(), status: z.string(), user_id: z.string().nullish(), toolkit: z.object({ slug: z.string().min(1) }) });
const typeShape = z.object({
  slug: z.string().regex(ID), name: z.string().nullish(), toolkit: z.object({ slug: z.string().min(1), name: z.string().nullish() }),
  config: z.unknown(), payload: z.unknown(),
});
const oldest = z.object({
  appName: z.string(), payload: z.record(z.string(), z.unknown()),
  metadata: z.object({ nanoId: z.string().min(1), connection: z.object({ connectedAccountNanoId: z.string().min(1), clientUniqueUserId: z.string().min(1) }) }),
});
const instanceShape = z.object({ id: z.string(), disabled_at: z.string().nullish(), trigger_config: z.record(z.string(), z.unknown()).nullish() });
const madeShape = z.object({ trigger_id: z.string().regex(ID) });
const newer = z.object({
  id: z.string().min(1), type: z.literal("composio.trigger.message"), timestamp: z.string(), data: z.record(z.string(), z.unknown()),
  metadata: z.object({ trigger_id: z.string(), connected_account_id: z.string().min(1), user_id: z.string().min(1) }),
});
const older = z.object({
  log_id: z.string().min(1), timestamp: z.string(),
  data: z.object({ trigger_nano_id: z.string(), connection_nano_id: z.string().min(1), user_id: z.string().min(1) }).catchall(z.unknown()),
});

interface Heard { id?: string; trigger: string; account: string; user: string; at?: string; data: Record<string, unknown> }
/** One event, in any of the three forms that name its user and its account, else
 * null. Which form a project gets is set over there. */
function readHeard(message: unknown): Heard | null {
  const one = newer.safeParse(message);
  if (one.success) {
    const { id, timestamp: at, data, metadata } = one.data;
    return { id, at, data, trigger: metadata.trigger_id, account: metadata.connected_account_id, user: metadata.user_id };
  }
  const two = older.safeParse(message);
  if (!two.success) {
    const three = oldest.safeParse(message);
    if (!three.success) return null;
    const { payload: data, metadata: { nanoId: trigger, connection } } = three.data;
    return { data, trigger, account: connection.connectedAccountNanoId, user: connection.clientUniqueUserId };
  }
  const { trigger_nano_id: trigger, connection_nano_id: account, user_id: user, connection_id: _c, trigger_id: _t, ...data } = two.data.data;
  return { id: two.data.log_id, at: two.data.timestamp, trigger, account, user, data };
}

/** Which trigger a message is about that names no user or no account, "" when
 * it does not say, and null when it is not about a trigger at all, or names
 * someone else. */
function oddAbout(message: unknown, isMine: (user: string) => boolean): string | null {
  if (!isObject(message) || (typeof message.type === "string" && message.type.startsWith("composio.") && message.type !== "composio.trigger.message")) return null;
  const { metadata, data } = message, connection = isObject(metadata) && metadata.connection;
  const users = [message.user_id, isObject(metadata) && metadata.user_id, isObject(data) && data.user_id, isObject(connection) && connection.clientUniqueUserId];
  if (users.some((user) => typeof user === "string" && user !== "" && !isMine(user))) return null;
  const inside = [isObject(metadata) && (metadata.trigger_id ?? metadata.nanoId), isObject(data) && data.trigger_nano_id, message.trigger_id];
  return inside.find((id): id is string => typeof id === "string" && id !== "") ?? "";
}

// ── What Composio says about a start, in the form of the screen ──────────────

type Described = Record<string, unknown>;
const isObject = (value: unknown): value is Described => typeof value === "object" && value !== null && !Array.isArray(value);
/** Both forms it describes things in: a JSON schema, or each name with its
 * own description. */
function described(raw: unknown): { key: string; is: Described; required: boolean }[] {
  if (!isObject(raw)) return [];
  const schema = isObject(raw.properties), needed = schema && Array.isArray(raw.required) ? raw.required : [];
  return Object.entries(schema ? raw.properties as Described : raw).flatMap(([key, is]) =>
    isObject(is) && key.length <= 200 ? [{ key, is, required: needed.includes(key) || is.required === true }] : []);
}
const short = (value: unknown, otherwise: string): string => {
  const text = typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").trim() : "";
  return (text || otherwise).slice(0, 120);
};
/** Its type, past an "or nothing". */
function typeOf(is: Described): Described {
  if (Array.isArray(is.type)) return { ...is, type: is.type.find((type) => type !== "null") };
  if (is.type !== undefined || !Array.isArray(is.anyOf)) return is;
  const some = is.anyOf.filter((one): one is Described => isObject(one) && one.type !== "null");
  return some.length === 1 ? { ...is, ...some[0] } : is;
}
const plainWords = (key: string) => key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
const titled = (key: string) => { const words = plainWords(key).toLowerCase(); return words.charAt(0).toUpperCase() + words.slice(1); };

function settingOf({ key, is, required }: ReturnType<typeof described>[number]): OfferedSetting | null {
  const type = typeOf(is), options = Array.isArray(type.enum) ? type.enum : type.options;
  const choices = Array.isArray(options) ? options.filter((one): one is string => typeof one === "string" && one !== "").map((value) => ({ value, words: short(value, value) })) : [];
  const words = short(is.title, titled(key));
  if (choices.length) return { key, words, kind: "text", required, choices };
  switch (type.type) {
    case "string": return { key, words, kind: "text", required };
    case "integer": case "number": return { key, words, kind: "number", required };
    case "boolean": return { key, words, kind: "yes-no", required };
    case "array": return isObject(type.items) && type.items.type === "string" ? { key, words, kind: "words", required } : null;
    default: return null;
  }
}
/** By its name: what names one thing is called its id or its number. A title
 * is not, and neither is a branch, which anybody can call what they like. */
const names = (key: string) => ["id", "number", "sha", "uuid"].includes(plainWords(key).toLowerCase().split(" ").at(-1)!);
function fieldOf({ key, is }: ReturnType<typeof described>[number]): OfferedField | null {
  const type = typeOf(is), words = short(is.title, titled(key));
  const kind = ((): EventFieldKind | null => {
    switch (type.type) {
      case "string": return type.format === "date-time" ? "time" : "text";
      case "integer": case "number": return "number";
      case "boolean": return "yes-no";
      case "array": return isObject(type.items) && type.items.type === "string" ? type.items.format === "email" ? "people" : "words" : null;
      default: return null;
    }
  })();
  return kind && { key, words, kind, ...(names(key) && (kind === "text" || kind === "number") ? { identifier: true as const } : {}) };
}

// ── The source ───────────────────────────────────────────────────────────────

/** `was`: what stood there before Hattera asked for it. One the person made
 * themself is left as it was found. */
type Kept = { trigger: string; was: "new" | "on" | "off"; at: number };
/** What stood there just before Hattera asked, kept in case it stops before
 * it knows the answer: each trigger of that start, and whether it was on. */
type Asked = { there: Record<string, boolean>; at: number };
/** After this long, what is there now says nothing about what was asked. */
const ASKED_MS = 60 * 60_000;
type Watched = Kept & { watch: Watch; account: string; project: string; trouble: WatchTrouble | null };
const keptShape = z.object({ trigger: z.string().regex(ID), was: z.enum(["new", "on", "off"]), at: z.number() });
const askedShape = z.object({ there: z.record(z.string(), z.boolean()), at: z.number() });
const settingsOf = ({ start }: Watch) => JSON.stringify(Object.entries(start.settings ?? {}).sort(([a], [b]) => a < b ? -1 : 1));
/** Whether a trigger over there was made with the settings of this watch.
 * What it adds by itself does not count. */
const asksFor = ({ start }: Watch, config: Record<string, unknown> | null | undefined): boolean => config != null
  && Object.entries(start.settings ?? {}).every(([key, value]) => JSON.stringify(config[key]) === JSON.stringify(value))
  && Object.keys(config).every((key) => config[key] == null || start.settings?.[key] !== undefined || config[key] === "" || config[key] === false);
const nameOf = ({ routineId, key }: Pick<Watch, "routineId" | "key">) => JSON.stringify([routineId, key]);
const accountOf = (start: AppStart) => start.connection?.startsWith(`${SOURCE}:`) ? start.connection.slice(SOURCE.length + 1) : "";

export class ComposioStarts implements EventSource {
  readonly id = SOURCE;
  private readonly options: ComposioStartsOptions;
  private readonly line: ComposioLine;
  private readonly watched = new Map<string, Watched>();
  private listener: SourceListener | null = null;
  /** The project the line is open for. */
  private openFor: string | null = null;
  /** How many are being set up: they need the line too. */
  private settingUp = 0;
  /** Ends what is under way when Hattera stands still. */
  private standing = new AbortController();
  private backAt = -Infinity;
  private backLater: NodeJS.Timeout | null = null;
  /** Messages that could not be used, by trigger, and when. */
  private readonly odd = new Map<string, { at: number; count: number }>();
  /** Asked for, and no answer came: what stood there before. */
  private readonly unanswered = new Map<string, Asked>();
  /** For each start of each account, asking and taking away wait for each
   * other. */
  private readonly turns = new Map<string, Promise<void>>();
  private checkedAt = 0;
  private fields = new Map<string, OfferedField[]>();

  constructor(options: ComposioStartsOptions) {
    this.options = options;
    this.line = new ComposioLine({
      credentials: (signal) => this.ask("GET", this.realtime("credentials"), signal),
      authorize: (channel, socketId, signal) => this.ask("POST", this.realtime("auth"), signal, { socket_id: socketId, channel_name: channel }),
      heard: (message) => this.heard(message),
      back: () => this.back(),
      ...(options.open ? { open: options.open } : {}),
    });
  }

  listen(listener: SourceListener): void { this.listener = listener; }
  arrives(): boolean { return true; }
  round(): void { this.project(); }
  close(): void {
    this.standing.abort();
    this.standing = new AbortController();
    if (this.backLater) clearTimeout(this.backLater);
    this.backLater = null;
    this.line.close();
  }

  /** The project in use. The line of another one, or of none, is closed. */
  private project(): OwnProject | null {
    const project = this.options.project();
    if (this.openFor !== null && (!project || projectOf(project) !== this.openFor)) {
      this.openFor = null;
      this.odd.clear();
      this.unanswered.clear();
      this.line.forget();
    }
    return project;
  }

  /** Something may have been missed. A line that keeps breaking does not make
   * every routine ask each time. */
  private back(): void {
    if (this.backLater) return;
    const tell = () => {
      this.backLater = null;
      this.backAt = this.now();
      this.listener?.interrupted();
    };
    const wait = this.backAt + BACK_MS - this.now();
    if (!(wait > 0)) return tell();
    this.backLater = setTimeout(tell, Math.min(wait, BACK_MS));
    this.backLater.unref?.();
  }

  async starts(signal: AbortSignal): Promise<OfferedStart[]> {
    const project = this.project();
    if (!project) return [];
    const accounts = (await this.accounts(project, signal)).filter(({ status }) => status === "ACTIVE");
    const apps = [...new Set(accounts.map(({ toolkit }) => toolkit.slug.toLowerCase()))];
    if (!apps.length) return [];
    const items = await this.types(apps, signal);
    return accounts.flatMap((account) => items.filter(({ toolkit }) => toolkit.slug.toLowerCase() === account.toolkit.slug.toLowerCase()).flatMap((type): OfferedStart[] => {
      const settings = described(type.config).map((one) => ({ one, setting: settingOf(one) }));
      // It asks for something the form cannot ask for.
      if (settings.some(({ one, setting }) => one.required && !setting)) return [];
      return [{
        app: account.toolkit.slug.toLowerCase(), appName: short(type.toolkit.name, titled(account.toolkit.slug)), connection: `${SOURCE}:${account.id}`,
        account: short(account.alias, account.id), start: type.slug, words: short(type.name?.replace(/\s+trigger$/i, ""), titled(type.slug)),
        settings: settings.flatMap(({ setting }) => setting ?? []), fields: this.fields.get(type.slug)!, looks: false,
      }];
    }));
  }

  private async types(apps: string[], signal: AbortSignal): Promise<z.infer<typeof typeShape>[]> {
    const { items } = await this.pages("/triggers_types", { toolkit_slugs: apps.join(","), toolkit_versions: "latest" }, typeShape, signal);
    for (const { slug, payload } of items) this.fields.set(slug, described(payload).flatMap((one) => fieldOf(one) ?? []));
    return items;
  }

  /** Nothing is told of what is there already: it says only what comes. */
  async begin(watch: Watch & { bookmark?: string }, signal: AbortSignal, note?: (bookmark: string) => void): Promise<Look> {
    const kept = await this.watchOn(watch, watch.bookmark, signal, note);
    return { events: [], bookmark: JSON.stringify(kept) };
  }

  async catchUp(watch: Watch, bookmark: string | undefined, signal: AbortSignal): Promise<Look> {
    const before = readKept(bookmark), from = this.now();
    const kept = await this.watchOn(watch, bookmark, signal);
    const by = this.options.catchUpBy?.(watch.start);
    if (!by) return { events: [], bookmark: JSON.stringify(kept), more: true };
    const events = await by.since(watch.start, (before?.at ?? from) - CLOCK_SLACK_MS, signal);
    return { events, bookmark: JSON.stringify({ ...kept, at: from }) };
  }

  health(watch: Watch): WatchTrouble | null {
    const project = this.project(), one = this.watched.get(nameOf(watch));
    if (!project) return "signed-out";
    if (!one || one.project !== projectOf(project)) return "unreachable";
    void this.check();
    return this.line.health() ?? one.trouble ?? (this.isOdd("", ODD_IN_A_ROW) || this.isOdd(one.trigger, 1) ? "changed" : null);
  }

  private isOdd(about: string, many: number): boolean {
    const odd = this.odd.get(about);
    return odd !== undefined && odd.count >= many && this.now() - odd.at < ODD_MS;
  }

  async stop(watch: Watch & { bookmark?: string }, signal: AbortSignal): Promise<void> {
    await this.inTurn(watch.start, () => this.takeAway(watch, signal));
  }
  private async takeAway(watch: Watch & { bookmark?: string }, signal: AbortSignal): Promise<void> {
    const one = this.watched.get(nameOf(watch));
    this.watched.delete(nameOf(watch));
    this.rest();
    const project = this.project();
    const kept = one ?? readKept(watch.bookmark), unknown = project && await this.undecided(watch, signal);
    if (unknown) await this.undo(unknown, one, project, signal);
    if (kept) await this.undo(kept, one, project, signal);
    this.unanswered.delete(nameOf(watch));
  }
  private async undo(kept: Pick<Kept, "trigger" | "was">, one: Watched | undefined, project: OwnProject | null, signal: AbortSignal): Promise<void> {
    if (kept.was === "on") return;
    // Another project now: this key cannot reach what the old one made.
    if (!project || (one && one.project !== projectOf(project))) return;
    const others = () => [...this.watched.values()].filter(({ trigger }) => trigger === kept.trigger);
    if (others().length) {
      for (const other of others()) other.was = kept.was;
      return;
    }
    const path = `/trigger_instances/manage/${encodeURIComponent(kept.trigger)}`;
    try { await (kept.was === "new" ? this.ask("DELETE", path, signal) : this.ask("PATCH", path, signal, { status: "disable" })); }
    catch (error) { if (!(error instanceof WatchProblem && error.why === "gone")) throw error; }
  }

  /** Hattera stopped, or heard no answer, between asking for a trigger and
   * knowing which it was: the one that has changed since then is it. When that
   * is not certain, it is left alone: the person can have made one since. */
  private async undecided(watch: Watch & { bookmark?: string }, signal: AbortSignal): Promise<Pick<Kept, "trigger" | "was"> | null> {
    const asked = this.askedBefore(watch, watch.bookmark), account = accountOf(watch.start);
    if (!asked || !ID.test(account)) return null;
    const now = await this.instances(watch.start, account, signal);
    const changed = now.items.filter(({ id, disabled_at }) => !disabled_at && asked.there[id] !== true);
    const [one] = changed;
    return now.all && one && changed.length === 1 && asksFor(watch, one.trigger_config) ? { trigger: one.id, was: Object.hasOwn(asked.there, one.id) ? "off" : "new" } : null;
  }
  private askedBefore(watch: Watch, bookmark: string | undefined): Asked | undefined {
    const asked = this.unanswered.get(nameOf(watch)) ?? readAsked(bookmark), ago = asked && this.now() - asked.at;
    return ago !== undefined && ago >= 0 && ago < ASKED_MS ? asked : undefined;
  }
  private async inTurn<T>(start: AppStart, work: () => Promise<T>): Promise<T> {
    const name = JSON.stringify([start.connection, start.start]), mine = (this.turns.get(name) ?? Promise.resolve()).then(work);
    const done = mine.then(() => {}, () => {});
    this.turns.set(name, done);
    try { return await mine; }
    finally { if (this.turns.get(name) === done) this.turns.delete(name); }
  }
  private instances(start: AppStart, account: string, signal: AbortSignal) {
    return this.pages("/trigger_instances/active", { connected_account_ids: account, trigger_names: start.start, show_disabled: "true" }, instanceShape, signal);
  }

  /** The line is open only while something is watched or being set up. */
  private rest(): void {
    if (!this.watched.size && !this.settingUp) this.line.close();
  }

  // ── Watching ───────────────────────────────────────────────────────────

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private async watchOn(watch: Watch, bookmark: string | undefined, asked: AbortSignal, note?: (bookmark: string) => void): Promise<Kept> {
    const signal = AbortSignal.any([asked, this.standing.signal]);
    this.settingUp++;
    try { return await this.setUp(watch, bookmark, signal, note); }
    finally {
      this.settingUp--;
      this.rest();
    }
  }
  private async setUp(watch: Watch, bookmark: string | undefined, signal: AbortSignal, note?: (bookmark: string) => void): Promise<Kept> {
    const goesOn = () => { if (signal.aborted) throw new WatchProblem("unreachable"); };
    const project = this.project(), account = accountOf(watch.start);
    if (!project) throw new WatchProblem("signed-out");
    if (!ID.test(account)) throw new WatchProblem("gone");
    const mine = projectOf(project);
    const connection = (await this.accounts(project, signal)).find(({ id }) => id === account);
    if (!connection) throw new WatchProblem("gone");
    if (connection.status !== "ACTIVE") throw new WatchProblem("signed-out");
    // Without its fields an event would seem to meet no condition.
    if (!this.fields.has(watch.start.start)) await this.types([connection.toolkit.slug.toLowerCase()], signal);
    if (!this.fields.has(watch.start.start)) throw new WatchProblem("gone");
    // First the line, so that nothing falls between the two.
    goesOn();
    if (this.project() && projectOf(this.project()!) !== mine) throw new WatchProblem("unreachable");
    this.openFor = mine;
    await this.line.ready();
    return this.inTurn(watch.start, () => this.askFor(watch, bookmark, { project, account, mine, goesOn }, signal, note));
  }
  private async askFor(watch: Watch, bookmark: string | undefined, { project, account, mine, goesOn }: { project: OwnProject; account: string; mine: string; goesOn: () => void },
    signal: AbortSignal, note?: (bookmark: string) => void): Promise<Kept> {
    goesOn();
    const name = nameOf(watch), known = this.watched.get(name) ?? readKept(bookmark), asked = this.askedBefore(watch, bookmark);
    const now = await this.instances(watch.start, account, signal);
    // What stood there before the first time it asked, if that got no answer.
    const there = asked?.there ?? Object.fromEntries(now.items.map(({ id, disabled_at }) => [id, !disabled_at]));
    const asking: Asked | null = asked ?? (now.all ? { there, at: this.now() } : null);
    if (!known && asking) note?.(JSON.stringify(asking));
    let answer: unknown;
    try {
      answer = await this.ask("POST", `/trigger_instances/${encodeURIComponent(watch.start.start)}/upsert`, signal, {
        user_id: project.userId, connected_account_id: account, trigger_config: watch.start.settings ?? {}, toolkit_versions: "latest",
      });
    } catch (error) {
      // Refused, so nothing was made: what comes to stand there is not ours.
      const lost = !(error instanceof WatchProblem) || error.why === "unreachable" || error.why === "changed";
      if (lost && asking) this.unanswered.set(name, asking);
      else if (!lost && !asked) {
        if (!known) note?.("");
      }
      throw error;
    }
    const made = madeShape.safeParse(answer);
    if (!made.success) throw new WatchProblem("changed");
    const trigger = made.data.trigger_id;
    goesOn();
    const same = [...this.watched.values()].find((one) => one.trigger === trigger);
    // One trigger for two that ask for different things would tell each of
    // them what is meant for the other.
    if (same && settingsOf(same.watch) !== settingsOf(watch)) {
      same.trouble = "gone";
      throw new WatchProblem("refused");
    }
    const was = same?.was ?? (known?.trigger === trigger ? known.was : Object.hasOwn(there, trigger) ? there[trigger] ? "on" : "off" : now.all ? "new" : "on");
    const kept: Kept = { trigger, was, at: known?.at ?? this.now() };
    this.unanswered.delete(name);
    this.watched.set(name, { ...kept, watch, account, project: mine, trouble: null });
    return kept;
  }

  /** Now and then, whether what is watched is still on over there: it is
   * turned off when a sign-in ends, and the line says nothing of that. */
  private async check(): Promise<void> {
    const now = this.now();
    if (now - this.checkedAt < CHECK_MS) return;
    const first = this.checkedAt === 0;
    this.checkedAt = now;
    if (first) return;
    const asked = [...this.watched.values()];
    try {
      for (const account of new Set(asked.map((one) => one.account))) {
        const { items, all } = await this.pages("/trigger_instances/active", { connected_account_ids: account }, instanceShape, AbortSignal.timeout(60_000));
        const on = new Set(items.filter(({ disabled_at }) => !disabled_at).map(({ id }) => id));
        if (all) for (const one of asked) if (one.account === account && !on.has(one.trigger)) one.trouble = "gone";
      }
    } catch { this.checkedAt = now - CHECK_MS + CHECK_AGAIN_MS; }
  }

  private heard(message: unknown): void {
    const event = readHeard(message), project = this.project();
    if (!project) return;
    if (!event) {
      // Nothing of it is kept, only that there was one that may have been theirs.
      const about = oddAbout(message, (user) => user === project.userId);
      if (about !== null && (about === "" || [...this.watched.values()].some(({ trigger }) => trigger === about))) this.odd.set(about, { at: this.now(), count: (this.odd.get(about)?.count ?? 0) + 1 });
      return;
    }
    this.odd.delete("");
    this.odd.delete(event.trigger);
    if (event.user !== project.userId) return;
    for (const one of this.watched.values()) {
      if (one.trigger !== event.trigger || one.account !== event.account || one.project !== projectOf(project)) continue;
      const at = Date.parse(event.at ?? ""), { start } = one.watch;
      const key = this.options.catchUpBy?.(start)?.key(event.data) ?? event.id
        ?? createHash("sha256").update(JSON.stringify([event.trigger, Math.floor(this.now() / SAME_MS), event.data])).digest("hex");
      this.listener?.arrived(one.watch, [{ key, at: Number.isFinite(at) ? Math.min(at, this.now()) : this.now(), fields: this.fieldsOf(start.start, event.data) }]);
    }
  }
  private fieldsOf(start: string, data: Record<string, unknown>): EventFields {
    return Object.fromEntries((this.fields.get(start) ?? []).flatMap(({ key, kind }) => {
      const value = Object.hasOwn(data, key) ? readEventValue(kind, data[key]) : undefined;
      return value === undefined ? [] : [[key, value]];
    }));
  }

  // ── Asking Composio ────────────────────────────────────────────────────

  private realtime(what: string): string { return `${new URL(this.options.base()).origin}/api/v3/internal/sdk/realtime/${what}`; }

  private async accounts(project: OwnProject, signal: AbortSignal): Promise<z.infer<typeof accountShape>[]> {
    const { items } = await this.pages("/connected_accounts", { user_ids: project.userId }, accountShape, signal);
    // It says itself whose they are, where it does.
    return items.filter(({ user_id }) => user_id == null || user_id === project.userId);
  }

  /** Everything on all pages. One that cannot be read is left out, and then
   * `all` says that this is not everything. */
  private async pages<T extends z.ZodType>(path: string, query: Record<string, string>, item: T, signal: AbortSignal): Promise<{ items: z.infer<T>[]; all: boolean }> {
    const items: z.infer<T>[] = [];
    let cursor: string | null | undefined, unread = false;
    for (let at = 0; at < MAX_PAGES; at++) {
      const read = pageShape.safeParse(await this.ask("GET", `${path}?${new URLSearchParams({ ...query, limit: "50", ...(cursor ? { cursor } : {}) })}`, signal));
      if (!read.success) throw new WatchProblem("changed");
      for (const raw of read.data.items) {
        const one = item.safeParse(raw);
        if (one.success) items.push(one.data);
        else unread = true;
      }
      const next = read.data.next_cursor;
      if (!next || next === cursor) return { items, all: !unread };
      cursor = next;
    }
    return { items, all: false };
  }

  /** One request with the person's key. What it answers when it refuses can
   * hold anything, so only its number is used. */
  private async ask(method: string, path: string, signal: AbortSignal, body?: Record<string, StartSetting | Record<string, StartSetting>>): Promise<unknown> {
    const project = this.project();
    if (!project) throw new WatchProblem("signed-out");
    let answer: Response;
    try {
      answer = await (this.options.fetch ?? keyedFetch)(path.startsWith("/") ? `${this.options.base()}${path}` : path, {
        method, signal, headers: { "x-api-key": project.apiKey, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch { throw new WatchProblem("unreachable"); }
    if (!answer.ok) {
      const { status } = answer, seconds = Number(answer.headers.get("retry-after"));
      await answer.body?.cancel().catch(() => {});
      if (status === 429) throw new WatchProblem("busy", Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined);
      throw new WatchProblem(status === 401 ? "signed-out" : status === 404 || status === 410 ? "gone" : status >= 500 || status === 408 ? "unreachable" : "refused");
    }
    if (answer.status === 204) return {};
    try { return await answer.json(); }
    catch { throw new WatchProblem(signal.aborted ? "unreachable" : "changed"); }
  }
}

/** To see that it is another project now, without a second copy of the key. */
const projectOf = ({ apiKey, userId }: OwnProject) => createHash("sha256").update(JSON.stringify([apiKey, userId])).digest("hex");
function readKept(bookmark: string | undefined): Kept | undefined {
  if (!bookmark) return undefined;
  try { return keptShape.parse(JSON.parse(bookmark)); } catch { return undefined; }
}
function readAsked(bookmark: string | undefined): Asked | undefined {
  if (!bookmark) return undefined;
  try { return askedShape.parse(JSON.parse(bookmark)); } catch { return undefined; }
}
