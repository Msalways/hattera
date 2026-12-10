// Needs you (UI-07): one list of what only the owner can do now, built on the
// server from the sources that exist today (server/needs-you), read whole from
// GET /api/needs-you and kept current by `needs_you.changed` frames. The tray
// that shows it is UI-M2; filtering by Personal or Code is SV-06.
//
// Read state (seen, later) is the only thing stored about an item. Everything
// else is read from its source each time, so an item answered elsewhere (the
// approval resolved in its thread, the question answered, the discussion moved
// on, the failed routine acknowledged) leaves the list on its own.
//
// Owner-only: `text` (an approval's command, a question, a routine's error, a
// lead's question to the owner, a lead's recommendation on a request). A teammate's stream and answer get the kind,
// bot, place, link and time of items for bots they may see, never the text
// (needsYouForPeer).
import { z } from "zod";
import { route } from "./contract.ts";

/** Kinds a source yields today. `closed_by_restart`: a v1 approval whose
 * live request a server restart dropped; it is listed until seen.
 * `lead_review`: an approval the lead reviewed and was unsure about (SV-12);
 * its owner-only text is the lead's recommendation. */
export const NEEDS_YOU_KINDS = ["approval", "question", "discussion", "routine_failed", "closed_by_restart", "lead_review"] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];

/** Kinds whose sources wait for phase 2, each added to NEEDS_YOU_KINDS when
 * its source lands in server/needs-you: results ready (P2-11), failed runs
 * (P2-07) and spine health (P2-01). Nothing yields them yet. */
export type NeedsYouLaterKind = "result" | "run_failed" | "health";

/** Which side of the app an item shows in: a bot's or room's Personal or
 * Code tag (SV-10). Every bot and room is "both" until that tag exists. */
export const NEEDS_YOU_MODES = ["personal", "code", "both"] as const;
export type NeedsYouMode = (typeof NEEDS_YOU_MODES)[number];

/** "new" is the absence of a stored state. */
export const NEEDS_YOU_READ = ["new", "seen", "later"] as const;
export type NeedsYouRead = (typeof NEEDS_YOU_READ)[number];

/** A bot's own thread, or a room's thread. */
export type NeedsYouWhere = { threadId: string; roomId?: string };

export interface NeedsYouItem {
  /** Stable across restarts: the source's name, then its own ids. */
  id: string;
  kind: NeedsYouKind;
  botId: string;
  /** null when the item has no conversation (a routine run that never ran). */
  where: NeedsYouWhere | null;
  /** An app path the router opens (src/lib/router/routes.ts). */
  link: string;
  /** Epoch ms the item opened. */
  createdAt: number;
  mode: NeedsYouMode;
  /** Something waits on the owner (counted by the tray badge); a failure or
   * a restart notice only informs. */
  blocking: boolean;
  /** false for a v1 card: its live request is held in memory and a restart
   * drops it. Durable approvals come with phase 3 step 5. */
  durable: boolean;
  read: NeedsYouRead;
  /** Owner-only. */
  text?: string;
}

/** What a teammate may see of an item. */
export function needsYouForPeer(item: NeedsYouItem): NeedsYouItem {
  const { text: _text, ...rest } = item;
  return rest;
}

export const needsYouItemSchema: z.ZodType<NeedsYouItem> = z.object({
  id: z.string(),
  kind: z.enum(NEEDS_YOU_KINDS),
  botId: z.string(),
  where: z.object({ threadId: z.string(), roomId: z.string().optional() }).nullable(),
  link: z.string(),
  createdAt: z.number(),
  mode: z.enum(NEEDS_YOU_MODES),
  blocking: z.boolean(),
  durable: z.boolean(),
  read: z.enum(NEEDS_YOU_READ),
  text: z.string().optional(),
});

export interface NeedsYouResponse {
  /** Newest first. */
  items: NeedsYouItem[];
}

export interface NeedsYouReadRequest {
  itemIds: string[];
  read: NeedsYouRead;
}

const list: z.ZodType<NeedsYouResponse> = z.object({ items: z.array(needsYouItemSchema) });

export const needsYouRoutes = {
  /** Every open item the caller may see, trimmed to what the caller may read. */
  list: route()("GET", "/api/needs-you", list),
  /** The owner marks items seen, for later, or new again; answers the list. */
  read: route<NeedsYouReadRequest>()("PUT", "/api/needs-you/read", list),
} as const;
