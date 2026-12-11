// Live presence per bot (SV-03): working, needs you, idle, failed or done,
// with one "now doing" line, where, the model the engine says ran, and how
// the last turn ended. Derived from v1 turn state: the bot record's busy and
// activity flags (an open approval or question sets "waiting-on-you"), and
// the runtime events of its turns. Durable run status replaces the turn
// events once phase 2 lands it (P2-07).
//
// Frames are coalesced per bot: the first change goes out at once, later ones
// within `intervalMs` fold into one frame at the end of the window, and a
// record equal to the last one sent is not sent again. A burst of tool events
// therefore costs a few frames a second per bot, whatever its size.
import type { Presence, PresenceLine, PresenceState } from "../../shared/api/presence.ts";
import type { BotActivity } from "../../shared/wire.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ToolFacts } from "../../shared/tool-events.ts";
import { boundText } from "./tool-events.ts";

/** At most one frame per bot per this many ms, plus the leading one. */
export const PRESENCE_INTERVAL_MS = 250;
const LINE_CHARS = 160;

/** What presence reads from a bot's record. */
export interface PresenceBot {
  id: string;
  busy?: boolean;
  activity?: BotActivity;
  unread?: boolean;
  tasks?: ReadonlyArray<{ activity?: BotActivity }>;
}

export interface PresenceDeps {
  bot(botId: string): PresenceBot | undefined;
  /** The room a thread belongs to, when it is a room's thread. */
  roomOf(threadId: string): string | undefined;
  emit(presence: Presence): void;
  now?: () => number;
  intervalMs?: number;
}

interface Track {
  threadId?: string;
  model?: string | null;
  tool?: PresenceLine;
  ask?: string;
  /** the newest reply text of the running turn, for its result line */
  reply?: string;
  last: Presence["last"];
  state?: PresenceState;
  since: number;
  /** the JSON of the last frame sent */
  sent?: string;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

const firstLine = (text: string) => boundText(text.trim().split("\n")[0] ?? "", LINE_CHARS);

function subjectOf(facts: ToolFacts): string {
  switch (facts.type) {
    case "read": return facts.paths.join(", ");
    case "edit":
    case "file_saved": return facts.path;
    case "command": return facts.command;
    case "search": return facts.query;
    case "helper": return facts.task;
  }
}

export function createPresence(deps: PresenceDeps) {
  const now = deps.now ?? Date.now;
  const interval = deps.intervalMs ?? PRESENCE_INTERVAL_MS;
  const tracks = new Map<string, Track>();
  const trackOf = (botId: string): Track => {
    let track = tracks.get(botId);
    if (!track) tracks.set(botId, (track = { last: null, since: now(), sentAt: -Infinity }));
    return track;
  };

  const compute = (botId: string): Presence | undefined => {
    const bot = deps.bot(botId);
    if (!bot) return undefined;
    const track = trackOf(botId);
    const waiting = track.ask !== undefined || bot.activity === "waiting-on-you" || Boolean(bot.tasks?.some((task) => task.activity === "waiting-on-you"));
    const state: PresenceState = waiting ? "needs_you"
      : bot.busy ? "working"
        : track.last && !track.last.ok ? "failed"
          : track.last?.ok && bot.unread ? "done"
            : "idle";
    if (state !== track.state) {
      track.state = state;
      track.since = now();
    }
    const line: PresenceLine | null = state === "needs_you" ? (track.ask !== undefined ? { kind: "ask", text: track.ask } : null)
      : state === "working" ? track.tool ?? null
        : (state === "done" || state === "failed") && track.last?.text ? { kind: "result", text: track.last.text }
          : null;
    const roomId = track.threadId ? deps.roomOf(track.threadId) : undefined;
    return {
      botId,
      state,
      since: track.since,
      where: state !== "idle" && track.threadId ? { threadId: track.threadId, ...(roomId ? { roomId } : {}) } : null,
      last: track.last,
      line,
      model: track.model ?? null,
    };
  };

  const flush = (botId: string) => {
    const track = trackOf(botId);
    track.timer = undefined;
    const presence = compute(botId);
    if (!presence) return;
    const json = JSON.stringify(presence);
    if (json === track.sent) return;
    track.sent = json;
    track.sentAt = now();
    deps.emit(presence);
  };

  /** Something about this bot changed: send now, or once its window ends. */
  const changed = (botId: string) => {
    const track = trackOf(botId);
    if (track.timer) return;
    const wait = track.sentAt + interval - now();
    if (wait <= 0) flush(botId);
    else track.timer = setTimeout(() => flush(botId), wait);
  };

  return {
    /** A runtime event of a turn this bot runs. */
    runtimeEvent(botId: string, event: RuntimeEvent): void {
      const track = trackOf(botId);
      switch (event.type) {
        case "turn.started":
          track.threadId = event.threadId;
          track.tool = undefined;
          track.reply = undefined;
          break;
        case "session.started":
          if (event.model) track.model = event.model;
          break;
        case "item.started":
          if (event.itemType !== "tool") return;
          track.threadId = event.threadId;
          track.tool = event.tool
            ? { kind: "tool", tool: event.tool.type, subject: boundText(subjectOf(event.tool), LINE_CHARS) }
            : { kind: "tool", tool: "other", subject: boundText(event.title ?? "tool", LINE_CHARS) };
          break;
        case "item.completed":
          if (event.itemType !== "assistant_text") return;
          track.reply = event.text;
          return;
        case "request.opened":
          track.threadId = event.threadId;
          track.ask = boundText(event.summary || event.tool, LINE_CHARS);
          break;
        case "request.resolved":
          track.ask = undefined;
          break;
        case "turn.completed":
          track.last = { ok: event.ok, at: now(), ...(track.reply?.trim() ? { text: firstLine(track.reply) } : {}) };
          track.tool = undefined;
          track.ask = undefined;
          track.reply = undefined;
          break;
        case "runtime.error":
          if (!event.terminal) return;
          track.last = { ok: false, at: now(), text: firstLine(event.message) };
          break;
        default:
          return;
      }
      changed(botId);
    },
    /** The bot's record changed (busy, activity, unread). */
    botChanged(botId: string): void {
      changed(botId);
    },
    forget(botId: string): void {
      const track = tracks.get(botId);
      if (track?.timer) clearTimeout(track.timer);
      tracks.delete(botId);
    },
    /** This bot's presence now, whole (the owner's view). */
    get(botId: string): Presence | undefined {
      return compute(botId);
    },
  };
}
