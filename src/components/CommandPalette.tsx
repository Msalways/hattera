// ⌘K switcher: bots and rooms from local state, transcript hits from
// /api/search. Self-contained — owns its open state and its global chord,
// so App.tsx only mounts it.
import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, Bot as BotIcon, CalendarClock, CalendarDays, Inbox, Keyboard, MessageSquarePlus, MessageSquare, Minimize2, Network, Search, Settings, Users, Zap } from "lucide-react";
import { openBot, useStore, type Bot, type Group } from "@/state/store";
import type { Routine } from "../../shared/routines";
import { botRoutes } from "../../shared/api/bots";
import { request } from "@/lib/api";
import { searchRoutes } from "../../shared/api/search";
import { rankByName, rankRoutines } from "@/lib/palette-rank";
import { useShowThreads } from "@/lib/thread-preferences";
import { routineState, STATE_NAMES } from "@/lib/routine-words";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { useReturnFocusToMessageBox } from "@/lib/message-box-focus";
import { SearchHitName, SearchHitSnippet } from "./SearchHitParts";
import { t } from "@/lib/i18n";
import { paletteActions, type PaletteAction } from "@/lib/palette-actions";
import { toggleWorkMode, useWorkMode } from "@/lib/work-mode";
import { openNeedsYouTray } from "./needs-you/NeedsYouTray";
import { ShortcutHint } from "./ShortcutHint";

const ACTION_ICON: Record<PaletteAction["id"], React.ReactNode> = {
  "new-conversation": <MessageSquarePlus size={16} className="shrink-0 text-ink-secondary" />,
  compact: <Minimize2 size={16} className="shrink-0 text-ink-secondary" />,
  "new-bot": <BotIcon size={16} className="shrink-0 text-ink-secondary" />,
  "switch-mode": <ArrowLeftRight size={16} className="shrink-0 text-ink-secondary" />,
  "needs-you": <Inbox size={16} className="shrink-0 text-ink-secondary" />,
  routines: <CalendarDays size={16} className="shrink-0 text-ink-secondary" />,
  "team-map": <Network size={16} className="shrink-0 text-ink-secondary" />,
  settings: <Settings size={16} className="shrink-0 text-ink-secondary" />,
  appearance: <Zap size={16} className="shrink-0 text-ink-secondary" />,
  shortcuts: <Keyboard size={16} className="shrink-0 text-ink-secondary" />,
};

type PaletteEntry =
  | { kind: "action"; action: PaletteAction }
  | { kind: "bot"; bot: Bot }
  | { kind: "room"; group: Group }
  | { kind: "routine"; routine: Routine }
  | { kind: "message"; hit: SearchHit };

const OPEN_EVENT = "omb:open-command-palette";

