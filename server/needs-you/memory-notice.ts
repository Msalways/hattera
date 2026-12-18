// Needs you for the owner's memory (knowledge K-15, design question 9): one
// "n memory items to review" item, linking to the review in Settings,
// General. None when nothing waits. The counts are all it carries.
//
// While something waits on the owner (a proposed fact such as a sensitive
// one, an entity merge, a conflict decided or not) it is an ask: blocking,
// counted on the badge by how many wait, listed until answered, one id
// across days. With only facts in use not yet reviewed it informs: its id
// names the day, so each day's notice is new, and seen it leaves until
// tomorrow. The runtime marks the source changed after a review answer or a
// delete, after each extraction job, and on a timer for a new day.
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { ReviewCounts } from "../knowledge/review.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";

export const MEMORY_SOURCE = "memory";

/** The local day of `at`, YYYY-MM-DD, and when it began. */
function localDay(at: number): { day: string; start: number } {
  const date = new Date(at);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, start };
}

/** The notice for what the review holds, or none. */
export function memoryNotice(counts: ReviewCounts, now: number): NeedsYouOpen[] {
  const count = counts.waiting + counts.unreviewed;
  if (count <= 0) return [];
  const { day, start } = localDay(now);
  const asks = counts.waiting > 0;
  return [{
    id: asks ? `${MEMORY_SOURCE}:memory_review` : `${MEMORY_SOURCE}:memory_review:${day}`,
    kind: "memory_review",
    where: null,
    memory: { count, waiting: counts.waiting },
    link: settingsPath("general", settingsSpot.knowledgeReview),
    createdAt: start,
    mode: "personal",
    blocking: asks,
    durable: true,
  }];
}

export function createMemorySource(deps: {
  /** What the review holds, or null while knowledge is off. */
  count(): ReviewCounts | null;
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
