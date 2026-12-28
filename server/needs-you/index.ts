// Needs you (UI-07): one query over every source of things only the owner can
// do, with the owner's read state, and `needs_you.changed` frames when an item
// opens, changes or leaves the list.
//
// Sources (./sources.ts): open v1 approval and question cards, the approvals
// a restart dropped, failed routine runs, and room discussions waiting for
// the owner; runs' results and failed runs (./runs.ts, P2-07 and P2-11); and
// items that belong to no bot: setup items about engines and models
// (./setup-notices.ts), memory to review (./memory-notice.ts) and the
// routing spine's health (./health.ts, P2-01). One NeedsYouSource each.
//
// Frames are coalesced: a source that changed is marked dirty, and once per
// `intervalMs` the dirty sources are read again and the list compared with
// the one last announced. One frame goes out per item that opened, changed
// or closed, however many changes led there; an item that opened and closed
// inside the window sends nothing.
import { isNeedsYouArchiveKind, isNeedsYouCheckKind, isNeedsYouHealthKind, isNeedsYouMemoryKind, isNeedsYouReviewKind, isNeedsYouSeenOnce, isNeedsYouSetupKind, isNeedsYouWorkspaceKind, NEEDS_YOU_KINDS, type NeedsYouItem, type NeedsYouRead } from "../../shared/api/needs-you.ts";
import type { V2Frame } from "../../shared/wire.ts";
import type { NeedsYouReadState } from "./read-state.ts";

export const NEEDS_YOU_INTERVAL_MS = 250;

/** An item as its source sees it: everything but the owner's read state. */
export type NeedsYouOpen = NeedsYouItem extends infer Item ? Item extends NeedsYouItem ? Omit<Item, "read"> : never : never;

export interface NeedsYouSource {
  /** Every item id this source makes starts with `${name}:`. */
  readonly name: string;
  /** The items open now, or null when the source cannot be read now (its
   * store is off): its items are left out and their read state kept. */
  items(): NeedsYouOpen[] | null;
}

export interface NeedsYouDeps {
  sources: readonly NeedsYouSource[];
  readState: NeedsYouReadState;
  emit(frame: Extract<V2Frame, { kind: "needs_you.changed" }>): void;
  intervalMs?: number;
}

const KINDS: ReadonlySet<string> = new Set(NEEDS_YOU_KINDS);

/** The frame for an item that opened or changed, or closed. A setup item's
 * names no bot: the stream sends it to the owner only (bot-visibility.ts). */
const frame = (item: NeedsYouItem, open: boolean): Extract<V2Frame, { kind: "needs_you.changed" }> => ({
  kind: "needs_you.changed",
  itemId: item.id,
  ...(item.botId !== undefined ? { botId: item.botId } : {}),
  ...(item.where ? { threadId: item.where.threadId } : {}),
  open,
});

/** A restart notice, a result and a failed run inform once: seen, they
 * leave the list. */
const listed = (item: NeedsYouItem) => !(isNeedsYouSeenOnce(item) && item.read === "seen");

