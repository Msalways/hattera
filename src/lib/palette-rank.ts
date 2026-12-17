/** Ranking for the command palette's name lists (bots, rooms).
 *
 * A prefix match is almost always what a few typed letters mean, so those
 * rows outrank plain substring matches. Within each tier the input order is
 * preserved — the caller's list already encodes a meaningful order (pinned
 * first, recency, …) and re-sorting it here would fight that. */
export function rankByName<T extends { name: string }>(items: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  // empty query = switcher mode: everything, untouched
  if (!q) return [...items];
  const prefix: T[] = [];
  const substring: T[] = [];
  for (const item of items) {
    const name = item.name.toLowerCase();
    if (name.startsWith(q)) prefix.push(item);
    else if (name.includes(q)) substring.push(item);
  }
  return [...prefix, ...substring];
}

/** The palette's routines (UI-54), only for a typed query: those whose name
 * or bot matches, ranked as names are; and every routine when the query is
 * part of the word for them ("rout", "routine"), so a person who does not
 * remember a routine's name finds it by what it is. */
export function rankRoutines<T extends { name: string; botId: string }>(
  routines: readonly T[],
  query: string,
  context: { botName: (botId: string) => string | undefined; word: string },
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const named = rankByName(routines, q);
  const byBot = routines.filter((routine) => !named.includes(routine) && (context.botName(routine.botId) ?? "").toLowerCase().includes(q));
  const all = context.word.toLowerCase().includes(q) || q.includes(context.word.toLowerCase())
    ? routines.filter((routine) => !named.includes(routine) && !byBot.includes(routine))
    : [];
  return [...named, ...byBot, ...all];
}
