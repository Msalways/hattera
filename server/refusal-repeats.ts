// Refusals a bot repeats. Each one is a decision row, and a loop of them
// would push every other row out of view. So the first few of a kind in a
// short time are written one by one, and the rest of that kind as one row
// that says how many. A kind seen for the first time always gets its row.
import type { DecisionRow } from "./decision-log.ts";

type Row = Omit<DecisionRow, "at">;

export const REFUSALS_WRITTEN = 3;
export const REFUSAL_WINDOW_MS = 60_000;

export class RefusalRepeats {
  private readonly write: (row: Row) => void;
  private readonly open = new Map<string, { count: number; last: Row; timer: NodeJS.Timeout }>();

  constructor(write: (row: Row) => void) {
    this.write = write;
  }

  /** Record one refusal. Two are the same kind when the bot, rule, tool (or
   * method) and reason all are. `detail` tells apart what those do not show
   * in full, such as the arguments of a send. */
  record(row: Row, detail = ""): void {
    const key = JSON.stringify([row.botId, row.source, row.rule, row.tool, row.summary, detail]);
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
    if (more > 0) this.write({ ...seen.last, summary: `${more} more refused within a minute${seen.last.summary ? `: ${seen.last.summary}` : ""}` });
  }
}
