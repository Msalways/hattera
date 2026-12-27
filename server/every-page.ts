// Reads a list that a service sends in pages, to its end. The service decides
// when that is, so what it may cost is bounded here: time, entries, and pages
// that bring nothing.

export interface Page<T> {
  items?: T[];
  next_cursor?: string | null;
}

/** Pages in a row whose entries were all sent before. */
const MAX_REPEATED_PAGES = 5;
/** Pages in a row without a new entry, the empty ones among them: a service
 * that filters after it cuts its pages may send some before the first entry. */
const MAX_PAGES_WITHOUT_NEWS = 100;
/** Far more than a person can connect. */
export const MAX_ENTRIES = 20_000;
const MAX_MS = 60_000;

/** `lasting`: the same request ends the same way until something changes at the service. */
const givenUp = (message: string, lasting: boolean) => Object.assign(new Error(message), { status: 502, lasting });

/** Every entry, once each. `keyOf` says which entry it is, whatever else in it
 * changed between two pages; the one sent last counts. Ends when the service
 * names no further page, or one that it named before. */
export async function everyPage<T>(
  read: (cursor: string | undefined) => Promise<Page<T>>,
  keyOf: (item: T) => string,
  now: () => number = Date.now,
): Promise<T[]> {
  const entries = new Map<string, T>();
  const seenCursors = new Set<string>();
  const until = now() + MAX_MS;
  let cursor: string | undefined;
  let repeated = 0;
  let withoutNews = 0;
  for (;;) {
    const page = await read(cursor);
    const items = page.items ?? [];
    const before = entries.size;
    for (const item of items) entries.set(keyOf(item), item);
    const next = page.next_cursor || undefined;
    if (!next || seenCursors.has(next)) return [...entries.values()];
    if (entries.size > before) repeated = withoutNews = 0;
    else {
      withoutNews += 1;
      if (items.length) repeated += 1;
    }
    if (repeated >= MAX_REPEATED_PAGES) throw givenUp("The service keeps sending the same page of its list.", true);
    if (withoutNews >= MAX_PAGES_WITHOUT_NEWS) throw givenUp("The service keeps sending empty pages of its list.", true);
    if (entries.size > MAX_ENTRIES) throw givenUp("The service sent a longer list than Hattera reads.", true);
    if (now() >= until) throw givenUp("The service did not send its whole list in time.", false);
    seenCursors.add(next);
    cursor = next;
  }
}
