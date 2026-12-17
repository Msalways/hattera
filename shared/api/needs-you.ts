// Needs you (UI-07): one list of what only the owner can do now, built on the
// server from the sources that exist today (server/needs-you), read whole from
// GET /api/needs-you and kept current by `needs_you.changed` frames. The tray
// that shows it is UI-M2; filtering by Personal or Code is SV-06.
//
// Two shapes of item. A bot item belongs to a bot and, mostly, a thread: an
// approval, a question, a discussion, a failed routine. A setup item belongs
// to no bot: it is about an engine or a model the owner set up (model facts),
// and names it as its `subject`: a hand-admitted model whose free price
// changed, an engine whose permission check failed or could not tell, a model
// a sign-in refusal blocks. A setup item links to its place in Settings.
//
// Read state (seen, later) is the only thing stored about an item. Everything
// else is read from its source each time, so an item answered elsewhere (the
// approval resolved in its thread, the question answered, the discussion moved
// on, the failed routine acknowledged, the price back to free or kept, the
// check passed or the engine vouched for, the sign-in check through) leaves
// the list on its own.
//
// Owner-only: `text` (an approval's command, a question, a routine's error, a
// lead's question to the owner, a lead's recommendation on a request, a
// permission check's finding), and every setup item whole. A teammate's
// stream and answer get the kind, bot, place, link and time of bot items for
// bots they may see, never the text (needsYouForPeer), and no setup item.
import { z } from "zod";
import { route } from "./contract.ts";
import type { EnforcementResult, PoolPriceChange } from "../routing.ts";

/** Bot kinds a source yields today. `closed_by_restart`: a v1 approval whose
 * live request a server restart dropped; it is listed until seen.
 * `lead_review`: an approval the lead reviewed and was unsure about (SV-12);
 * its owner-only text is the lead's recommendation. */
export const NEEDS_YOU_BOT_KINDS = ["approval", "question", "discussion", "routine_failed", "closed_by_restart", "lead_review"] as const;
export type NeedsYouBotKind = (typeof NEEDS_YOU_BOT_KINDS)[number];

/** Setup kinds (model facts), about an engine or a model, not a bot:
 * - `price_change`: a model the owner admitted by hand was listed free and
 *   is not any more; it leaves when it is listed free again or the owner
 *   keeps or removes it.
 * - `permission_check`: an engine that can run did not pass its permission
 *   check (it acted without asking, or the check could not tell), or was
 *   updated since the owner decided for it and has not passed since
 *   (Re-check needed), so its models are kept out of roles that write code;
 *   it leaves when a check passes or the owner decides for the engine.
 * - `sign_in_blocked`: a model in the pool that a run or Hattera's sign-in
 *   check found refused for a missing or bad key or sign-in; it leaves when
 *   a run or a sign-in check gets through on it.
 * - `model_change`: a model the owner admitted by hand now runs another
 *   model under the same name, by what its engine says (an alias an update
 *   moved); it leaves when the owner keeps, retiers or removes it. */
export const NEEDS_YOU_SETUP_KINDS = ["price_change", "permission_check", "sign_in_blocked", "model_change"] as const;
export type NeedsYouSetupKind = (typeof NEEDS_YOU_SETUP_KINDS)[number];

/** Memory kinds (knowledge K-15), about what the owner's knowledge store
 * holds, not a bot or the setup:
 * - `memory_review`: once a day while proposed facts, entity merges or
 *   conflicts wait for the owner's review, "n memory items to review",
 *   linking to the review in Settings. None when nothing waits. */
export const NEEDS_YOU_MEMORY_KINDS = ["memory_review"] as const;
export type NeedsYouMemoryKind = (typeof NEEDS_YOU_MEMORY_KINDS)[number];

/** Workspace kinds (P2-21), about the owner's code workspaces, not a bot:
 * - `workspace_notice`: an owner notice the outbox delivered (a workspace
 *   missing on disk at boot, the janitor's daily count of workspaces that
 *   can go). It informs; seen, it leaves the list. */
export const NEEDS_YOU_WORKSPACE_KINDS = ["workspace_notice"] as const;
export type NeedsYouWorkspaceKind = (typeof NEEDS_YOU_WORKSPACE_KINDS)[number];

export const NEEDS_YOU_KINDS = [...NEEDS_YOU_BOT_KINDS, ...NEEDS_YOU_SETUP_KINDS, ...NEEDS_YOU_MEMORY_KINDS, ...NEEDS_YOU_WORKSPACE_KINDS] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];

export const isNeedsYouSetupKind = (kind: NeedsYouKind): kind is NeedsYouSetupKind =>
  (NEEDS_YOU_SETUP_KINDS as readonly string[]).includes(kind);

export const isNeedsYouMemoryKind = (kind: NeedsYouKind): kind is NeedsYouMemoryKind =>
  (NEEDS_YOU_MEMORY_KINDS as readonly string[]).includes(kind);

export const isNeedsYouWorkspaceKind = (kind: NeedsYouKind): kind is NeedsYouWorkspaceKind =>
  (NEEDS_YOU_WORKSPACE_KINDS as readonly string[]).includes(kind);

