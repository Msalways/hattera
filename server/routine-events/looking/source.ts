// Apps that Hattera looks into itself every few minutes, over the connections
// the person has. Which lists it can read is data (rows.ts); how a list is
// read is the same for all (read.ts). Here is what looks have in common: one
// answer for all that ask the same, and a connection that is left alone when
// its app asks for that.
import { LOOK_MINUTES, type AppStart, type OfferedStart } from "../../../shared/routine-starts.ts";
import type { AskApp, ConnectionGateway } from "../../connections/gateway.ts";
import { ConnectionCallError, NotLooked } from "../../connections/types.ts";
import type { McpServerSpec } from "../../contracts.ts";
import { type EventSource, type Look, type Watch, WatchProblem } from "../source.ts";
import { answered, type AskPage, type InTime, type Read, readFirst, readLately, readMark, readNext, wordAt } from "./read.ts";
import { LIST_ROWS, type ListRow } from "./rows.ts";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** Looks at one list are due together, so an answer is not used for longer. */
const SHARED_MS = MINUTE;
const LONGEST_WAIT_MS = 24 * HOUR;
/** What a later look may wait for its lists. The rest of its minute (trouble.ts)
 * is for the account, and for keeping what was read. */
const MOST_MS = 40_000;

export interface LookingOptions {
  look: ConnectionGateway["look"];
  /** The connections that are on and allowed now, by name. */
  servers: () => Readonly<Record<string, McpServerSpec>>;
  rows?: readonly ListRow[];
  now?: () => number;
  mostMs?: number;
}

const hostOf = (server: McpServerSpec | undefined): string | undefined => {
  try { return server && "url" in server ? new URL(server.url).host : undefined; }
  catch { return undefined; }
};
type Line = { ask: AskApp; brought: () => void };

export class LookingSource implements EventSource {
  readonly id = "connection";
  private readonly options: LookingOptions;
  private readonly rows: readonly ListRow[];
  private readonly now: () => number;
  private readonly answers = new Map<string, { asked: number; answer: Promise<string> }>();
  /** Connections whose app asked for fewer questions. */
  private readonly waiting = new Map<string, { until: number; times: number }>();
  /** Connections that gave no answer in time just now, so that not each
   * routine there waits for it: to nothing at all, or only to what is older. */
  private readonly silent = new Map<string, { until: number; wholly: boolean }>();
  /** Who the account of a connection was when it was last asked. */
  private readonly accounts = new Map<string, string>();

  constructor(options: LookingOptions) {
    this.options = options;
    this.rows = options.rows ?? LIST_ROWS;
    this.now = options.now ?? Date.now;
  }

  async starts(): Promise<OfferedStart[]> {
    return Object.entries(this.options.servers()).flatMap(([name, server]) => this.rows.filter(({ host }) => host === hostOf(server)).map((row) => ({
      app: row.app, appName: row.appName, connection: `${this.id}:${name}`, ...(name.toLowerCase() === row.appName.toLowerCase() ? {} : { account: name }),
      start: row.start, words: row.words, settings: [...row.settings], looks: true,
      fields: row.fields.map(({ key, words, kind, identifier }) => ({ key, words, kind, ...(identifier ? { identifier } : {}) })),
    })));
  }
  arrives(): boolean { return false; }
  /** Known without asking: it is off, gone or not allowed, or its name is
   * another app's now. */
  health({ start }: Watch): "gone" | null { return this.place(start) ? null : "gone"; }
  async stop(): Promise<void> { /* Nothing was set up there. */ }

  begin(watch: Watch, signal: AbortSignal): Promise<Look> {
    const now = this.now();
    return this.read(watch.start, signal, Infinity, (row, settings, ask) => readFirst(row, settings, ask, now, watch.since ?? now, this.now));
  }
  catchUp(watch: Watch, bookmark: string | undefined, signal: AbortSignal): Promise<Look> {
    const now = this.now(), mark = readMark(bookmark, now);
    return this.read(watch.start, signal, mark.at, (row, settings, ask, account) => readNext(row, settings, ask, now, mark, this.now, this.inTime(watch.start), account));
  }
  async past(start: AppStart, signal: AbortSignal): Promise<Look> {
    const { events, more } = await this.read(start, signal, Infinity, (row, settings, ask) => readLately(row, settings, ask, this.now()));
    return { events, ...(more ? { more } : {}) };
  }

  /** `after`: an answer that was asked for earlier says nothing to this look. */
  private async read(start: AppStart, signal: AbortSignal, after: number, look: (row: ListRow, settings: Record<string, unknown>, ask: () => Promise<AskPage>, account: () => Promise<void>) => Promise<Read>): Promise<Look> {
    const place = this.place(start);
    if (!place) throw new WatchProblem("gone");
    const { connection, server, row } = place;
    return this.talk(connection, row.tool, signal, async (line) => {
      const name = JSON.stringify([connection, server, row.own?.tool]);
      // Another sign-in may have come since, so it is asked when it matters.
      const account = async () => {
        if (row.own) this.accounts.set(name, answered(await this.shared(name, after, () => this.talk(connection, row.own!.tool, signal, (other) => this.ask(connection, other, {}))), wordAt(row.own.me)));
      };
      const { look: found, mark, raws, news } = await look(row, start.settings ?? {}, async () => (args) => this.shared(JSON.stringify([connection, server, row.tool, args]), after, () => this.ask(connection, line, args)), account);
      if (row.own) {
        if (after === Infinity || !this.accounts.has(name)) await account();
        const me = this.accounts.get(name);
        for (const event of found.events) if (wordAt(row.own.by)(raws.get(event.key)) === me) event.own = true;
      }
      if (news) (await line(false))?.brought();
      return { ...found, bookmark: JSON.stringify(mark) };
    });
  }

