// The needs-you sources that exist today (UI-07), one NeedsYouSource each:
//
// - card: open v1 approval and question cards. A permission card's live
//   request is held in memory by the turn that raised it, so one still open
//   in a transcript at start was dropped by a restart: it is listed as
//   `closed_by_restart` until seen. A question card survives a restart (the
//   answer is delivered late), so it stays a question.
// - routine: failed and missed routine runs nobody has acknowledged.
// - discussion: room discussions whose lead asked the owner (waiting_owner).
//
// Each item names its bot, its place (a bot's thread or a room's thread) and
// a link the router opens; an item whose conversation the app cannot open is
// left out, except a routine run, which links to the routines calendar.
import { isFileEditTool } from "../../shared/approval-mode.ts";
import { isPersistentQuestionCard } from "../../shared/ask-question.ts";
import { botPath, roomPath, ROUTINES_PATH } from "../../shared/app-paths.ts";
import type { NeedsYouBotKind, NeedsYouMode, NeedsYouWhere } from "../../shared/api/needs-you.ts";
import { isRoutineProblemRun, type RoutineRun } from "../../shared/routines.ts";
import type { OptionCardData, WireMessage } from "../../shared/wire.ts";
import { boundText } from "../live/tool-events.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";

/** Owner-only text is cut to this many characters. */
export const NEEDS_YOU_TEXT_CHARS = 300;

export interface Place {
  where: NeedsYouWhere;
  link: string;
  /** The bot whose own thread this is; absent for a room's thread. */
  botId?: string;
}

/** What the sources read from the store. */
export interface PlaceStore {
  bot(botId: string): { id: string; hidden?: boolean; showsIn?: unknown } | null | undefined;
  botByThread(threadId: string): { id: string; hidden?: boolean } | null | undefined;
  groupByThread(threadId: string): { id: string } | null | undefined;
}

export interface Places {
  /** The conversation a thread belongs to, as the app opens it. */
  place(threadId: string): Place | undefined;
  botExists(botId: string): boolean;
  mode(botId: string, roomId: string | undefined): NeedsYouMode;
}

/** `mode` reads a bot's or room's Personal or Code tag (SV-10; server.ts
 * passes it). Without one, every item is "both". */
export function createPlaces(store: PlaceStore, mode: Places["mode"] = () => "both"): Places {
  return {
    place(threadId) {
      const room = store.groupByThread(threadId);
      if (room) return { where: { threadId, roomId: room.id }, link: roomPath(room.id, threadId) };
      const bot = store.botByThread(threadId);
      if (!bot || bot.hidden) return undefined;
      return { where: { threadId }, link: botPath(bot.id, threadId), botId: bot.id };
    },
    botExists: (botId) => {
      const bot = store.bot(botId);
      return Boolean(bot && !bot.hidden);
    },
    mode,
  };
}

const text = (value: string | undefined) => (value?.trim() ? boundText(value.trim(), NEEDS_YOU_TEXT_CHARS) : undefined);

// ── cards ──────────────────────────────────────────────────────────────

interface OpenCard {
  threadId: string;
  messageId: string;
  requestId: string;
  at: number;
  fromBotId?: string;
  kind: NeedsYouBotKind;
  text?: string;
  /** The turn of an open file-edit approval (SV-06). */
  editTurnId?: string;
  /** The engine offers no one-time yes for it. */
  notOnce?: true;
}

/** What an open card is, or null for a settled card or one that is not a
 * provider's ask (a routine, skill or profile proposal is the harness's). */
export function cardKind(card: OptionCardData | undefined, fromBeforeStart: boolean): NeedsYouBotKind | null {
  if (!card?.requestId || card.answered || card.dismissed || card.expired) return null;
  if (isPersistentQuestionCard(card)) return "question";
  if (card.requestType === "permission" && fromBeforeStart) return "closed_by_restart";
  // A lead was unsure about it: the lead_review source lists it (SV-12).
  if (card.requestType === "permission" && card.leadReview?.outcome === "unsure") return null;
  if (card.requestType === "permission") return "approval";
  return null;
}

export function createCardSource(deps: {
  places: Places;
  /** Request cards still open in the transcripts when the server started. */
  openAtStart: ReadonlyArray<{ threadId: string; message: WireMessage }>;
}): NeedsYouSource & {
  /** A message was added or changed. Returns whether the list may have. */
  message(threadId: string, message: WireMessage): boolean;
  threadDeleted(threadId: string): boolean;
} {
  const cards = new Map<string, OpenCard>();
  const idOf = (threadId: string, messageId: string) => `card:${threadId}:${messageId}`;
  /** Cards open at start keep that mark for as long as they stay open. */
  const fromBeforeStart = new Set<string>();
  const note = (threadId: string, message: WireMessage, beforeStart: boolean): boolean => {
    const id = idOf(threadId, message.id);
    if (beforeStart) fromBeforeStart.add(id);
    const kind = message.kind === "options" ? cardKind(message.card, fromBeforeStart.has(id)) : null;
    if (!kind) {
      fromBeforeStart.delete(id);
      return cards.delete(id);
    }
    const card = message.card!;
    cards.set(id, {
      threadId,
      messageId: message.id,
      requestId: card.requestId!,
      at: message.at,
      fromBotId: message.from?.botId,
      kind,
      text: text(card.questionRequest?.questions[0]?.question ?? card.subtitle),
      ...(kind === "approval" && message.turnId && isFileEditTool(card.tool) && card.allowOnce !== false ? { editTurnId: message.turnId } : {}),
      ...(card.allowOnce === false ? { notOnce: true as const } : {}),
    });
    return true;
  };
  for (const { threadId, message } of deps.openAtStart) note(threadId, message, true);
  return {
    name: "card",
    items() {
      const items: NeedsYouOpen[] = [];
      for (const [id, card] of cards) {
        const place = deps.places.place(card.threadId);
        const botId = card.fromBotId ?? place?.botId;
        if (!place || !botId || !deps.places.botExists(botId)) continue;
        items.push({
          id,
          kind: card.kind,
          botId,
          where: place.where,
          link: place.link,
          createdAt: card.at,
          mode: deps.places.mode(botId, place.where.roomId),
          blocking: card.kind !== "closed_by_restart",
          durable: false,
          ...(card.kind !== "closed_by_restart" ? { requestId: card.requestId } : {}),
          ...(card.editTurnId ? { edit: { turnId: card.editTurnId } } : {}),
          ...(card.notOnce ? { allowOnce: false as const } : {}),
          ...(card.text ? { text: card.text } : {}),
        });
      }
      return items;
    },
    message: (threadId, message) => note(threadId, message, false),
    threadDeleted(threadId) {
      let changed = false;
      for (const [id, card] of cards) {
        if (card.threadId !== threadId) continue;
        cards.delete(id);
        fromBeforeStart.delete(id);
        changed = true;
      }
      return changed;
    },
  };
}

