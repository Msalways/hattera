// The typed tool events (SV-02) a transcript's rows can draw from, by the
// engine's call id (a transcript row's `tool.itemId`). A row whose call has
// no event here (an unmapped tool, history loaded from the transcript) keeps
// today's tool row.
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ToolEvent } from "../../shared/tool-events";

type Index = ReadonlyMap<string, readonly ToolEvent[]>;
const NONE: Index = new Map();
const ToolEventsContext = createContext<Index>(NONE);

/** Index the given events for the rows below, by call id. A room gathers
 * several threads' events, where two engines may reuse an id, so an id can
 * hold more than one event; the row's turn tells them apart. */
export function ToolEventsProvider({ events, children }: { events: readonly ToolEvent[] | undefined; children?: ReactNode }) {
  const index = useMemo(() => {
    if (!events?.length) return NONE;
    const byId = new Map<string, ToolEvent[]>();
    for (const event of events) {
      const same = byId.get(event.id);
      if (same) same.push(event);
      else byId.set(event.id, [event]);
    }
    return byId;
  }, [events]);
  return <ToolEventsContext.Provider value={index}>{children}</ToolEventsContext.Provider>;
}

/** The event for a transcript row's call: the one of the row's turn when the
 * row names it, else the only one with that id. Never a guess between two. */
export function useToolEvent(itemId: string | undefined, turnId?: string): ToolEvent | undefined {
  return pick(useContext(ToolEventsContext), itemId, turnId);
}

/** The same lookup, for a view that matches several rows at once. */
export function useToolEventLookup(): (itemId: string | undefined, turnId?: string) => ToolEvent | undefined {
  const index = useContext(ToolEventsContext);
  return (itemId, turnId) => pick(index, itemId, turnId);
}

function pick(index: Index, itemId: string | undefined, turnId: string | undefined): ToolEvent | undefined {
  const candidates = itemId ? index.get(itemId) : undefined;
  if (!candidates) return undefined;
  const matching = turnId ? candidates.filter((event) => !event.turnId || event.turnId === turnId) : candidates;
  return matching.length === 1 ? matching[0] : undefined;
}

/** Where a saved file's card leads: the right panel's Library tab, in a
 * bot's conversation (UI-18). Absent in a room, whose cards stay cards. */
const OpenSavedFileContext = createContext<((path: string) => void) | null>(null);
export const OpenSavedFileProvider = OpenSavedFileContext.Provider;
export function useOpenSavedFile(): ((path: string) => void) | null {
  return useContext(OpenSavedFileContext);
}

/** Where an edit line's View leads: the right panel's Changes tab on that
 * file, in a bot's conversation (SV-04). Absent in a room. */
const OpenChangedFileContext = createContext<((path: string) => void) | null>(null);
export const OpenChangedFileProvider = OpenChangedFileContext.Provider;
export function useOpenChangedFile(): ((path: string) => void) | null {
  return useContext(OpenChangedFileContext);
}