export function createNeedsYou(deps: NeedsYouDeps) {
  const interval = deps.intervalMs ?? NEEDS_YOU_INTERVAL_MS;
  const bySource = new Map<string, NeedsYouOpen[] | null>();
  const dirty = new Set<string>(deps.sources.map((source) => source.name));
  /** What the last frames announced, by id, as JSON. */
  let announced = new Map<string, { item: NeedsYouItem; json: string }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Sources whose stale read state was dropped: once each, the first time
   * the source answers, so an item seen before a restart stays seen. Never
   * on a later answer: an item missing from one may be back in the next with
   * its condition unchanged (a hidden bot, an engine not ready). A source
   * whose condition can end and begin again names the beginning in the id. */
  const pruned = new Set<string>();
  const prune = (name: string, items: readonly NeedsYouOpen[]) => {
    pruned.add(name);
    const ids = new Set(items.map((item) => item.id));
    try {
      deps.readState.prune((id) => !id.startsWith(`${name}:`) || ids.has(id));
    } catch (error) {
      console.error(`[needs-you] Could not drop the read state of ${name} items that are gone.`, error);
    }
  };

  const read = () => {
    for (const source of deps.sources) {
      // A source that could not be read is asked again every time: it may
      // have started since (the scheduler, the routing spine).
      if (!dirty.has(source.name) && bySource.get(source.name) !== null) continue;
      dirty.delete(source.name);
      const items = source.items();
      for (const item of items ?? []) {
        if (!item.id.startsWith(`${source.name}:`)) throw new Error(`needs-you source ${source.name} made item ${item.id}`);
        if (!KINDS.has(item.kind)) throw new Error(`needs-you source ${source.name} made kind ${item.kind}`);
        // A setup item is about an engine or a model, a memory item about
        // the owner's knowledge, a health item about Hattera itself, a
        // workspace item about the owner's workspaces, a check item about a
        // component's check commands, a review item about delegated work's
        // reviews, never a bot: the
        // teammate filters read a bot to decide who sees an item, so an item
        // without one is the owner's alone.
        const setup = isNeedsYouSetupKind(item.kind);
        const memory = isNeedsYouMemoryKind(item.kind);
        const health = isNeedsYouHealthKind(item.kind);
        const workspace = isNeedsYouWorkspaceKind(item.kind);
        const checks = isNeedsYouCheckKind(item.kind);
        const review = isNeedsYouReviewKind(item.kind);
        const archived = isNeedsYouArchiveKind(item.kind);
        if ((setup || memory || health || workspace || checks || review || archived) !== (item.botId === undefined) || setup !== (item.subject !== undefined)
          || memory !== ("memory" in item && item.memory !== undefined) || health !== ("health" in item && item.health !== undefined)
          || workspace !== ("workspace" in item && item.workspace !== undefined) || checks !== ("checks" in item && item.checks !== undefined) || review !== ("review" in item && item.review !== undefined)
          || archived !== ("archived" in item && item.archived !== undefined)) {
          throw new Error(`needs-you source ${source.name} made ${item.kind} item ${item.id} with the wrong shape for its kind`);
        }
      }
      bySource.set(source.name, items);
      if (items && !pruned.has(source.name)) prune(source.name, items);
    }
  };

  const current = (): Map<string, { item: NeedsYouItem; json: string }> => {
    const next = new Map<string, { item: NeedsYouItem; json: string }>();
    for (const items of bySource.values()) {
      for (const open of items ?? []) {
        const item: NeedsYouItem = { ...open, read: deps.readState.get(open.id) };
        if (listed(item)) next.set(item.id, { item, json: JSON.stringify(item) });
      }
    }
    return next;
  };

  /** Read what changed, then announce the difference. */
  const flush = (announce: boolean) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    read();
    const next = current();
    if (announce) {
      for (const [id, entry] of next) {
        if (announced.get(id)?.json !== entry.json) {
          deps.emit(frame(entry.item, true));
        }
      }
      for (const [id, entry] of announced) {
        if (!next.has(id)) {
          deps.emit(frame(entry.item, false));
        }
      }
    }
    announced = next;
  };

  const schedule = () => {
    if (!timer) timer = setTimeout(() => flush(true), interval);
  };

  // The list at start is the baseline: nothing has changed yet.
  flush(false);

  return {
    /** A source's items may have changed (every source when none is named). */
    changed(sourceName?: string): void {
      if (sourceName === undefined) for (const source of deps.sources) dirty.add(source.name);
      else dirty.add(sourceName);
      schedule();
    },
    /** Every open item, newest first, as the owner sees it. Changes not yet
     * announced are announced first, so a frame never trails this answer. */
    list(): NeedsYouItem[] {
      flush(true);
      return [...announced.values()].map((entry) => entry.item).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    },
    /** The owner's read state for these items. Ids that are not listed are
     * ignored. Throws when the state cannot be saved. */
    setRead(itemIds: readonly string[], state: NeedsYouRead): void {
      flush(true);
      const known = itemIds.filter((id) => announced.has(id));
      if (deps.readState.set(known, state).length) flush(true);
    },
    /** Stop the coalescing timer (tests, shutdown). */
    dispose(): void {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

export type NeedsYou = ReturnType<typeof createNeedsYou>;
