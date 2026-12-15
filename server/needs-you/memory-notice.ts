// Needs you for the owner's memory (knowledge K-15, design question 9): once
// a day while proposed facts, entity merges or conflicts wait for review,
// one "n memory items to review" item, linking to the review in Settings,
// General. None when nothing waits.
//
// The item's id names the day, so each day's notice is new to the owner,
// and a notice seen today stays seen as its count moves. It informs (not
// blocking): seen, it leaves until tomorrow. The count is all it carries.
// The runtime marks the source changed after a review answer or a delete,
// and on a timer, so a new day or a finished extraction job is seen too.
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";

export const MEMORY_SOURCE = "memory";

/** The local day of `at`, YYYY-MM-DD, and when it began. */
function localDay(at: number): { day: string; start: number } {
  const date = new Date(at);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, start };
}

/** Today's notice for `count` waiting items, or none. */
export function memoryNotice(count: number, now: number): NeedsYouOpen[] {
  if (count <= 0) return [];
  const { day, start } = localDay(now);
  return [{
    id: `${MEMORY_SOURCE}:memory_review:${day}`,
    kind: "memory_review",
    where: null,
    memory: { count },
    link: settingsPath("general", settingsSpot.knowledgeReview),
    createdAt: start,
    mode: "personal",
    blocking: false,
    durable: true,
  }];
}

export function createMemorySource(deps: {
  /** Items waiting for review, or null while knowledge is off. */
  count(): number | null;
  now?: () => number;
}): NeedsYouSource {
  return {
    name: MEMORY_SOURCE,
    items() {
      const count = deps.count();
      return count === null ? null : memoryNotice(count, (deps.now ?? Date.now)());
    },
  };
}
