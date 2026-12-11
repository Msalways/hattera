// The needs-you list in the app (UI-07): read whole from GET /api/needs-you,
// on the first load, after a stream gap (its own lane in the store's gap
// refetch) and after each `needs_you.changed` frame. A frame names one item
// and whether it is still open; a closed item leaves the list at once, and
// the list is asked for again for what changed. Asks are coalesced: frames
// that arrive while one is out cost one more ask, not one each.
import { request } from "@/lib/api";
import { needsYouRoutes, type NeedsYouItem, type NeedsYouRead } from "../../shared/api/needs-you";

/** The list as the server last answered it, or null before it has. */
export type NeedsYouList = NeedsYouItem[] | null;

/** The server's whole list. Items equal to the ones held keep their object,
 * and an equal list keeps the list, so a view of one item is not woken. */
export function needsYouFromList(current: NeedsYouList, items: readonly NeedsYouItem[]): NeedsYouList {
  const held = new Map((current ?? []).map((item) => [item.id, item]));
  const next = items.map((item) => {
    const same = held.get(item.id);
    return same && JSON.stringify(same) === JSON.stringify(item) ? same : item;
  });
  return current && next.length === current.length && next.every((item, index) => item === current[index]) ? current : next;
}

/** An item a frame says is closed. */
export function withoutNeedsYouItem(current: NeedsYouList, itemId: string): NeedsYouList {
  if (!current?.some((item) => item.id === itemId)) return current;
  return current.filter((item) => item.id !== itemId);
}

export async function loadNeedsYou(): Promise<NeedsYouItem[]> {
  return (await request(needsYouRoutes.list)).items;
}

/** The owner's read state for these items; answers the new list. */
export async function saveNeedsYouRead(itemIds: string[], read: NeedsYouRead): Promise<NeedsYouItem[]> {
  return (await request(needsYouRoutes.read, { body: { itemIds, read } })).items;
}

/** One ask out at a time; asks while it is out make one more after it. */
export function createCoalescedRefetch(refetch: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await refetch();
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}