/** Open the palette from a button, for places with no room for a search box. */
export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function CommandPalette({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const workMode = useWorkMode();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [messageHits, setMessageHits] = useState<SearchHit[]>([]);
  const [cursor, setCursor] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);

  // The chord fires from anywhere — Shell's app-wide shortcuts (⌘N, ⌘1–9)
  // set the precedent of not guarding against focused inputs, and a
  // modifier chord never collides with typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  // fresh palette every open; stale queries from last time would flash
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setMessageHits([]);
    setCursor(0);
  }, [open]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);
  // closing (Esc, a pick, a press outside) hands focus back to the message box
  useReturnFocusToMessageBox(open);

  const q = query.trim().toLowerCase();

  // Same debounce pattern as the sidebar search: names answer instantly
  // from local state, transcript hits arrive a beat later, and a stale
  // response for an outdated query is dropped.
  useEffect(() => {
    if (!open || !q) {
      setMessageHits([]);
      return;
    }
    // Results for the previous query must not remain clickable while the
    // debounce and request for this query are pending.
    setMessageHits([]);
    let alive = true;
    const timer = setTimeout(() => {
      request(searchRoutes.search, { query: { q, limit: 12 } })
        .then((result) => alive && setMessageHits(result.hits))
        .catch(() => alive && setMessageHits([]));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, q]);

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor, messageHits]);

  if (!open) return null;

  const openBotId = state.activeView === "chat" && state.bots.some((b) => b.id === state.selectedId) ? state.selectedId : null;
  const openBotRecord = openBotId ? state.bots.find((b) => b.id === openBotId) : undefined;
  const actions = paletteActions(q, { botOpen: Boolean(openBotRecord), botBusy: Boolean(openBotRecord?.busy), workMode });
  const bots = rankByName(state.bots.filter((b) => !b.hidden), q);
  const rooms = rankByName(state.groups, q);
  const botName = (botId: string) => state.bots.find((b) => b.id === botId)?.name;
  const routines = rankRoutines(state.routines, q, { botName, word: t("palette.routineWord") });
  const entries: PaletteEntry[] = [
    ...actions.map((action): PaletteEntry => ({ kind: "action", action })),
    ...bots.map((bot): PaletteEntry => ({ kind: "bot", bot })),
    ...rooms.map((group): PaletteEntry => ({ kind: "room", group })),
    ...routines.map((routine): PaletteEntry => ({ kind: "routine", routine })),
    // message hits only make sense for a typed query; empty = switcher mode
    ...(q ? messageHits.map((hit): PaletteEntry => ({ kind: "message", hit })) : []),
  ];
  // hits arriving or rows filtering away can strand the cursor past the end
  const selected = entries.length ? Math.min(cursor, entries.length - 1) : 0;

  const activate = async (entry: PaletteEntry) => {
    if (entry.kind === "message") {
      const hit = entry.hit;
      try {
        await landOnSearchHit(hit, state, dispatch, showThreads);
      } catch (error) {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } else if (entry.kind === "action") {
      switch (entry.action.id) {
        case "new-conversation":
          if (openBotId) dispatch({ type: "newTask", botId: openBotId });
          break;
        case "compact":
          if (openBotRecord) {
            void request(botRoutes.compact, { params: { botId: openBotRecord.id }, body: { threadId: openBotRecord.threadId } })
              .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
          }
          break;
        case "new-bot": dispatch({ type: "toggleNewBot", open: true }); break;
        case "switch-mode": toggleWorkMode(); break;
        case "needs-you": openNeedsYouTray(); break;
        case "routines": dispatch({ type: "showRoutines" }); break;
        case "team-map": dispatch({ type: "showTeamMap" }); break;
        case "settings": dispatch({ type: "toggleAppSettings", open: true }); break;
        case "appearance": dispatch({ type: "toggleAppSettings", open: true, section: "appearance" }); break;
        case "shortcuts": dispatch({ type: "toggleShortcuts", open: true }); break;
      }
    } else if (entry.kind === "routine") {
      dispatch({ type: "showRoutines", view: "list", routineId: entry.routine.id });
    } else if (entry.kind === "bot") {
      openBot(dispatch, entry.bot, showThreads);
    } else {
      dispatch({ type: "select", id: entry.group.id });
    }
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      // shield the window listeners other modals hang their own Esc on
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(entries.length ? (selected + 1) % entries.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(entries.length ? (selected - 1 + entries.length) % entries.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = entries[selected];
      if (entry) void activate(entry);
    }
  };

  // flat cursor across sections; each row needs its absolute index
  const botOffset = actions.length;
  const roomOffset = botOffset + bots.length;
  const routineOffset = roomOffset + rooms.length;
  const messageOffset = routineOffset + routines.length;

  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode, twoLine = false) => (
    <button
      key={key}
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer
      // (hits arriving) must not steal the keyboard selection
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-raised" : "hover:bg-raised/50",
      )}
    >
      {children}
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-6 pt-[14vh]"
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
      onKeyDown={onKeyDown}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="flex max-h-[min(480px,70vh)] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-hairline/50 bg-card shadow-2xl shadow-black/60"
      >
        <div className="flex items-center gap-3 border-b border-hairline/40 px-4 py-3">
          <Search size={16} className="shrink-0 text-ink-secondary" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search bots, channels, messages…"
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <kbd className="shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary">
            esc
          </kbd>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {entries.length === 0 && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">
              {q ? `Nothing matches “${query}”` : "Nothing to switch to yet"}
            </div>
          )}
          {actions.length > 0 && (
            <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.actions")}
            </div>
          )}
          {actions.map((action, i) =>
            row(
              `action:${action.id}`,
              i,
              () => void activate({ kind: "action", action }),
              <>
                {ACTION_ICON[action.id]}
                <span className="min-w-0 flex-1 truncate text-[14px] text-ink">{action.label}</span>
                {action.shortcut && <ShortcutHint id={action.shortcut} />}
              </>,
            ),
          )}
          {bots.length > 0 && (
            <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Bots
            </div>
          )}
          {bots.map((bot, i) =>
            row(
              `bot:${bot.id}`,
              botOffset + i,
              () => void activate({ kind: "bot", bot }),
              <>
                <BotIcon size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{bot.name}</span>
                {bot.title && (
                  <span className="min-w-0 truncate text-[12.5px] text-ink-secondary">{bot.title}</span>
                )}
              </>,
            ),
          )}
          {rooms.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Groups
            </div>
          )}
          {rooms.map((group, i) =>
            row(
              `room:${group.id}`,
              roomOffset + i,
              () => void activate({ kind: "room", group }),
              <>
                <Users size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{group.name}</span>
              </>,
            ),
          )}
          {routines.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.routines")}
            </div>
          )}
          {routines.map((routine, i) =>
            row(
              `routine:${routine.id}`,
              routineOffset + i,
              () => void activate({ kind: "routine", routine }),
              <>
                <CalendarClock size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{routine.name}</span>
                <span className="min-w-0 truncate text-[12.5px] text-ink-secondary">
                  {[botName(routine.botId), routineState(routine) === "on" ? "" : t(STATE_NAMES[routineState(routine)])].filter(Boolean).join(" · ")}
                </span>
              </>,
            ),
          )}
          {q && messageHits.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Messages
            </div>
          )}
          {q &&
            messageHits.map((hit, i) => {
              return row(
                `msg:${hit.threadId}:${hit.messageId}`,
                messageOffset + i,
                () => void activate({ kind: "message", hit }),
                <>
                  <span className="flex min-w-0 items-center gap-1.5 text-[13px]">
                    <MessageSquare size={13} className="shrink-0 text-ink-secondary" />
                    <SearchHitName name={hit.name} task={hit.task} />
                  </span>
                  <span className="line-clamp-2 text-[12.5px] text-ink-secondary">
                    <SearchHitSnippet hit={hit} />
                  </span>
                </>,
                true,
              );
            })}
        </div>
      </div>
    </div>
  );
}
