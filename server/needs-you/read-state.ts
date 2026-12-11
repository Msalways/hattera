// The owner's read state of needs-you items (UI-07): seen or later, by item
// id. The only thing stored about an item; a small JSON file in the data
// folder (0600, atomic replace), as the other small owner records are.
//
// An unreadable file is not taken for an empty one: reads then treat every
// item as new and a write refuses, so a damaged file is never overwritten
// with less than it held.
import { readFileSync } from "node:fs";

import type { NeedsYouRead } from "../../shared/api/needs-you.ts";
import { writeFileAtomic } from "../atomic.ts";

type Stored = "seen" | "later";
interface FileShape {
  version: 1;
  items: Record<string, { read: Stored; at: number }>;
}

export interface NeedsYouReadState {
  get(itemId: string): NeedsYouRead;
  /** Set each item's state; returns the ids whose state changed. */
  set(itemIds: readonly string[], read: NeedsYouRead): string[];
  /** Forget the ids `keep` rejects (items their source no longer has). */
  prune(keep: (itemId: string) => boolean): void;
}

export function createNeedsYouReadState(file: string, now: () => number = Date.now): NeedsYouReadState {
  let readable = true;
  const items = new Map<string, { read: Stored; at: number }>();
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<FileShape> | null;
    if (!value || value.version !== 1 || typeof value.items !== "object" || value.items === null) throw new Error("invalid needs-you read state");
    for (const [id, entry] of Object.entries(value.items)) {
      if ((entry?.read === "seen" || entry?.read === "later") && typeof entry.at === "number") items.set(id, { read: entry.read, at: entry.at });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      readable = false;
      console.error("[needs-you] The read state could not be read; every item shows as new until it is fixed.", error);
    }
  }
  const save = () => {
    if (!readable) throw new Error("The needs-you read state file could not be read, so it is not overwritten.");
    const body: FileShape = { version: 1, items: Object.fromEntries(items) };
    writeFileAtomic(file, JSON.stringify(body), { mode: 0o600 });
  };
  return {
    get: (itemId) => items.get(itemId)?.read ?? "new",
    set(itemIds, read) {
      const before = new Map(items);
      const changed: string[] = [];
      for (const id of new Set(itemIds)) {
        if ((items.get(id)?.read ?? "new") === read) continue;
        if (read === "new") items.delete(id);
        else items.set(id, { read, at: now() });
        changed.push(id);
      }
      if (!changed.length) return changed;
      try {
        save();
      } catch (error) {
        items.clear();
        for (const [id, entry] of before) items.set(id, entry);
        throw error;
      }
      return changed;
    },
    prune(keep) {
      if (!readable) return;
      const gone = [...items.keys()].filter((id) => !keep(id));
      if (!gone.length) return;
      for (const id of gone) items.delete(id);
      save();
    },
  };
}