/** Kinds that name no bot: the owner's own, never shown to a teammate. */
export const isNeedsYouOwnerKind = (kind: NeedsYouKind): boolean => isNeedsYouSetupKind(kind) || isNeedsYouMemoryKind(kind) || isNeedsYouWorkspaceKind(kind);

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

interface NeedsYouItemBase {
  /** Stable across restarts: the source's name, then its own ids. A setup
   * item's id also names when its condition began, so the same condition
   * coming back later is a new item, never one the owner already saw. */
  id: string;
  /** An app path the router opens (src/lib/router/routes.ts). A setup item's
   * ends in `#` and the Settings spot it is about (settingsPath). */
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

export interface NeedsYouBotItem extends NeedsYouItemBase {
  kind: NeedsYouBotKind;
  botId: string;
  /** null when the item has no conversation (a routine run that never ran). */
  where: NeedsYouWhere | null;
  subject?: undefined;
  /** An open card's live request (`approval`, `lead_review`, `question`):
   * the tray answers through it on the card's own thread
   * (POST /api/threads/:threadId/respond), the same answer the thread's
   * card sends, so either place settles both. Absent on a restart notice:
   * its request is gone. */
  requestId?: string;
  /** `routine_failed`: the routine the tray runs again, and the failed or
   * missed run that answers. */
  routine?: { routineId: string; runId: string };
}

/** The engine or model a setup item is about. */
export interface NeedsYouSubject {
  instanceId: string;
  /** The engine's name, as Settings shows it. */
  engine: string;
  /** The model, for `price_change`, `sign_in_blocked` and `model_change`. */
  model?: string;
  /** `price_change`: what the free price became. */
  became?: PoolPriceChange["to"];
  /** `model_change`: what the model's name ran and runs now, in its
   * engine's own words. */
  ran?: string;
  runs?: string;
  /** `permission_check`: it acted without asking (`fail`), or the check
   * could not tell (`error`); absent when it has not been checked yet. */
  check?: Exclude<EnforcementResult, "pass">;
  /** `permission_check`: the version the owner decided for before the
   * engine was updated; that choice does not carry over (Re-check needed). */
  recheck?: string;
}

/** Owner-only, whole: about the owner's own setup, never a bot. */
export interface NeedsYouSetupItem extends NeedsYouItemBase {
  kind: NeedsYouSetupKind;
  botId?: undefined;
  where: null;
  subject: NeedsYouSubject;
  requestId?: undefined;
  routine?: undefined;
}

/** Owner-only, whole: about the owner's own memory, never a bot. Its count
 * is all it says; the review itself is in Settings. */
export interface NeedsYouMemoryItem extends NeedsYouItemBase {
  kind: NeedsYouMemoryKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  memory: { count: number };
  requestId?: undefined;
  routine?: undefined;
}

/** Owner-only, whole: about the owner's workspaces, never a bot. */
export interface NeedsYouWorkspaceItem extends NeedsYouItemBase {
  kind: NeedsYouWorkspaceKind;
  botId?: undefined;
  where: null;
  subject?: undefined;
  workspace: {
    /** `missing`: a workspace's folder was gone at boot; `janitor`: the
     * daily count of workspaces that can be removed. */
    topic: "missing" | "janitor";
    /** The workspace it is about; null for a count. */
    workspaceId: string | null;
    /** The line for the owner, written by the server. */
    message: string;
  };
  requestId?: undefined;
  routine?: undefined;
}

export type NeedsYouItem = NeedsYouBotItem | NeedsYouSetupItem | NeedsYouMemoryItem | NeedsYouWorkspaceItem;

/** What a teammate may see of a bot item. */
export function needsYouForPeer(item: NeedsYouBotItem): NeedsYouBotItem {
  const { text: _text, ...rest } = item;
  return rest;
}

const itemBase = {
  id: z.string(),
  link: z.string(),
  createdAt: z.number(),
  mode: z.enum(NEEDS_YOU_MODES),
  blocking: z.boolean(),
  durable: z.boolean(),
  read: z.enum(NEEDS_YOU_READ),
  text: z.string().optional(),
};

export const needsYouItemSchema: z.ZodType<NeedsYouItem> = z.union([
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_BOT_KINDS),
    botId: z.string(),
    where: z.object({ threadId: z.string(), roomId: z.string().optional() }).nullable(),
    requestId: z.string().optional(),
    routine: z.object({ routineId: z.string(), runId: z.string() }).optional(),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_SETUP_KINDS),
    where: z.null(),
    subject: z.object({
      instanceId: z.string(),
      engine: z.string(),
      model: z.string().optional(),
      became: z.enum(["metered", "subscription", "unknown", "gone"]).optional(),
      ran: z.string().optional(),
      runs: z.string().optional(),
      check: z.enum(["fail", "error"]).optional(),
      recheck: z.string().optional(),
    }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_MEMORY_KINDS),
    where: z.null(),
    memory: z.object({ count: z.number() }),
  }),
  z.object({
    ...itemBase,
    kind: z.enum(NEEDS_YOU_WORKSPACE_KINDS),
    where: z.null(),
    workspace: z.object({ topic: z.enum(["missing", "janitor"]), workspaceId: z.string().nullable(), message: z.string() }),
  }),
]);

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