  /** Where a start looks now. Another app may have got the connection's name. */
  private place(start: AppStart): { connection: string; server: McpServerSpec; row: ListRow } | null {
    const connection = start.connection?.slice(this.id.length + 1) ?? "", servers = this.options.servers();
    const server = Object.hasOwn(servers, connection) ? servers[connection] : undefined, row = this.rows.find((one) => one.app === start.app && one.start === start.start);
    return server && row && row.host === hostOf(server) ? { connection, server, row } : null;
  }

  private inTime(start: AppStart): InTime {
    const connection = this.place(start)?.connection ?? "", end = performance.now() + (this.options.mostMs ?? MOST_MS);
    let read = false;
    return async (reading, older) => {
      if (older) this.mayWait(connection, false);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const over = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.silent.set(connection, { until: this.now() + SHARED_MS, wholly: !read });
          reject(new WatchProblem("unreachable"));
        }, Math.max(0, end - performance.now()));
      });
      try { return await Promise.race([reading(), over]); }
      finally {
        read = true;
        clearTimeout(timer);
      }
    };
  }
  private mayWait(connection: string, wholly: boolean): void {
    const silent = this.silent.get(connection), left = silent && (silent.wholly || !wholly) ? silent.until - this.now() : 0;
    if (left > 0 && left <= SHARED_MS) throw new WatchProblem("unreachable");
  }

  /** One answer for all looks that ask the same at that time. */
  private shared(question: string, after: number, ask: () => Promise<string>): Promise<string> {
    const now = this.now();
    for (const [key, { asked }] of this.answers) if (now - asked >= SHARED_MS || asked > now) this.answers.delete(key);
    const known = this.answers.get(question);
    if (known && known.asked >= after) return known.answer;
    const answer = ask();
    answer.catch(() => {});
    this.answers.set(question, { asked: now, answer });
    return answer;
  }

  /** The app is only called on when there is something to ask it. */
  private async talk<T>(connection: string, tool: string, signal: AbortSignal, work: (line: (open?: boolean) => Promise<Line | undefined>) => Promise<T>): Promise<T> {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    let opened: Promise<Line> | undefined, there: Line | undefined, closed: Promise<unknown> = Promise.resolve();
    const line = async (open = true) => {
      if (!open) return there;
      this.mayAsk(connection);
      return opened ??= new Promise<Line>((ready, failed) => {
        closed = this.options.look(connection, tool, signal, async (ask, brought) => {
          // What an app says no to is told by the look as a whole: it knows
          // whether the connection went, or its sign-in.
          let refused!: (error: unknown) => void;
          const refusal = new Promise<never>((_, reject) => { refused = reject; });
          there = { brought, ask: async (args) => {
            try { return await ask(args); }
            catch (error) {
              refused(error);
              await closed;
              throw error;
            }
          } };
          ready(there);
          await Promise.race([ended, refusal]);
        });
        closed.catch(failed);
      });
    };
    // Not waited for: an app that does not even open would hold up the rest.
    try { return await work(line); }
    finally { end(); }
  }

  private async ask(connection: string, line: (open?: boolean) => Promise<Line | undefined>, args: Record<string, unknown>): Promise<string> {
    try {
      const answer = await (await line())!.ask(args);
      // One that was asked before a refusal does not end the wait.
      if ((this.waiting.get(connection)?.until ?? 0) <= this.now()) this.waiting.delete(connection);
      return answer;
    } catch (error) { throw this.problem(connection, error); }
  }
  private mayAsk(connection: string): void {
    this.mayWait(connection, true);
    const wait = this.waiting.get(connection), left = wait ? wait.until - this.now() : 0;
    if (left > 0 && left <= LONGEST_WAIT_MS) throw new WatchProblem("busy", left);
  }
  private problem(connection: string, error: unknown): unknown {
    if (error instanceof NotLooked) return new WatchProblem(error.why);
    if (!(error instanceof ConnectionCallError)) return error;
    if (error.status === 429) {
      // Several that were asked at one moment are refused once.
      const now = this.now(), before = this.waiting.get(connection), times = before && before.until > now ? before.times : (before?.times ?? 0) + 1;
      const rest = Math.min(error.retryAfterMs ?? Math.min(LOOK_MINUTES.usual * MINUTE * 2 ** (times - 1), HOUR), LONGEST_WAIT_MS);
      const until = Math.max(now + rest, times === before?.times ? before.until : 0);
      this.waiting.set(connection, { until, times });
      return new WatchProblem("busy", until - now);
    }
    if (error.kind === "credentials") return new WatchProblem("signed-out");
    return new WatchProblem(error.status === 403 ? "refused" : error.kind === "rpc" ? "error" : "unreachable", error.retryAfterMs);
  }
}
