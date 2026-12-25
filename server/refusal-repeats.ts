// Refusals a bot repeats. Each one is a decision row, and a loop of them
// would push every other row out of view, so the first few in a short time
// are written one by one and the rest as one row that says how many.
import type { DecisionRow } from "./decision-log.ts";

type Row = Omit<DecisionRow, "at">;

export const REFUSALS_WRITTEN = 3;
export const REFUSAL_WINDOW_MS = 60_000;
/** Different refusals one bot may have written one by one in that time. Past
 * it they are counted together, so invented names cannot fill the log. */
export const REFUSAL_KINDS = 20;

export class RefusalRepeats {
  private readonly write: (row: Row) => void;
  private readonly open = new Map<string, { count: number; last: Row; timer: NodeJS.Timeout }>();

  constructor(write: (row: Row) => void) {
    this.write = write;
  }

  /** Record one refusal. `same` names what makes two of a bot's refusals the
   * same one: the tool, or the reason when the tool says nothing. */
  record(row: Row, same: string | undefined): void {
    const bot = `${JSON.stringify(row.botId ?? "")}:`;
    let key = bot + JSON.stringify([row.source, row.rule, same]);
    if (!this.open.has(key) && [...this.open.keys()].filter((open) => open.startsWith(bot)).length >= REFUSAL_KINDS) key = bot;
    const seen = this.open.get(key);
    if (seen) {
      seen.count += 1;
      seen.last = row;
      if (seen.count > REFUSALS_WRITTEN) return;
    } else {
      const timer = setTimeout(() => this.close(key), REFUSAL_WINDOW_MS);
      timer.unref();
      this.open.set(key, { count: 1, last: row, timer });
    }
    this.write(row);
  }

  /** Write what is still only counted; the server is stopping. */
  flush(): void {
    for (const key of this.open.keys()) this.close(key);
  }

  private close(key: string): void {
    const seen = this.open.get(key);
    if (!seen) return;
    clearTimeout(seen.timer);
    this.open.delete(key);
    const more = seen.count - REFUSALS_WRITTEN;
    if (more <= 0) return;
    const mixed = key.endsWith(":");
    this.write({ ...seen.last, summary: `${more} more refused within a minute${mixed ? ", of several kinds" : seen.last.summary ? `: ${seen.last.summary}` : ""}` });
  }
}