// ── turns a restart cut off ────────────────────────────────────────────

/** A turn a restart cut (server/cut-turns.ts) that the person was not told
 * of in another way, with the calls whose outcome nobody knows. */
export interface OpenCutTurn {
  threadId: string;
  botId: string;
  cutAt: number;
  calls: readonly string[];
}

export const CUT_TURN_SOURCE = "cut";
export const cutTurnItemId = (turn: Pick<OpenCutTurn, "threadId" | "botId" | "cutAt">): string => `${CUT_TURN_SOURCE}:${turn.threadId}:${turn.botId}:${turn.cutAt}`;

export function createCutTurnSource(deps: { places: Places; open(): readonly OpenCutTurn[] }): NeedsYouSource {
  return {
    name: CUT_TURN_SOURCE,
    items() {
      return deps.open().flatMap((turn): NeedsYouOpen[] => {
        const place = deps.places.place(turn.threadId);
        if (!place || !deps.places.botExists(turn.botId)) return [];
        const calls = text(turn.calls.join("; "));
        return [{
          id: cutTurnItemId(turn),
          kind: "cut_by_restart",
          botId: turn.botId,
          where: place.where,
          link: place.link,
          createdAt: turn.cutAt,
          mode: deps.places.mode(turn.botId, place.where.roomId),
          blocking: false,
          durable: true,
          ...(calls ? { text: calls } : {}),
        }];
      });
    },
  };
}

// ── routine runs ───────────────────────────────────────────────────────

export function createRoutineSource(deps: {
  places: Places;
  /** Every run the scheduler keeps, or null before it is built. */
  runs(): readonly RoutineRun[] | null;
  /** The conversation a run reports to, when it has one the person can open. */
  reportsTo(run: RoutineRun): string | undefined;
}): NeedsYouSource {
  return {
    name: "routine",
    items() {
      const runs = deps.runs();
      if (!runs) return null;
      return runs.flatMap((run): NeedsYouOpen[] => {
        if (run.seenAt || !isRoutineProblemRun(run) || !deps.places.botExists(run.botId)) return [];
        const threadId = deps.reportsTo(run);
        const place = threadId ? deps.places.place(threadId) : undefined;
        const detail = text(run.error ? `${run.routineName}: ${run.error}` : run.routineName);
        return [{
          id: `routine:${run.id}`,
          kind: "routine_failed",
          botId: run.botId,
          where: place?.where ?? null,
          link: place?.link ?? ROUTINES_PATH,
          createdAt: run.finishedAt ?? run.scheduledFor,
          mode: deps.places.mode(run.botId, place?.where.roomId ?? run.groupId),
          blocking: false,
          durable: true,
          routine: { routineId: run.routineId, runId: run.id },
          ...(detail ? { text: detail } : {}),
        }];
      });
    },
  };
}

// ── room discussions ───────────────────────────────────────────────────

export interface WaitingDiscussion {
  id: string;
  threadId: string;
  openedAt: number;
  outcomeBy: string | null;
  outcomeAt: number | null;
  outcomeText: string | null;
}

export function createDiscussionSource(deps: {
  places: Places;
  /** Discussions waiting for the owner, or null while the store is off. */
  waitingOwner(): readonly WaitingDiscussion[] | null;
}): NeedsYouSource {
  return {
    name: "discussion",
    items() {
      const waiting = deps.waitingOwner();
      if (!waiting) return null;
      return waiting.flatMap((discussion): NeedsYouOpen[] => {
        const place = deps.places.place(discussion.threadId);
        const botId = discussion.outcomeBy;
        if (!place?.where.roomId || !botId || !deps.places.botExists(botId)) return [];
        const detail = text(discussion.outcomeText ?? undefined);
        return [{
          id: `discussion:${discussion.id}`,
          kind: "discussion",
          botId,
          where: place.where,
          link: place.link,
          createdAt: discussion.outcomeAt ?? discussion.openedAt,
          mode: deps.places.mode(botId, place.where.roomId),
          blocking: true,
          durable: true,
          ...(detail ? { text: detail } : {}),
        }];
      });
    },
  };
}
